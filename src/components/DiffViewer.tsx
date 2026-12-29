import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  AppWindow,
  ArrowDown,
  ArrowLeftRight,
  ArrowUp,
  CheckCircle2,
  ChevronDown,
  Columns2,
  ExternalLink,
  FileCode2,
  FileWarning,
  FolderOpen,
  GitCompare,
  Info,
  Rows3,
  ShieldAlert,
} from "lucide-react";
import type { I18nDict } from "../i18n/zh";
import { fmt } from "../i18n";
import type {
  CompareRevisionStatus,
  DiffFile,
  DiffHunk,
  DiffLine,
  DiffResult,
  ExternalOpenMode,
  ImageDiffData,
} from "../types/svn";
import { formatBytes } from "../lib/format";
import { IndeterminateBar, Spinner, ViewSkeleton } from "./LoadingUI";

export interface DiffCompareContext {
  leftLabel: string;
  rightLabel: string;
  revision: string;
  status: CompareRevisionStatus;
  oldBytes?: number | null;
  newBytes?: number | null;
  note?: string | null;
}

export interface DiffSideOpenConfig {
  leftLabel?: string;
  rightLabel?: string;
  leftRevBadge?: string | null;
  leftRevTooltip?: string | null;
  leftAvailable?: boolean;
  rightAvailable?: boolean;
  leftReadOnly?: boolean;
  rightReadOnly?: boolean;
  canOpenFileSide?: (side: "left" | "right", file: DiffFile) => boolean;
  onOpenSide: (
    side: "left" | "right",
    mode: ExternalOpenMode,
    file?: DiffFile | null
  ) => Promise<void>;
  externalEditor?: string | null;
}

interface DiffViewerProps {
  dict: I18nDict;
  diff: DiffResult | null;
  imageDiff?: ImageDiffData | null;
  loading?: boolean;
  ignoreWhitespace: boolean;
  onToggleIgnoreWhitespace?: () => void;
  showFullFile?: boolean;
  onToggleShowFullFile?: () => void;
  pristineOnDemand?: boolean;
  emptyLabel?: string;
  compareContext?: DiffCompareContext | null;
  onCompareWithRevision?: () => void;
  isConflicted?: boolean;
  onResolveConflict?: () => void;
  openSideConfig?: DiffSideOpenConfig | null;
}

interface SidePair {
  left: DiffLine | null;
  right: DiffLine | null;
}

interface IndexedHunkData {
  pairs: SidePair[];
  /** Block index per unified line (-1 for context/meta) */
  unifiedBlockIds: number[];
  /** Block index per side-by-side pair (-1 for context/meta) */
  sideBlockIds: number[];
  /** Conflict index per unified line (-1 if not inside a conflict block) */
  unifiedConflictIds: number[];
  /** Conflict index per side-by-side pair (-1 if not inside a conflict block) */
  sideConflictIds: number[];
  /** Whether a unified line is a raw conflict marker line */
  unifiedIsMarker: boolean[];
  /** Whether a side pair contains a raw conflict marker line */
  sideIsMarker: boolean[];
}

interface DiffNavigationIndex {
  hunkData: Map<string, IndexedHunkData>;
  totalDiffBlocks: number;
  totalConflictBlocks: number;
}

function pairHunkLines(lines: DiffLine[]): SidePair[] {
  const pairs: SidePair[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.kind === "context" || line.kind === "meta") {
      pairs.push({ left: line, right: line });
      i += 1;
      continue;
    }
    if (line.kind === "delete") {
      const dels: DiffLine[] = [];
      while (i < lines.length && lines[i].kind === "delete") {
        dels.push(lines[i]);
        i += 1;
      }
      const adds: DiffLine[] = [];
      while (i < lines.length && lines[i].kind === "add") {
        adds.push(lines[i]);
        i += 1;
      }
      const count = Math.max(dels.length, adds.length);
      for (let k = 0; k < count; k += 1) {
        pairs.push({ left: dels[k] ?? null, right: adds[k] ?? null });
      }
      continue;
    }
    if (line.kind === "add") {
      pairs.push({ left: null, right: line });
      i += 1;
      continue;
    }
    i += 1;
  }
  return pairs;
}

function classifyConflictMarker(content: string): "start" | "base" | "sep" | "end" | null {
  if (content.startsWith("<<<<<<<") && (content.length === 7 || content[7] === " ")) {
    return "start";
  }
  if (content.startsWith("|||||||") && (content.length === 7 || content[7] === " ")) {
    return "base";
  }
  if (content.trimEnd() === "=======") {
    return "sep";
  }
  if (content.startsWith(">>>>>>>") && (content.length === 7 || content[7] === " ")) {
    return "end";
  }
  return null;
}

function buildNavigationIndex(diff: DiffResult | null): DiffNavigationIndex {
  const hunkData = new Map<string, IndexedHunkData>();
  if (!diff) {
    return { hunkData, totalDiffBlocks: 0, totalConflictBlocks: 0 };
  }

  let nextBlockId = 0;
  let nextConflictId = 0;

  diff.files.forEach((file, fIdx) => {
    if (file.isBinary) return;

    file.hunks.forEach((hunk, hIdx) => {
      const lines = hunk.lines;
      const pairs = pairHunkLines(lines);

      // 1. Assign contiguous change-block IDs for Unified lines
      const unifiedBlockIds = new Array<number>(lines.length).fill(-1);
      let inDiffRun = false;
      let curUnifiedBlock = -1;
      const hunkBaseBlockId = nextBlockId;

      for (let i = 0; i < lines.length; i += 1) {
        const isChange = lines[i].kind === "add" || lines[i].kind === "delete";
        if (isChange) {
          if (!inDiffRun) {
            curUnifiedBlock = nextBlockId;
            nextBlockId += 1;
            inDiffRun = true;
          }
          unifiedBlockIds[i] = curUnifiedBlock;
        } else {
          inDiffRun = false;
        }
      }

      // 2. Assign matching change-block IDs for Side-by-Side pairs
      const sideBlockIds = new Array<number>(pairs.length).fill(-1);
      let sideBlockCursor = hunkBaseBlockId;
      let inSideRun = false;
      let curSideBlock = -1;
      for (let p = 0; p < pairs.length; p += 1) {
        const pair = pairs[p];
        const isChange =
          (pair.left != null && pair.left.kind === "delete") ||
          (pair.right != null && pair.right.kind === "add");
        if (isChange) {
          if (!inSideRun) {
            curSideBlock = sideBlockCursor;
            sideBlockCursor += 1;
            inSideRun = true;
          }
          sideBlockIds[p] = curSideBlock;
        } else {
          inSideRun = false;
        }
      }

      // 3. Detect conflict marker blocks in Unified lines
      const unifiedConflictIds = new Array<number>(lines.length).fill(-1);
      const unifiedIsMarker = new Array<boolean>(lines.length).fill(false);
      let activeConflictId = -1;
      const hunkBaseConflictId = nextConflictId;

      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        if (line.kind === "delete") {
          if (activeConflictId !== -1) {
            unifiedConflictIds[i] = activeConflictId;
          }
          continue;
        }
        const marker = classifyConflictMarker(line.content);
        if (marker === "start") {
          activeConflictId = nextConflictId;
          nextConflictId += 1;
          unifiedConflictIds[i] = activeConflictId;
          unifiedIsMarker[i] = true;
        } else if (marker === "base" || marker === "sep") {
          if (activeConflictId !== -1) {
            unifiedConflictIds[i] = activeConflictId;
            unifiedIsMarker[i] = true;
          }
        } else if (marker === "end") {
          if (activeConflictId !== -1) {
            unifiedConflictIds[i] = activeConflictId;
            unifiedIsMarker[i] = true;
            activeConflictId = -1;
          }
        } else if (activeConflictId !== -1) {
          unifiedConflictIds[i] = activeConflictId;
        }
      }

      // 4. Mirror conflict marker detection on Side-by-Side pairs
      const sideConflictIds = new Array<number>(pairs.length).fill(-1);
      const sideIsMarker = new Array<boolean>(pairs.length).fill(false);
      let sideConflictCursor = hunkBaseConflictId;
      let activeSideConflict = -1;

      for (let p = 0; p < pairs.length; p += 1) {
        const right = pairs[p].right;
        if (!right) {
          if (activeSideConflict !== -1) {
            sideConflictIds[p] = activeSideConflict;
          }
          continue;
        }
        const marker = classifyConflictMarker(right.content);
        if (marker === "start") {
          activeSideConflict = sideConflictCursor;
          sideConflictCursor += 1;
          sideConflictIds[p] = activeSideConflict;
          sideIsMarker[p] = true;
        } else if (marker === "base" || marker === "sep") {
          if (activeSideConflict !== -1) {
            sideConflictIds[p] = activeSideConflict;
            sideIsMarker[p] = true;
          }
        } else if (marker === "end") {
          if (activeSideConflict !== -1) {
            sideConflictIds[p] = activeSideConflict;
            sideIsMarker[p] = true;
            activeSideConflict = -1;
          }
        } else if (activeSideConflict !== -1) {
          sideConflictIds[p] = activeSideConflict;
        }
      }

      hunkData.set(`${fIdx}-${hIdx}`, {
        pairs,
        unifiedBlockIds,
        sideBlockIds,
        unifiedConflictIds,
        sideConflictIds,
        unifiedIsMarker,
        sideIsMarker,
      });
    });
  });

  return {
    hunkData,
    totalDiffBlocks: nextBlockId,
    totalConflictBlocks: nextConflictId,
  };
}

function renderLineContent(line: DiffLine, mode: "del" | "add" | "ctx") {
  if (line.segments && line.segments.length > 0 && mode !== "ctx") {
    const segCls = mode === "del" ? "diff-seg-del" : "diff-seg-add";
    return line.segments.map((seg, i) =>
      seg.emphasized ? (
        <span key={i} className={segCls}>
          {seg.text}
        </span>
      ) : (
        <span key={i}>{seg.text}</span>
      )
    );
  }
  return line.content || " ";
}

function isTopmostInteractiveSurface(el: HTMLElement | null): boolean {
  if (!el || el.offsetParent === null) return false;
  const backdrops = document.querySelectorAll(".modal-backdrop");
  if (backdrops.length === 0) return true;
  const topmost = backdrops[backdrops.length - 1];
  return topmost.contains(el);
}

interface SideOpenSplitButtonProps {
  dict: I18nDict;
  side: "left" | "right";
  menuKey: string;
  openMenuKey: string | null;
  setOpenMenuKey: (key: string | null) => void;
  available: boolean;
  readOnlyHint?: boolean;
  busy: boolean;
  externalEditor?: string | null;
  onTrigger: (mode: ExternalOpenMode) => void;
}

function SideOpenSplitButton({
  dict,
  side,
  menuKey,
  openMenuKey,
  setOpenMenuKey,
  available,
  readOnlyHint,
  busy,
  externalEditor,
  onTrigger,
}: SideOpenSplitButtonProps) {
  const isOpen = openMenuKey === menuKey;
  const editorName = externalEditor?.trim() || "";
  const primaryTitle = !available
    ? dict.diff.openUnavailable
    : side === "left"
    ? dict.diff.openLeftTitle
    : dict.diff.openRightTitle;

  return (
    <div
      className="diff-open-wrap"
      onClick={(e) => e.stopPropagation()}
    >
      <div className={`diff-open-split ${!available ? "disabled" : ""}`}>
        <button
          type="button"
          className="diff-open-main"
          disabled={!available || busy}
          title={primaryTitle}
          onClick={() => {
            setOpenMenuKey(null);
            onTrigger("editor");
          }}
        >
          {busy ? <Spinner size={11} /> : <ExternalLink size={11} />}
          <span>{dict.diff.openInApp}</span>
        </button>
        <button
          type="button"
          className={`diff-open-caret ${isOpen ? "active" : ""}`}
          disabled={!available || busy}
          title={available ? dict.diff.openMenuMore : dict.diff.openUnavailable}
          onClick={() => setOpenMenuKey(isOpen ? null : menuKey)}
        >
          <ChevronDown size={11} />
        </button>
      </div>

      {isOpen && available && (
        <div
          className={`diff-open-menu ${side === "right" ? "align-right" : "align-left"}`}
          role="menu"
        >
          {editorName && (
            <button
              type="button"
              className="diff-open-menu-item"
              role="menuitem"
              onClick={() => {
                setOpenMenuKey(null);
                onTrigger("editor");
              }}
            >
              <FileCode2 size={12} />
              <span>{`${dict.diff.openExternalEditor} (${editorName})`}</span>
            </button>
          )}
          <button
            type="button"
            className="diff-open-menu-item"
            role="menuitem"
            onClick={() => {
              setOpenMenuKey(null);
              onTrigger("default");
            }}
          >
            <ExternalLink size={12} />
            <span>{dict.diff.openDefaultApp}</span>
          </button>
          <button
            type="button"
            className="diff-open-menu-item"
            role="menuitem"
            onClick={() => {
              setOpenMenuKey(null);
              onTrigger("open_with");
            }}
          >
            <AppWindow size={12} />
            <span>{dict.diff.openWithApp}</span>
          </button>
          <div className="diff-open-menu-sep" />
          <button
            type="button"
            className="diff-open-menu-item"
            role="menuitem"
            onClick={() => {
              setOpenMenuKey(null);
              onTrigger("reveal");
            }}
          >
            <FolderOpen size={12} />
            <span>{dict.diff.openRevealFile}</span>
          </button>
          {readOnlyHint && (
            <div className="diff-open-menu-note">{dict.diff.openReadOnlyHint}</div>
          )}
        </div>
      )}
    </div>
  );
}

export function DiffViewer({
  dict,
  diff,
  imageDiff,
  loading,
  ignoreWhitespace,
  onToggleIgnoreWhitespace,
  showFullFile = false,
  onToggleShowFullFile,
  pristineOnDemand,
  emptyLabel,
  compareContext,
  onCompareWithRevision,
  isConflicted,
  onResolveConflict,
  openSideConfig,
}: DiffViewerProps) {
  const [viewMode, setViewMode] = useState<"side" | "unified">("side");
  const containerRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  const navIndex = useMemo(() => buildNavigationIndex(diff), [diff]);
  const [activeDiffIdx, setActiveDiffIdx] = useState<number>(-1);
  const [activeConflictIdx, setActiveConflictIdx] = useState<number>(-1);
  const [pulseKey, setPulseKey] = useState<number>(0);

  const [openMenuKey, setOpenMenuKey] = useState<string | null>(null);
  const [openingKey, setOpeningKey] = useState<string | null>(null);

  // Close open-with dropdown on outside click or Escape
  useEffect(() => {
    if (!openMenuKey) return;
    const onDocClick = () => setOpenMenuKey(null);
    const onDocKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpenMenuKey(null);
    };
    window.addEventListener("click", onDocClick);
    window.addEventListener("keydown", onDocKey);
    return () => {
      window.removeEventListener("click", onDocClick);
      window.removeEventListener("keydown", onDocKey);
    };
  }, [openMenuKey]);

  // Reset active navigation indices whenever diff payload changes
  useEffect(() => {
    setActiveDiffIdx(navIndex.totalDiffBlocks > 0 ? 0 : -1);
    setActiveConflictIdx(navIndex.totalConflictBlocks > 0 ? 0 : -1);
    setOpenMenuKey(null);
  }, [diff, navIndex.totalDiffBlocks, navIndex.totalConflictBlocks]);

  const leftSideDisplay = compareContext
    ? compareContext.leftLabel
    : openSideConfig?.leftLabel || dict.diff.oldSide;
  const rightSideDisplay = compareContext
    ? compareContext.rightLabel === "WORKING"
      ? dict.diff.workingCopyLabel
      : compareContext.rightLabel
    : openSideConfig?.rightLabel || dict.diff.newSide;

  const triggerOpenSide = useCallback(
    async (
      key: string,
      side: "left" | "right",
      mode: ExternalOpenMode,
      file?: DiffFile | null
    ) => {
      if (!openSideConfig || openingKey) return;
      setOpeningKey(key);
      try {
        await openSideConfig.onOpenSide(side, mode, file ?? null);
      } finally {
        setOpeningKey((cur) => (cur === key ? null : cur));
      }
    },
    [openSideConfig, openingKey]
  );

  const totals = useMemo(() => {
    if (!diff) return { add: 0, del: 0, hunks: 0 };
    return diff.files.reduce(
      (acc, f) => ({
        add: acc.add + f.additions,
        del: acc.del + f.deletions,
        hunks: acc.hunks + f.hunks.length,
      }),
      { add: 0, del: 0, hunks: 0 }
    );
  }, [diff]);

  const scrollToAttribute = useCallback((attr: string, idx: number) => {
    const container = scrollRef.current;
    if (!container) return;
    const target = container.querySelector<HTMLElement>(`[${attr}="${idx}"]`);
    if (target) {
      target.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }, []);

  const jumpDiff = useCallback(
    (delta: number) => {
      const total = navIndex.totalDiffBlocks;
      if (total <= 0) return;
      setActiveDiffIdx((prev) => {
        const next =
          prev < 0
            ? delta >= 0
              ? 0
              : total - 1
            : (prev + delta + total) % total;
        scrollToAttribute("data-diff-block-start", next);
        return next;
      });
      setPulseKey((k) => k + 1);
    },
    [navIndex.totalDiffBlocks, scrollToAttribute]
  );

  const focusDiff = useCallback(
    (idx: number, shouldScroll = false) => {
      if (idx < 0 || idx >= navIndex.totalDiffBlocks) return;
      setActiveDiffIdx(idx);
      if (shouldScroll) {
        scrollToAttribute("data-diff-block-start", idx);
        setPulseKey((k) => k + 1);
      }
    },
    [navIndex.totalDiffBlocks, scrollToAttribute]
  );

  const jumpConflict = useCallback(
    (delta: number) => {
      const total = navIndex.totalConflictBlocks;
      if (total <= 0) return;
      setActiveConflictIdx((prev) => {
        const next =
          prev < 0
            ? delta >= 0
              ? 0
              : total - 1
            : (prev + delta + total) % total;
        scrollToAttribute("data-conflict-block-start", next);
        return next;
      });
      setPulseKey((k) => k + 1);
    },
    [navIndex.totalConflictBlocks, scrollToAttribute]
  );

  const focusConflict = useCallback(
    (idx: number, shouldScroll = false) => {
      if (idx < 0 || idx >= navIndex.totalConflictBlocks) return;
      setActiveConflictIdx(idx);
      if (shouldScroll) {
        scrollToAttribute("data-conflict-block-start", idx);
        setPulseKey((k) => k + 1);
      }
    },
    [navIndex.totalConflictBlocks, scrollToAttribute]
  );

  // TortoiseSVN-style keyboard shortcuts: F7 / Shift+F7 (diff), F8 / Shift+F8 (conflict)
  useEffect(() => {
    if (navIndex.totalDiffBlocks <= 0 && navIndex.totalConflictBlocks <= 0) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        tag === "SELECT" ||
        (e.target as HTMLElement | null)?.isContentEditable
      ) {
        return;
      }
      if (!isTopmostInteractiveSurface(containerRef.current)) return;

      if (e.key === "F7" && navIndex.totalDiffBlocks > 0) {
        e.preventDefault();
        jumpDiff(e.shiftKey ? -1 : 1);
      } else if (e.key === "F8" && navIndex.totalConflictBlocks > 0) {
        e.preventDefault();
        jumpConflict(e.shiftKey ? -1 : 1);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [navIndex.totalDiffBlocks, navIndex.totalConflictBlocks, jumpDiff, jumpConflict]);

  const hasTextDiffContent = Boolean(diff && diff.files.length > 0);

  const oneSideBanner = useMemo(() => {
    if (loading || !compareContext) return null;
    if (compareContext.status === "missing_in_revision" && (hasTextDiffContent || imageDiff)) {
      return {
        tone: "added" as const,
        text: fmt(dict.compare.missingInRevBanner, {
          left: leftSideDisplay,
          right: rightSideDisplay,
        }),
      };
    }
    if (
      (compareContext.status === "missing_in_right" || compareContext.status === "missing_in_wc") &&
      (hasTextDiffContent || imageDiff)
    ) {
      return {
        tone: "deleted" as const,
        text: fmt(dict.compare.missingInRightBanner, {
          left: leftSideDisplay,
          right: rightSideDisplay,
        }),
      };
    }
    return null;
  }, [loading, compareContext, hasTextDiffContent, imageDiff, dict.compare, leftSideDisplay, rightSideDisplay]);

  const renderCompareStatusCard = () => {
    if (!compareContext) return null;
    const { status, revision, oldBytes, newBytes, note } = compareContext;
    if (status === "ok") return null;
    if ((status === "binary_diff" || status === "binary_identical") && imageDiff) {
      return null;
    }
    // When one side exists and we have full text diff or image preview, show the banner + full diff instead of hiding content behind a card!
    if (
      (status === "missing_in_revision" || status === "missing_in_right" || status === "missing_in_wc") &&
      (hasTextDiffContent || imageDiff)
    ) {
      return null;
    }

    if (status === "identical") {
      return (
        <div className="compare-status-card ok">
          <div className="compare-status-icon">
            <CheckCircle2 size={22} />
          </div>
          <strong>{dict.compare.identicalTitle}</strong>
          <p>
            {fmt(dict.compare.identicalDesc, {
              left: leftSideDisplay,
              right: rightSideDisplay,
              rev: revision,
            })}
          </p>
        </div>
      );
    }

    if (status === "missing_in_both") {
      return (
        <div className="compare-status-card warn">
          <div className="compare-status-icon">
            <AlertTriangle size={22} />
          </div>
          <strong>{dict.compare.missingInBothTitle}</strong>
          <p>
            {fmt(dict.compare.missingInBothDesc, {
              left: leftSideDisplay,
              right: rightSideDisplay,
            })}
          </p>
          {note && <code className="compare-status-note mono">{note}</code>}
        </div>
      );
    }

    if (status === "missing_in_revision") {
      return (
        <div className="compare-status-card warn">
          <div className="compare-status-icon">
            <AlertTriangle size={22} />
          </div>
          <strong>{fmt(dict.compare.missingInRevTitle, { rev: leftSideDisplay })}</strong>
          <p>{fmt(dict.compare.missingInRevDesc, { rev: leftSideDisplay })}</p>
          {note && <code className="compare-status-note mono">{note}</code>}
        </div>
      );
    }

    if (status === "missing_in_right") {
      return (
        <div className="compare-status-card warn">
          <div className="compare-status-icon">
            <FileWarning size={22} />
          </div>
          <strong>{fmt(dict.compare.missingInRightTitle, { right: rightSideDisplay })}</strong>
          <p>
            {fmt(dict.compare.missingInRightDesc, {
              left: leftSideDisplay,
              right: rightSideDisplay,
            })}
          </p>
          {note && <code className="compare-status-note mono">{note}</code>}
        </div>
      );
    }

    if (status === "missing_in_wc") {
      return (
        <div className="compare-status-card warn">
          <div className="compare-status-icon">
            <FileWarning size={22} />
          </div>
          <strong>{dict.compare.missingInWcTitle}</strong>
          <p>{dict.compare.missingInWcDesc}</p>
        </div>
      );
    }

    if (status === "unversioned") {
      return (
        <div className="compare-status-card warn">
          <div className="compare-status-icon">
            <Info size={22} />
          </div>
          <strong>{dict.compare.unversionedTitle}</strong>
          <p>{dict.compare.unversionedDesc}</p>
          {note && <code className="compare-status-note mono">{note}</code>}
        </div>
      );
    }

    if (status === "binary_identical") {
      return (
        <div className="compare-status-card ok">
          <div className="compare-status-icon">
            <CheckCircle2 size={22} />
          </div>
          <strong>{dict.compare.binaryIdenticalTitle}</strong>
          <p>
            {fmt(dict.compare.binaryIdenticalDesc, {
              left: leftSideDisplay,
              right: rightSideDisplay,
              rev: revision,
              size: newBytes != null ? formatBytes(newBytes) : "—",
            })}
          </p>
        </div>
      );
    }

    return (
      <div className="compare-status-card info">
        <div className="compare-status-icon">
          <FileWarning size={22} />
        </div>
        <strong>{dict.compare.binaryDiffTitle}</strong>
        <p>
          {fmt(dict.compare.binaryDiffDesc, {
            left: leftSideDisplay,
            right: rightSideDisplay,
            rev: revision,
            oldSize: oldBytes != null ? formatBytes(oldBytes) : "—",
            newSize: newBytes != null ? formatBytes(newBytes) : "—",
          })}
        </p>
      </div>
    );
  };

  const compareStatusCard = !loading ? renderCompareStatusCard() : null;
  const showConflictBanner = Boolean(
    !loading && onResolveConflict && (isConflicted || navIndex.totalConflictBlocks > 0)
  );

  return (
    <div className="diff-container" ref={containerRef} data-pulse-key={pulseKey}>
      <div className="diff-toolbar">
        <div className="diff-toolbar-group">
          <div className="segmented">
            <button
              className={`seg-btn ${viewMode === "side" ? "active" : ""}`}
              onClick={() => setViewMode("side")}
            >
              <Columns2 size={12} />
              {dict.diff.sideBySide}
            </button>
            <button
              className={`seg-btn ${viewMode === "unified" ? "active" : ""}`}
              onClick={() => setViewMode("unified")}
            >
              <Rows3 size={12} />
              {dict.diff.unified}
            </button>
          </div>

          {onToggleIgnoreWhitespace && (
            <button
              className={`chip ${ignoreWhitespace ? "active" : ""}`}
              onClick={onToggleIgnoreWhitespace}
            >
              {dict.diff.ignoreWs}
            </button>
          )}

          {onToggleShowFullFile && (
            <label
              className={`diff-toolbar-check ${showFullFile ? "active" : ""}`}
              title={dict.diff.fullFileHint}
            >
              <input
                type="checkbox"
                checked={showFullFile}
                onChange={onToggleShowFullFile}
              />
              <span>{dict.diff.fullFile}</span>
            </label>
          )}

          {onCompareWithRevision && (
            <button className="btn sm" onClick={onCompareWithRevision}>
              <GitCompare size={12} />
              <span>{dict.diff.compareWithRev}</span>
            </button>
          )}
        </div>

        <div className="diff-toolbar-group right">
          {(totals.add > 0 || totals.del > 0) && (
            <span className="mono" style={{ fontSize: 11.5, display: "inline-flex", gap: 6 }}>
              <span style={{ color: "var(--status-added)" }}>+{totals.add}</span>
              <span style={{ color: "var(--status-deleted)" }}>-{totals.del}</span>
            </span>
          )}

          {navIndex.totalConflictBlocks > 0 && (
            <div className="diff-nav-group conflict" role="group" aria-label={dict.diff.nextConflict}>
              <button
                type="button"
                className="diff-nav-btn"
                onClick={() => jumpConflict(-1)}
                title={`${dict.diff.prevConflict} (Shift+F8)`}
              >
                <ArrowUp size={12} />
              </button>
              <button
                type="button"
                className="diff-nav-counter tabular"
                onClick={() =>
                  focusConflict(activeConflictIdx >= 0 ? activeConflictIdx : 0, true)
                }
                title={dict.diff.nextConflict}
              >
                {fmt(dict.diff.conflictCounter, {
                  current: activeConflictIdx >= 0 ? activeConflictIdx + 1 : 1,
                  total: navIndex.totalConflictBlocks,
                })}
              </button>
              <button
                type="button"
                className="diff-nav-btn"
                onClick={() => jumpConflict(1)}
                title={`${dict.diff.nextConflict} (F8)`}
              >
                <ArrowDown size={12} />
              </button>
            </div>
          )}

          {navIndex.totalDiffBlocks > 0 && (
            <div className="diff-nav-group" role="group" aria-label={dict.diff.nextDiff}>
              <button
                type="button"
                className="diff-nav-btn"
                onClick={() => jumpDiff(-1)}
                title={`${dict.diff.prevDiff} (Shift+F7)`}
              >
                <ArrowUp size={12} />
                <span className="diff-nav-label">{dict.diff.prevDiff}</span>
              </button>
              <button
                type="button"
                className="diff-nav-counter tabular"
                onClick={() => focusDiff(activeDiffIdx >= 0 ? activeDiffIdx : 0, true)}
                title={`${dict.diff.prevDiff} (Shift+F7) / ${dict.diff.nextDiff} (F7)`}
              >
                {fmt(dict.diff.diffCounter, {
                  current: activeDiffIdx >= 0 ? activeDiffIdx + 1 : 1,
                  total: navIndex.totalDiffBlocks,
                })}
              </button>
              <button
                type="button"
                className="diff-nav-btn"
                onClick={() => jumpDiff(1)}
                title={`${dict.diff.nextDiff} (F7)`}
              >
                <span className="diff-nav-label">{dict.diff.nextDiff}</span>
                <ArrowDown size={12} />
              </button>
            </div>
          )}
        </div>
        {loading && <IndeterminateBar subtle className="overlay-bar" />}
      </div>

      {showConflictBanner && (
        <div className="diff-conflict-banner">
          <div className="diff-conflict-banner-info">
            <ShieldAlert size={14} style={{ flexShrink: 0 }} />
            <strong>{dict.diff.conflictBannerTitle}</strong>
            <span>
              {navIndex.totalConflictBlocks > 0
                ? fmt(dict.diff.conflictBannerHint, { count: navIndex.totalConflictBlocks })
                : dict.diff.conflictBannerGenericHint}
            </span>
          </div>
          <button
            type="button"
            className="btn sm primary"
            onClick={onResolveConflict}
            style={{ flexShrink: 0 }}
          >
            <ShieldAlert size={12} />
            <span>{dict.diff.openConflictResolver}</span>
          </button>
        </div>
      )}

      {compareContext && (
        <div className="diff-compare-banner">
          <div className="diff-compare-side left">
            <span className="diff-compare-tag">{dict.diff.leftPrefix}</span>
            <strong className="mono">{leftSideDisplay}</strong>
            {compareContext.oldBytes != null && (
              <span className="diff-compare-size mono">{formatBytes(compareContext.oldBytes)}</span>
            )}
            {openSideConfig && (
              <SideOpenSplitButton
                dict={dict}
                side="left"
                menuKey="banner-left"
                openMenuKey={openMenuKey}
                setOpenMenuKey={setOpenMenuKey}
                available={openSideConfig.leftAvailable ?? true}
                readOnlyHint={openSideConfig.leftReadOnly ?? true}
                busy={openingKey === "banner-left"}
                externalEditor={openSideConfig.externalEditor}
                onTrigger={(mode) => void triggerOpenSide("banner-left", "left", mode, null)}
              />
            )}
          </div>
          <ArrowLeftRight size={13} className="diff-compare-arrow" />
          <div className="diff-compare-side right">
            {openSideConfig && (
              <SideOpenSplitButton
                dict={dict}
                side="right"
                menuKey="banner-right"
                openMenuKey={openMenuKey}
                setOpenMenuKey={setOpenMenuKey}
                available={openSideConfig.rightAvailable ?? true}
                readOnlyHint={openSideConfig.rightReadOnly ?? false}
                busy={openingKey === "banner-right"}
                externalEditor={openSideConfig.externalEditor}
                onTrigger={(mode) => void triggerOpenSide("banner-right", "right", mode, null)}
              />
            )}
            {compareContext.newBytes != null && (
              <span className="diff-compare-size mono">{formatBytes(compareContext.newBytes)}</span>
            )}
            <strong>{rightSideDisplay}</strong>
            <span className="diff-compare-tag">{dict.diff.rightPrefix}</span>
          </div>
        </div>
      )}

      {oneSideBanner && (
        <div className={`diff-banner ${oneSideBanner.tone}`}>
          <Info size={13} />
          <span>{oneSideBanner.text}</span>
        </div>
      )}

      {pristineOnDemand && (
        <div className="diff-banner">
          <Info size={13} />
          <span>{dict.diff.pristineHint}</span>
        </div>
      )}

      {diff?.truncated && (
        <div className="alert-box" style={{ borderRadius: 0 }}>
          {dict.diff.truncated}
        </div>
      )}

      <div className="diff-scroll" ref={scrollRef}>
        {loading ? (
          <ViewSkeleton variant="diff" label={dict.loading.computingDiff} rows={10} />
        ) : compareStatusCard ? (
          <div>
            {compareStatusCard}
            {imageDiff && (
              <div className="image-diff-grid">
                <div className="image-diff-card">
                  <header>
                    <strong>{compareContext ? leftSideDisplay : dict.diff.oldImage}</strong>
                    <span className="mono" style={{ color: "var(--text-tertiary)" }}>
                      {imageDiff.oldBytes != null ? formatBytes(imageDiff.oldBytes) : "—"}
                    </span>
                  </header>
                  <div className="image-diff-stage">
                    {imageDiff.tooLarge ? (
                      <span>{dict.diff.imageTooLarge}</span>
                    ) : imageDiff.oldDataUri ? (
                      <img src={imageDiff.oldDataUri} alt={leftSideDisplay} />
                    ) : (
                      <span style={{ color: "var(--text-tertiary)" }}>{dict.common.none}</span>
                    )}
                  </div>
                </div>
                <div className="image-diff-card">
                  <header>
                    <strong>{compareContext ? rightSideDisplay : dict.diff.newImage}</strong>
                    <span className="mono" style={{ color: "var(--text-tertiary)" }}>
                      {imageDiff.newBytes != null ? formatBytes(imageDiff.newBytes) : "—"}
                    </span>
                  </header>
                  <div className="image-diff-stage">
                    <span style={{ color: "var(--text-tertiary)" }}>{dict.common.none}</span>
                  </div>
                </div>
              </div>
            )}
          </div>
        ) : imageDiff ? (
          <div>
            {compareContext?.status === "binary_identical" && (
              <div className="diff-banner" style={{ background: "var(--status-added-bg)", color: "var(--status-added)" }}>
                <CheckCircle2 size={13} />
                <span>{dict.compare.binaryIdenticalTitle}</span>
              </div>
            )}
            <div className="image-diff-grid">
              <div className="image-diff-card">
                <header>
                  <div style={{ display: "inline-flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                    <strong>{compareContext ? `${dict.diff.leftPrefix}: ${leftSideDisplay}` : dict.diff.oldImage}</strong>
                    {!compareContext && openSideConfig?.leftRevBadge && (
                      <span
                        className="diff-side-rev-pill mono"
                        title={openSideConfig.leftRevTooltip ?? openSideConfig.leftRevBadge}
                      >
                        {openSideConfig.leftRevBadge}
                      </span>
                    )}
                    <span className="mono" style={{ color: "var(--text-tertiary)" }}>
                      {imageDiff.oldBytes != null ? formatBytes(imageDiff.oldBytes) : "—"}
                    </span>
                  </div>
                  {openSideConfig && !compareContext && (
                    <SideOpenSplitButton
                      dict={dict}
                      side="left"
                      menuKey="img-left"
                      openMenuKey={openMenuKey}
                      setOpenMenuKey={setOpenMenuKey}
                      available={(openSideConfig.leftAvailable ?? true) && imageDiff.oldBytes != null}
                      readOnlyHint={openSideConfig.leftReadOnly ?? true}
                      busy={openingKey === "img-left"}
                      externalEditor={openSideConfig.externalEditor}
                      onTrigger={(mode) => void triggerOpenSide("img-left", "left", mode, null)}
                    />
                  )}
                </header>
                <div className="image-diff-stage">
                  {imageDiff.tooLarge ? (
                    <span>{dict.diff.imageTooLarge}</span>
                  ) : imageDiff.oldDataUri ? (
                    <img src={imageDiff.oldDataUri} alt={leftSideDisplay} />
                  ) : (
                    <span style={{ color: "var(--text-tertiary)" }}>{dict.common.none}</span>
                  )}
                </div>
              </div>

              <div className="image-diff-card">
                <header>
                  <div style={{ display: "inline-flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                    <strong>{compareContext ? `${dict.diff.rightPrefix}: ${rightSideDisplay}` : dict.diff.newImage}</strong>
                    <span className="mono" style={{ color: "var(--text-tertiary)" }}>
                      {imageDiff.newBytes != null ? formatBytes(imageDiff.newBytes) : "—"}
                    </span>
                  </div>
                  {openSideConfig && !compareContext && (
                    <SideOpenSplitButton
                      dict={dict}
                      side="right"
                      menuKey="img-right"
                      openMenuKey={openMenuKey}
                      setOpenMenuKey={setOpenMenuKey}
                      available={(openSideConfig.rightAvailable ?? true) && imageDiff.newBytes != null}
                      readOnlyHint={openSideConfig.rightReadOnly ?? false}
                      busy={openingKey === "img-right"}
                      externalEditor={openSideConfig.externalEditor}
                      onTrigger={(mode) => void triggerOpenSide("img-right", "right", mode, null)}
                    />
                  )}
                </header>
                <div className="image-diff-stage">
                  {imageDiff.tooLarge ? (
                    <span>{dict.diff.imageTooLarge}</span>
                  ) : imageDiff.newDataUri ? (
                    <img src={imageDiff.newDataUri} alt={rightSideDisplay} />
                  ) : (
                    <span style={{ color: "var(--text-tertiary)" }}>{dict.common.none}</span>
                  )}
                </div>
              </div>
            </div>
          </div>
        ) : !diff || diff.files.length === 0 ? (
          <div className="empty-state">{emptyLabel || dict.diff.noDiff}</div>
        ) : (
          diff.files.map((file, fIdx) => {
            const leftKey = `file-${fIdx}-left`;
            const rightKey = `file-${fIdx}-right`;
            const leftCanOpen = openSideConfig
              ? openSideConfig.canOpenFileSide
                ? openSideConfig.canOpenFileSide("left", file)
                : openSideConfig.leftAvailable ?? true
              : false;
            const rightCanOpen = openSideConfig
              ? openSideConfig.canOpenFileSide
                ? openSideConfig.canOpenFileSide("right", file)
                : openSideConfig.rightAvailable ?? true
              : false;
            const showSideHeader = Boolean(
              (compareContext && viewMode === "side" && !file.isBinary) ||
                (openSideConfig && !compareContext && !file.isPropertyOnly)
            );
            const leftRevBadge = !compareContext ? openSideConfig?.leftRevBadge ?? null : null;

            return (
              <div key={`${file.path}-${fIdx}`} className="diff-file-card">
                <div className="diff-file-sticky-head">
                  <div className="diff-file-header">
                    <span className="mono" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {file.path}
                    </span>
                    <span className="mono" style={{ fontSize: 11.2, display: "inline-flex", gap: 6, flexShrink: 0 }}>
                      {file.isBinary && <span className="st-badge st-unversioned">BIN</span>}
                      {file.isPropertyOnly && <span className="st-badge st-incoming">PROP</span>}
                      {file.additions > 0 && <span style={{ color: "var(--status-added)" }}>+{file.additions}</span>}
                      {file.deletions > 0 && <span style={{ color: "var(--status-deleted)" }}>-{file.deletions}</span>}
                    </span>
                  </div>

                  {showSideHeader && (
                    <div className="diff-side-header">
                      <div className="diff-side-col">
                        <div className="diff-side-col-label">
                          <span className="diff-side-badge left">{dict.diff.leftPrefix}</span>
                          <span className="mono diff-side-title" title={leftSideDisplay}>
                            {leftSideDisplay}
                          </span>
                          {leftRevBadge && (
                            <span
                              className="diff-side-rev-pill mono"
                              title={openSideConfig?.leftRevTooltip ?? leftRevBadge}
                            >
                              {leftRevBadge}
                            </span>
                          )}
                        </div>
                        {openSideConfig && !compareContext && (
                          <SideOpenSplitButton
                            dict={dict}
                            side="left"
                            menuKey={leftKey}
                            openMenuKey={openMenuKey}
                            setOpenMenuKey={setOpenMenuKey}
                            available={leftCanOpen}
                            readOnlyHint={openSideConfig.leftReadOnly ?? true}
                            busy={openingKey === leftKey}
                            externalEditor={openSideConfig.externalEditor}
                            onTrigger={(mode) => void triggerOpenSide(leftKey, "left", mode, file)}
                          />
                        )}
                      </div>
                      <div className="diff-side-col">
                        <div className="diff-side-col-label">
                          <span className="diff-side-badge right">{dict.diff.rightPrefix}</span>
                          <span className="diff-side-title" title={rightSideDisplay}>
                            {rightSideDisplay}
                          </span>
                        </div>
                        {openSideConfig && !compareContext && (
                          <SideOpenSplitButton
                            dict={dict}
                            side="right"
                            menuKey={rightKey}
                            openMenuKey={openMenuKey}
                            setOpenMenuKey={setOpenMenuKey}
                            available={rightCanOpen}
                            readOnlyHint={openSideConfig.rightReadOnly ?? false}
                            busy={openingKey === rightKey}
                            externalEditor={openSideConfig.externalEditor}
                            onTrigger={(mode) => void triggerOpenSide(rightKey, "right", mode, file)}
                          />
                        )}
                      </div>
                    </div>
                  )}
                </div>

                {file.isBinary ? (
                  <div style={{ padding: "12px 14px", fontFamily: "var(--font-sans)", color: "var(--text-secondary)" }}>
                    {dict.diff.binaryFile}
                  </div>
                ) : (
                  <>
                    {file.hunks.map((hunk: DiffHunk, hIdx: number) => {
                      const indexed = navIndex.hunkData.get(`${fIdx}-${hIdx}`);
                      const pairs = indexed?.pairs ?? pairHunkLines(hunk.lines);
                      return (
                        <div key={hIdx}>
                          <div className="diff-hunk-header" data-diff-hunk={`${fIdx}-${hIdx}`}>
                            {hunk.header}
                          </div>
                          {viewMode === "unified" ? (
                            <table className="diff-table">
                              <tbody>
                                {hunk.lines.map((line, lIdx) => {
                                  const blockId = indexed ? indexed.unifiedBlockIds[lIdx] : -1;
                                  const prevBlockId =
                                    indexed && lIdx > 0 ? indexed.unifiedBlockIds[lIdx - 1] : -1;
                                  const nextBlockId =
                                    indexed && lIdx + 1 < hunk.lines.length
                                      ? indexed.unifiedBlockIds[lIdx + 1]
                                      : -1;
                                  const isBlockStart = blockId !== -1 && blockId !== prevBlockId;
                                  const isBlockEnd = blockId !== -1 && blockId !== nextBlockId;
                                  const isActiveBlock = blockId !== -1 && blockId === activeDiffIdx;

                                  const conflictId = indexed ? indexed.unifiedConflictIds[lIdx] : -1;
                                  const prevConflictId =
                                    indexed && lIdx > 0 ? indexed.unifiedConflictIds[lIdx - 1] : -1;
                                  const isConflictStart =
                                    conflictId !== -1 && conflictId !== prevConflictId;
                                  const isActiveConflict =
                                    conflictId !== -1 && conflictId === activeConflictIdx;
                                  const isMarker = indexed ? indexed.unifiedIsMarker[lIdx] : false;

                                  const rowCls = [
                                    line.kind === "add"
                                      ? "diff-row-add"
                                      : line.kind === "delete"
                                      ? "diff-row-del"
                                      : "",
                                    isActiveBlock ? "diff-block-active" : "",
                                    isActiveBlock && isBlockStart ? "diff-block-active-start" : "",
                                    isActiveBlock && isBlockEnd ? "diff-block-active-end" : "",
                                    isMarker ? "diff-conflict-marker" : "",
                                    isActiveConflict ? "diff-conflict-active" : "",
                                  ]
                                    .filter(Boolean)
                                    .join(" ");

                                  const sign =
                                    line.kind === "add" ? "+" : line.kind === "delete" ? "-" : " ";
                                  const mode =
                                    line.kind === "add"
                                      ? "add"
                                      : line.kind === "delete"
                                      ? "del"
                                      : "ctx";
                                  return (
                                    <tr
                                      key={lIdx}
                                      className={rowCls}
                                      data-diff-block-start={isBlockStart ? blockId : undefined}
                                      data-conflict-block-start={
                                        isConflictStart ? conflictId : undefined
                                      }
                                      onClick={() => {
                                        if (blockId !== -1) focusDiff(blockId, false);
                                        if (conflictId !== -1) focusConflict(conflictId, false);
                                      }}
                                    >
                                      <td className="diff-ln">{line.oldLineNo ?? ""}</td>
                                      <td className="diff-ln">{line.newLineNo ?? ""}</td>
                                      <td className="diff-sign">{sign}</td>
                                      <td className="diff-code">{renderLineContent(line, mode)}</td>
                                    </tr>
                                  );
                                })}
                              </tbody>
                            </table>
                          ) : (
                            <table className="diff-table">
                              <colgroup>
                                <col style={{ width: 46 }} />
                                <col style={{ width: "calc(50% - 46px)" }} />
                                <col style={{ width: 46 }} />
                                <col style={{ width: "calc(50% - 46px)" }} />
                              </colgroup>
                              <tbody>
                                {pairs.map((pair, pIdx) => {
                                  const l = pair.left;
                                  const r = pair.right;
                                  const blockId = indexed ? indexed.sideBlockIds[pIdx] : -1;
                                  const prevBlockId =
                                    indexed && pIdx > 0 ? indexed.sideBlockIds[pIdx - 1] : -1;
                                  const nextBlockId =
                                    indexed && pIdx + 1 < pairs.length
                                      ? indexed.sideBlockIds[pIdx + 1]
                                      : -1;
                                  const isBlockStart = blockId !== -1 && blockId !== prevBlockId;
                                  const isBlockEnd = blockId !== -1 && blockId !== nextBlockId;
                                  const isActiveBlock = blockId !== -1 && blockId === activeDiffIdx;

                                  const conflictId = indexed ? indexed.sideConflictIds[pIdx] : -1;
                                  const prevConflictId =
                                    indexed && pIdx > 0 ? indexed.sideConflictIds[pIdx - 1] : -1;
                                  const isConflictStart =
                                    conflictId !== -1 && conflictId !== prevConflictId;
                                  const isActiveConflict =
                                    conflictId !== -1 && conflictId === activeConflictIdx;
                                  const isMarker = indexed ? indexed.sideIsMarker[pIdx] : false;

                                  const rowCls = [
                                    isActiveBlock ? "diff-block-active" : "",
                                    isActiveBlock && isBlockStart ? "diff-block-active-start" : "",
                                    isActiveBlock && isBlockEnd ? "diff-block-active-end" : "",
                                    isMarker ? "diff-conflict-marker" : "",
                                    isActiveConflict ? "diff-conflict-active" : "",
                                  ]
                                    .filter(Boolean)
                                    .join(" ");

                                  const lCls = !l
                                    ? "diff-cell-empty"
                                    : l.kind === "delete"
                                    ? "diff-cell-del"
                                    : "";
                                  const lLnCls = !l
                                    ? "diff-cell-empty"
                                    : l.kind === "delete"
                                    ? "diff-cell-del-ln"
                                    : "";
                                  const rCls = !r
                                    ? "diff-cell-empty"
                                    : r.kind === "add"
                                    ? "diff-cell-add"
                                    : "";
                                  const rLnCls = !r
                                    ? "diff-cell-empty"
                                    : r.kind === "add"
                                    ? "diff-cell-add-ln"
                                    : "";
                                  return (
                                    <tr
                                      key={pIdx}
                                      className={rowCls}
                                      data-diff-block-start={isBlockStart ? blockId : undefined}
                                      data-conflict-block-start={
                                        isConflictStart ? conflictId : undefined
                                      }
                                      onClick={() => {
                                        if (blockId !== -1) focusDiff(blockId, false);
                                        if (conflictId !== -1) focusConflict(conflictId, false);
                                      }}
                                    >
                                      <td className={`diff-ln ${lLnCls}`}>{l?.oldLineNo ?? ""}</td>
                                      <td
                                        className={`diff-code ${lCls}`}
                                        style={{ borderRight: "1px solid var(--border-subtle)" }}
                                      >
                                        {l
                                          ? renderLineContent(
                                              l,
                                              l.kind === "delete" ? "del" : "ctx"
                                            )
                                          : ""}
                                      </td>
                                      <td className={`diff-ln ${rLnCls}`}>{r?.newLineNo ?? ""}</td>
                                      <td className={`diff-code ${rCls}`}>
                                        {r
                                          ? renderLineContent(r, r.kind === "add" ? "add" : "ctx")
                                          : ""}
                                      </td>
                                    </tr>
                                  );
                                })}
                              </tbody>
                            </table>
                          )}
                        </div>
                      );
                    })}
                    {file.rawMeta.length > 0 && (
                      <div
                        style={{
                          padding: "8px 14px",
                          borderTop: "1px solid var(--border-subtle)",
                          background: "var(--bg-surface-alt)",
                          color: "var(--text-secondary)",
                          fontSize: 11.5,
                        }}
                      >
                        {file.rawMeta.map((m, mi) => (
                          <div key={mi}>{m}</div>
                        ))}
                      </div>
                    )}
                  </>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
