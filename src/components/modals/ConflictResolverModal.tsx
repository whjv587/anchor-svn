import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Code2,
  ExternalLink,
  Eye,
  FileCode2,
  FileWarning,
  Layers,
  RotateCcw,
  Save,
  ShieldAlert,
  SlidersHorizontal,
  X,
} from "lucide-react";
import type { I18nDict } from "../../i18n/zh";
import { fmt } from "../../i18n";
import type {
  ConflictFileInspection,
  ConflictLine,
  ConflictSegment,
} from "../../types/svn";
import { formatBytes, splitForMiddleEllipsis } from "../../lib/format";
import { api } from "../../lib/tauri";
import { IndeterminateBar, ModalProgressStrip, Spinner, ViewSkeleton } from "../LoadingUI";

export type ConflictBlockChoice =
  | "mine"
  | "theirs"
  | "both-mine-first"
  | "both-theirs-first";

interface ConflictResolverModalProps {
  dict: I18nDict;
  wcPath: string;
  paths: string[];
  onRefreshAfterResolve: (resolvedPaths: string[], markResolved: boolean) => Promise<void>;
  onQuickResolve: (paths: string[], accept: string) => Promise<void>;
  onNotify?: (text: string, type?: "info" | "success" | "error") => void;
  onError: (err: unknown) => void;
  onClose: () => void;
}

const CONTEXT_KEEP_LINES = 3;
const CONTEXT_COLLAPSE_THRESHOLD = 10;

function hasConflictMarkersInText(text: string): boolean {
  const lines = text.split(/\r?\n/);
  let inOpen = false;
  let seenSep = false;
  for (const line of lines) {
    if (line.startsWith("<<<<<<<") && (line.length === 7 || line[7] === " ")) {
      inOpen = true;
      seenSep = false;
    } else if (inOpen && line.trimEnd() === "=======") {
      seenSep = true;
    } else if (
      inOpen &&
      seenSep &&
      line.startsWith(">>>>>>>") &&
      (line.length === 7 || line[7] === " ")
    ) {
      return true;
    }
  }
  return false;
}

function resolveBlockLines(
  seg: ConflictSegment,
  choice: ConflictBlockChoice | undefined
): string[] {
  const mine = seg.mineLines.map((l) => l.text);
  const theirs = seg.theirsLines.map((l) => l.text);
  switch (choice) {
    case "mine":
      return mine;
    case "theirs":
      return theirs;
    case "both-mine-first":
      return [...mine, ...theirs];
    case "both-theirs-first":
      return [...theirs, ...mine];
    default:
      return seg.rawLines;
  }
}

function assembleMergedText(
  inspection: ConflictFileInspection,
  choices: Record<number, ConflictBlockChoice>
): string {
  const outLines: string[] = [];
  for (const seg of inspection.segments) {
    if (seg.kind === "common") {
      outLines.push(...seg.commonLines);
    } else {
      const idx = seg.conflictIndex ?? 0;
      outLines.push(...resolveBlockLines(seg, choices[idx]));
    }
  }
  const joined = outLines.join(inspection.eol || "\n");
  if (inspection.trailingNewline && outLines.length > 0) {
    return joined + (inspection.eol || "\n");
  }
  return joined;
}

function renderConflictLineContent(line: ConflictLine, side: "mine" | "theirs") {
  if (line.segments && line.segments.length > 0) {
    const cls = side === "mine" ? "cr-seg-mine" : "cr-seg-theirs";
    return line.segments.map((s, idx) =>
      s.emphasized ? (
        <span key={idx} className={cls}>
          {s.text}
        </span>
      ) : (
        <span key={idx}>{s.text}</span>
      )
    );
  }
  return line.text || " ";
}

function isTopmostModalElement(el: HTMLElement | null): boolean {
  if (!el) return false;
  const backdrops = document.querySelectorAll(".modal-backdrop");
  if (backdrops.length === 0) return true;
  return backdrops[backdrops.length - 1].contains(el);
}

export function ConflictResolverModal({
  dict,
  wcPath,
  paths,
  onRefreshAfterResolve,
  onQuickResolve,
  onNotify,
  onError,
  onClose,
}: ConflictResolverModalProps) {
  const cr = dict.modals.conflictResolver;
  const [selectedFile, setSelectedFile] = useState<string>(paths[0] ?? "");
  const [resolvedFiles, setResolvedFiles] = useState<Set<string>>(new Set());

  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [inspection, setInspection] = useState<ConflictFileInspection | null>(null);

  const [choices, setChoices] = useState<Record<number, ConflictBlockChoice>>({});
  const [activeConflictIdx, setActiveConflictIdx] = useState<number>(0);
  const [collapseUnchanged, setCollapseUnchanged] = useState<boolean>(true);
  const [expandedCommonIds, setExpandedCommonIds] = useState<Set<number>>(new Set());
  const [expandedBaseIds, setExpandedBaseIds] = useState<Set<number>>(new Set());

  const [resultMode, setResultMode] = useState<"preview" | "edit">("preview");
  const [manualText, setManualText] = useState<string>("");
  const [manualDirty, setManualDirty] = useState<boolean>(false);

  const [showStrategyPanel, setShowStrategyPanel] = useState<boolean>(false);
  const [strategyAccept, setStrategyAccept] = useState<string>("working");

  const [topPanePct, setTopPanePct] = useState<number>(58);

  const modalRef = useRef<HTMLDivElement>(null);
  const compareScrollRef = useRef<HTMLDivElement>(null);
  const mergedScrollRef = useRef<HTMLDivElement>(null);
  const inspectReqIdRef = useRef<number>(0);

  const [pathHead, pathTail] = useMemo(
    () => splitForMiddleEllipsis(selectedFile, "path"),
    [selectedFile]
  );

  // The parent passes a new onError on every render. Depending on it would reload the
  // file, and drop the choices made so far, each time the parent re-renders.
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  const loadInspection = useCallback(
    async (relPath: string) => {
      if (!relPath) return;
      inspectReqIdRef.current += 1;
      const reqId = inspectReqIdRef.current;
      setLoading(true);
      setChoices({});
      setActiveConflictIdx(0);
      setExpandedCommonIds(new Set());
      setExpandedBaseIds(new Set());
      setResultMode("preview");
      setManualText("");
      setManualDirty(false);
      setShowStrategyPanel(false);
      setStrategyAccept("working");
      try {
        const data = await api.inspectConflict(wcPath, relPath);
        if (reqId !== inspectReqIdRef.current) return;
        setInspection(data);
        setActiveConflictIdx(data.conflictCount > 0 ? 0 : -1);
      } catch (err) {
        if (reqId !== inspectReqIdRef.current) return;
        setInspection(null);
        onErrorRef.current(err);
      } finally {
        if (reqId === inspectReqIdRef.current) {
          setLoading(false);
        }
      }
    },
    [wcPath]
  );

  useEffect(() => {
    if (selectedFile) {
      void loadInspection(selectedFile);
    }
  }, [selectedFile, loadInspection]);

  const conflictSegments = useMemo(
    () => (inspection ? inspection.segments.filter((s) => s.kind === "conflict") : []),
    [inspection]
  );

  const totalConflicts = inspection?.conflictCount ?? 0;

  const unresolvedCount = useMemo(() => {
    if (!inspection || inspection.mode !== "markers") return 0;
    let rem = 0;
    for (const seg of conflictSegments) {
      const idx = seg.conflictIndex ?? 0;
      if (!choices[idx]) rem += 1;
    }
    return rem;
  }, [inspection, conflictSegments, choices]);

  const assembledText = useMemo(() => {
    if (!inspection) return "";
    return assembleMergedText(inspection, choices);
  }, [inspection, choices]);

  const effectiveMergedText = manualDirty ? manualText : assembledText;
  const manualHasMarkers = useMemo(
    () => (manualDirty ? hasConflictMarkersInText(manualText) : false),
    [manualDirty, manualText]
  );

  const canSaveAndResolve = useMemo(() => {
    if (!inspection || loading || busy) return false;
    if (inspection.mode !== "markers") return false;
    if (manualDirty) {
      return !manualHasMarkers;
    }
    return totalConflicts > 0 && unresolvedCount === 0;
  }, [inspection, loading, busy, manualDirty, manualHasMarkers, totalConflicts, unresolvedCount]);

  // Compute merged preview line items with continuous output line numbers
  const mergedPreviewBlocks = useMemo(() => {
    if (!inspection || inspection.mode !== "markers") return [];
    let lineNo = 1;
    return inspection.segments.map((seg, sIdx) => {
      if (seg.kind === "common") {
        const startNo = lineNo;
        lineNo += seg.commonLines.length;
        return {
          key: `m-common-${sIdx}`,
          kind: "common" as const,
          segIndex: sIdx,
          startLineNo: startNo,
          lines: seg.commonLines,
        };
      }
      const cIdx = seg.conflictIndex ?? 0;
      const choice = choices[cIdx];
      const lines = resolveBlockLines(seg, choice);
      const startNo = lineNo;
      lineNo += lines.length;
      return {
        key: `m-conflict-${cIdx}`,
        kind: "conflict" as const,
        conflictIndex: cIdx,
        choice,
        startLineNo: startNo,
        lines,
      };
    });
  }, [inspection, choices]);

  const scrollToConflict = useCallback((idx: number) => {
    if (idx < 0) return;
    setActiveConflictIdx(idx);
    const topTarget = compareScrollRef.current?.querySelector<HTMLElement>(
      `[data-resolver-conflict="${idx}"]`
    );
    if (topTarget) {
      topTarget.scrollIntoView({ behavior: "smooth", block: "center" });
    }
    const mergedTarget = mergedScrollRef.current?.querySelector<HTMLElement>(
      `[data-merged-conflict="${idx}"]`
    );
    if (mergedTarget) {
      mergedTarget.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }, []);

  const jumpConflict = useCallback(
    (delta: number) => {
      if (totalConflicts <= 0) return;
      const next =
        activeConflictIdx < 0
          ? delta >= 0
            ? 0
            : totalConflicts - 1
          : (activeConflictIdx + delta + totalConflicts) % totalConflicts;
      scrollToConflict(next);
    },
    [activeConflictIdx, totalConflicts, scrollToConflict]
  );

  // Keyboard shortcuts inside Conflict Resolver: F7/Shift+F7 and F8/Shift+F8 navigate conflicts
  useEffect(() => {
    if (totalConflicts <= 0) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (!isTopmostModalElement(modalRef.current)) return;

      if (e.key === "F7" || e.key === "F8") {
        e.preventDefault();
        jumpConflict(e.shiftKey ? -1 : 1);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [totalConflicts, jumpConflict]);

  const setBlockChoice = (cIdx: number, choice: ConflictBlockChoice) => {
    setChoices((prev) => ({ ...prev, [cIdx]: choice }));
    if (manualDirty) {
      setManualDirty(false);
    }
    setActiveConflictIdx(cIdx);
  };

  const resetBlockChoice = (cIdx: number) => {
    setChoices((prev) => {
      const next = { ...prev };
      delete next[cIdx];
      return next;
    });
    if (manualDirty) {
      setManualDirty(false);
    }
    setActiveConflictIdx(cIdx);
  };

  const applyAllChoice = (choice: ConflictBlockChoice) => {
    if (!inspection) return;
    const next: Record<number, ConflictBlockChoice> = {};
    for (const seg of conflictSegments) {
      const idx = seg.conflictIndex ?? 0;
      next[idx] = choice;
    }
    setChoices(next);
    if (manualDirty) {
      setManualDirty(false);
      setResultMode("preview");
    }
  };

  const resetAllChoices = () => {
    setChoices({});
    if (manualDirty) {
      setManualDirty(false);
      setResultMode("preview");
    }
  };

  const switchToEditMode = () => {
    if (!manualDirty) {
      setManualText(assembledText);
    }
    setResultMode("edit");
  };

  const switchToPreviewMode = () => {
    setResultMode("preview");
  };

  const revertManualToBlocks = () => {
    setManualDirty(false);
    setManualText(assembledText);
    setResultMode("preview");
  };

  const advanceOrCloseAfterResolve = (resolvedPath: string) => {
    const nextResolved = new Set(resolvedFiles);
    nextResolved.add(resolvedPath);
    setResolvedFiles(nextResolved);

    const remaining = paths.filter((p) => !nextResolved.has(p));
    if (remaining.length > 0) {
      setSelectedFile(remaining[0]);
    } else {
      onClose();
    }
  };

  const handleSave = async (markResolved: boolean) => {
    if (!inspection || busy) return;
    setBusy(true);
    try {
      await api.saveConflictResolution(wcPath, selectedFile, effectiveMergedText, markResolved);
      await onRefreshAfterResolve([selectedFile], markResolved);
      onNotify?.(markResolved ? cr.resolvedToast : cr.savedToast, "success");
      if (markResolved) {
        advanceOrCloseAfterResolve(selectedFile);
      } else {
        await loadInspection(selectedFile);
      }
    } catch (err) {
      onError(err);
    } finally {
      setBusy(false);
    }
  };

  const handleApplyStrategy = async (targetPaths: string[]) => {
    if (busy || targetPaths.length === 0) return;
    setBusy(true);
    try {
      await onQuickResolve(targetPaths, strategyAccept);
      const nextResolved = new Set(resolvedFiles);
      targetPaths.forEach((p) => nextResolved.add(p));
      setResolvedFiles(nextResolved);
      const remaining = paths.filter((p) => !nextResolved.has(p));
      if (remaining.length > 0) {
        setSelectedFile(remaining[0]);
      } else {
        onClose();
      }
    } catch {
      // Handled by caller
    } finally {
      setBusy(false);
    }
  };

  const startVerticalSplitDrag = (e: React.MouseEvent) => {
    e.preventDefault();
    const workspace = (e.currentTarget as HTMLElement).parentElement;
    if (!workspace) return;
    const rect = workspace.getBoundingClientRect();
    const onMove = (me: MouseEvent) => {
      const pct = ((me.clientY - rect.top) / rect.height) * 100;
      setTopPanePct(Math.max(28, Math.min(78, pct)));
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const choiceStatusLabel = (choice: ConflictBlockChoice | undefined) => {
    switch (choice) {
      case "mine":
        return cr.resolvedMine;
      case "theirs":
        return cr.resolvedTheirs;
      case "both-mine-first":
        return cr.resolvedBothMineFirst;
      case "both-theirs-first":
        return cr.resolvedBothTheirsFirst;
      default:
        return cr.unresolvedBadge;
    }
  };

  const svnStrategies = [
    { key: "working", label: dict.modals.conflict.working },
    { key: "mine-full", label: dict.modals.conflict.mineFull },
    { key: "theirs-full", label: dict.modals.conflict.theirsFull },
    { key: "base", label: dict.modals.conflict.base },
    { key: "mine-conflict", label: dict.modals.conflict.mineConflict },
    { key: "theirs-conflict", label: dict.modals.conflict.theirsConflict },
  ];

  const isMarkersMode = inspection?.mode === "markers" && !showStrategyPanel;

  const renderFallbackMetaCard = () => {
    if (!inspection) return null;
    let title = cr.noMarkersTitle;
    let desc = cr.noMarkersDesc;
    if (inspection.mode === "binary") {
      title = cr.binaryTitle;
      desc = cr.binaryDesc;
    } else if (inspection.mode === "tree_only") {
      title = cr.treeTitle;
      desc = cr.treeDesc;
    } else if (inspection.mode === "prop_only") {
      title = cr.propTitle;
      desc = cr.propDesc;
    } else if (inspection.mode === "missing") {
      title = cr.missingTitle;
      desc = cr.missingDesc;
    }

    const sidecarEntries = [
      inspection.sidecars.mineFile
        ? {
            role: "Mine",
            name: inspection.sidecars.mineFile,
            bytes: inspection.sidecars.mineBytes,
          }
        : null,
      inspection.sidecars.baseFile
        ? {
            role: "Base",
            name: inspection.sidecars.baseFile,
            bytes: inspection.sidecars.baseBytes,
          }
        : null,
      inspection.sidecars.theirsFile
        ? {
            role: "Theirs",
            name: inspection.sidecars.theirsFile,
            bytes: inspection.sidecars.theirsBytes,
          }
        : null,
      inspection.sidecars.propRejectFile
        ? {
            role: "Prop",
            name: inspection.sidecars.propRejectFile,
            bytes: null,
          }
        : null,
    ].filter(Boolean) as Array<{ role: string; name: string; bytes?: number | null }>;

    return (
      <div className="cr-strategy-workspace">
        <div className="cr-strategy-card">
          <div className="cr-strategy-intro">
            <div className="cr-strategy-icon">
              {inspection.mode === "binary" ? (
                <FileWarning size={20} />
              ) : (
                <AlertTriangle size={20} />
              )}
            </div>
            <div>
              <h3>{showStrategyPanel ? dict.modals.conflict.title : title}</h3>
              <p>{showStrategyPanel ? cr.bulkNote : desc}</p>
            </div>
          </div>

          {inspection.treeConflictDetail && (
            <div className="cr-detail-box mono">
              <strong>{cr.typeTree}:</strong> {inspection.treeConflictDetail}
            </div>
          )}

          {inspection.propRejectContent && (
            <div className="cr-prej-box">
              <div className="cr-prej-header">{cr.propTitle}</div>
              <pre className="mono">{inspection.propRejectContent}</pre>
            </div>
          )}

          {sidecarEntries.length > 0 && (
            <div className="cr-sidecars-row">
              <span className="cr-sidecars-label">{cr.sidecarsLabel}:</span>
              {sidecarEntries.map((sc) => (
                <span key={`${sc.role}-${sc.name}`} className="cr-sidecar-chip mono">
                  <strong>{sc.role}</strong>
                  <span>{sc.name}</span>
                  {sc.bytes != null && (
                    <span className="cr-sidecar-size">{formatBytes(sc.bytes)}</span>
                  )}
                </span>
              ))}
            </div>
          )}

          <div className="cr-strategy-list">
            {svnStrategies.map((opt) => (
              <label
                key={opt.key}
                className={`cr-strategy-option ${strategyAccept === opt.key ? "active" : ""}`}
              >
                <input
                  type="radio"
                  name="cr-resolve-accept"
                  checked={strategyAccept === opt.key}
                  disabled={busy}
                  onChange={() => setStrategyAccept(opt.key)}
                />
                <span>{opt.label}</span>
              </label>
            ))}
          </div>

          {!showStrategyPanel &&
            inspection.mode === "no_markers_text" &&
            inspection.workingText != null && (
              <div className="cr-prej-box" style={{ maxHeight: 220 }}>
                <div className="cr-prej-header">{dict.diff.workingCopyLabel}</div>
                <pre className="mono">{inspection.workingText}</pre>
              </div>
            )}
        </div>
      </div>
    );
  };

  return (
    <div className="modal-backdrop" onClick={() => !busy && onClose()}>
      <div
        ref={modalRef}
        className="modal-dialog conflict-resolver-dialog"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="modal-header">
          <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0, flex: 1 }}>
            <ShieldAlert size={16} style={{ color: "var(--status-conflicted)", flexShrink: 0 }} />
            <h2 style={{ flexShrink: 0 }}>{cr.title}</h2>
            <span className="compare-file-pill mono" title={selectedFile}>
              {pathTail ? (
                <span className="mid-ellipsis">
                  <span className="mid-ellipsis-head">{pathHead}</span>
                  <span className="mid-ellipsis-tail">{pathTail}</span>
                </span>
              ) : (
                selectedFile
              )}
            </span>
            {inspection && (
              <div className="cr-type-badges">
                {inspection.hasTextConflict && inspection.mode !== "binary" && (
                  <span className="st-badge st-conflicted">{cr.typeText}</span>
                )}
                {inspection.mode === "binary" && (
                  <span className="st-badge st-modified">{cr.typeBinary}</span>
                )}
                {inspection.hasPropConflict && (
                  <span className="st-badge st-incoming">{cr.typeProp}</span>
                )}
                {inspection.hasTreeConflict && (
                  <span className="st-badge st-deleted">{cr.typeTree}</span>
                )}
              </div>
            )}
          </div>
          <button className="mini-icon-btn" disabled={busy} onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        {busy && <ModalProgressStrip label={cr.saving} />}

        {/* Top Action Toolbar (Markers Mode & Strategy Toggle) */}
        {inspection && (
          <div className="cr-toolbar">
            <div className="cr-toolbar-group">
              {inspection.mode === "markers" && !showStrategyPanel && (
                <>
                  <div className="diff-nav-group conflict" role="group">
                    <button
                      type="button"
                      className="diff-nav-btn"
                      disabled={totalConflicts <= 0}
                      onClick={() => jumpConflict(-1)}
                      title={`${cr.prevConflict} (Shift+F7)`}
                    >
                      <ArrowUp size={12} />
                      <span className="diff-nav-label">{cr.prevConflict}</span>
                    </button>
                    <button
                      type="button"
                      className="diff-nav-counter tabular"
                      onClick={() =>
                        scrollToConflict(activeConflictIdx >= 0 ? activeConflictIdx : 0)
                      }
                    >
                      {fmt(cr.conflictNav, {
                        current: activeConflictIdx >= 0 ? activeConflictIdx + 1 : 1,
                        total: totalConflicts,
                      })}
                    </button>
                    <button
                      type="button"
                      className="diff-nav-btn"
                      disabled={totalConflicts <= 0}
                      onClick={() => jumpConflict(1)}
                      title={`${cr.nextConflict} (F7)`}
                    >
                      <span className="diff-nav-label">{cr.nextConflict}</span>
                      <ArrowDown size={12} />
                    </button>
                  </div>

                  {!manualDirty ? (
                    unresolvedCount > 0 ? (
                      <span className="cr-status-pill pending tabular">
                        <AlertTriangle size={12} />
                        {fmt(cr.remainingCount, { count: unresolvedCount })}
                      </span>
                    ) : (
                      <span className="cr-status-pill ready tabular">
                        <CheckCircle2 size={12} />
                        {fmt(cr.allResolvedReady, { total: totalConflicts })}
                      </span>
                    )
                  ) : manualHasMarkers ? (
                    <span className="cr-status-pill pending">
                      <AlertTriangle size={12} />
                      {cr.manualMarkersWarning}
                    </span>
                  ) : (
                    <span className="cr-status-pill ready">
                      <CheckCircle2 size={12} />
                      {cr.manualReady}
                    </span>
                  )}

                  <button
                    type="button"
                    className={`chip ${collapseUnchanged ? "active" : ""}`}
                    onClick={() => {
                      setCollapseUnchanged((v) => !v);
                      setExpandedCommonIds(new Set());
                    }}
                  >
                    {cr.collapseUnchanged}
                  </button>
                </>
              )}
            </div>

            <div className="cr-toolbar-group right">
              {inspection.mode === "markers" && !showStrategyPanel && (
                <>
                  <button
                    type="button"
                    className="btn sm"
                    disabled={busy}
                    onClick={() => applyAllChoice("mine")}
                  >
                    {cr.allMine}
                  </button>
                  <button
                    type="button"
                    className="btn sm"
                    disabled={busy}
                    onClick={() => applyAllChoice("theirs")}
                  >
                    {cr.allTheirs}
                  </button>
                  <button
                    type="button"
                    className="btn sm ghost"
                    disabled={busy || (Object.keys(choices).length === 0 && !manualDirty)}
                    onClick={resetAllChoices}
                    title={cr.resetAll}
                  >
                    <RotateCcw size={12} />
                    <span>{cr.resetAll}</span>
                  </button>
                </>
              )}

              {inspection.mode === "markers" && (
                <button
                  type="button"
                  className={`btn sm ${showStrategyPanel ? "primary" : ""}`}
                  disabled={busy}
                  onClick={() => setShowStrategyPanel((v) => !v)}
                >
                  <SlidersHorizontal size={12} />
                  <span>{cr.quickStrategyBtn}</span>
                </button>
              )}

              <button
                type="button"
                className="btn sm ghost"
                disabled={busy}
                onClick={() => {
                  void api.openInExternalEditor(inspection.absPath).catch(onError);
                }}
                title={cr.openExternal}
              >
                <ExternalLink size={12} />
                <span>{cr.openExternal}</span>
              </button>
            </div>
            {loading && <IndeterminateBar subtle className="overlay-bar" />}
          </div>
        )}

        {/* Main Content Area */}
        <div className="cr-body">
          {/* Optional multi-file list sidebar */}
          {paths.length > 1 && (
            <aside className="cr-file-sidebar">
              <div className="cr-file-sidebar-header">
                <Layers size={13} />
                <strong>{fmt(cr.filesTitle, { count: paths.length })}</strong>
              </div>
              <div className="list-scroll cr-file-list">
                {paths.map((p) => {
                  const isActive = p === selectedFile;
                  const isDone = resolvedFiles.has(p);
                  const [h, t] = splitForMiddleEllipsis(p, "path");
                  return (
                    <button
                      key={p}
                      type="button"
                      className={`cr-file-item ${isActive ? "active" : ""} ${isDone ? "done" : ""}`}
                      onClick={() => !busy && setSelectedFile(p)}
                      title={p}
                    >
                      <FileCode2 size={13} style={{ flexShrink: 0 }} />
                      <span className="cr-file-item-name mono">
                        {t ? (
                          <span className="mid-ellipsis">
                            <span className="mid-ellipsis-head">{h}</span>
                            <span className="mid-ellipsis-tail">{t}</span>
                          </span>
                        ) : (
                          p
                        )}
                      </span>
                      {isDone && (
                        <span className="cr-file-done-badge">
                          <Check size={11} />
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </aside>
          )}

          {/* Workspace */}
          <div className="cr-workspace">
            {loading ? (
              <div style={{ padding: 16, flex: 1 }}>
                <ViewSkeleton variant="diff" label={cr.loading} rows={12} />
              </div>
            ) : !inspection ? (
              <div className="empty-state">{cr.missingTitle}</div>
            ) : isMarkersMode ? (
              <div className="cr-three-pane">
                {/* Top Half: Aligned Mine (Left) vs Theirs (Right) */}
                <div className="cr-top-pane" style={{ height: `${topPanePct}%` }}>
                  <div className="cr-pane-headers">
                    <div className="cr-pane-head mine">
                      <span className="cr-pane-dot mine" />
                      <strong>{cr.paneMine}</strong>
                      <span className="cr-pane-rev mono">{inspection.mineLabel}</span>
                    </div>
                    <div className="cr-pane-head theirs">
                      <span className="cr-pane-dot theirs" />
                      <strong>{cr.paneTheirs}</strong>
                      <span className="cr-pane-rev mono">{inspection.theirsLabel}</span>
                    </div>
                  </div>

                  <div className="cr-compare-scroll" ref={compareScrollRef}>
                    {inspection.segments.map((seg, sIdx) => {
                      if (seg.kind === "common") {
                        const isCollapsible =
                          collapseUnchanged &&
                          !expandedCommonIds.has(sIdx) &&
                          seg.commonLines.length > CONTEXT_COLLAPSE_THRESHOLD;

                        if (isCollapsible) {
                          const head = seg.commonLines.slice(0, CONTEXT_KEEP_LINES);
                          const tail = seg.commonLines.slice(-CONTEXT_KEEP_LINES);
                          const hiddenCount =
                            seg.commonLines.length - CONTEXT_KEEP_LINES * 2;
                          const tailStartLine =
                            seg.commonStartLine + seg.commonLines.length - CONTEXT_KEEP_LINES;
                          return (
                            <div key={`c-${sIdx}`} className="cr-common-section">
                              <table className="cr-table">
                                <colgroup>
                                  <col style={{ width: 46 }} />
                                  <col style={{ width: "calc(50% - 46px)" }} />
                                  <col style={{ width: 46 }} />
                                  <col style={{ width: "calc(50% - 46px)" }} />
                                </colgroup>
                                <tbody>
                                  {head.map((line, li) => (
                                    <tr key={`h-${li}`} className="cr-row-common">
                                      <td className="cr-ln">{seg.commonStartLine + li}</td>
                                      <td className="cr-code cr-col-left">{line || " "}</td>
                                      <td className="cr-ln">{seg.commonStartLine + li}</td>
                                      <td className="cr-code">{line || " "}</td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                              <button
                                type="button"
                                className="cr-expand-bar"
                                onClick={() =>
                                  setExpandedCommonIds((prev) => {
                                    const next = new Set(prev);
                                    next.add(sIdx);
                                    return next;
                                  })
                                }
                              >
                                <ChevronRight size={12} />
                                <span>{fmt(cr.expandLines, { count: hiddenCount })}</span>
                              </button>
                              <table className="cr-table">
                                <colgroup>
                                  <col style={{ width: 46 }} />
                                  <col style={{ width: "calc(50% - 46px)" }} />
                                  <col style={{ width: 46 }} />
                                  <col style={{ width: "calc(50% - 46px)" }} />
                                </colgroup>
                                <tbody>
                                  {tail.map((line, li) => (
                                    <tr key={`t-${li}`} className="cr-row-common">
                                      <td className="cr-ln">{tailStartLine + li}</td>
                                      <td className="cr-code cr-col-left">{line || " "}</td>
                                      <td className="cr-ln">{tailStartLine + li}</td>
                                      <td className="cr-code">{line || " "}</td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            </div>
                          );
                        }

                        return (
                          <table key={`c-${sIdx}`} className="cr-table">
                            <colgroup>
                              <col style={{ width: 46 }} />
                              <col style={{ width: "calc(50% - 46px)" }} />
                              <col style={{ width: 46 }} />
                              <col style={{ width: "calc(50% - 46px)" }} />
                            </colgroup>
                            <tbody>
                              {seg.commonLines.map((line, li) => (
                                <tr key={li} className="cr-row-common">
                                  <td className="cr-ln">{seg.commonStartLine + li}</td>
                                  <td className="cr-code cr-col-left">{line || " "}</td>
                                  <td className="cr-ln">{seg.commonStartLine + li}</td>
                                  <td className="cr-code">{line || " "}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        );
                      }

                      // Conflict Block
                      const cIdx = seg.conflictIndex ?? 0;
                      const choice = choices[cIdx];
                      const isActive = activeConflictIdx === cIdx;
                      const isResolved = Boolean(choice);
                      const hasBase = seg.baseLines.length > 0;
                      const baseOpen = expandedBaseIds.has(cIdx);
                      const rowCount = Math.max(seg.mineLines.length, seg.theirsLines.length, 1);

                      const mineUsed =
                        choice === "mine" ||
                        choice === "both-mine-first" ||
                        choice === "both-theirs-first";
                      const theirsUsed =
                        choice === "theirs" ||
                        choice === "both-mine-first" ||
                        choice === "both-theirs-first";
                      const mineMuted = isResolved && !mineUsed;
                      const theirsMuted = isResolved && !theirsUsed;

                      return (
                        <div
                          key={`k-${cIdx}`}
                          className={`cr-conflict-block ${isActive ? "active" : ""} ${isResolved ? "resolved" : "unresolved"}`}
                          data-resolver-conflict={cIdx}
                          onClick={() => setActiveConflictIdx(cIdx)}
                        >
                          <div className="cr-block-toolbar">
                            <div className="cr-block-title-group">
                              <span className={`cr-block-num ${isResolved ? "resolved" : ""}`}>
                                {fmt(cr.conflictBlockTitle, { index: cIdx + 1 })}
                              </span>
                              <span
                                className={`cr-block-badge ${isResolved ? "resolved" : "unresolved"}`}
                              >
                                {isResolved ? <Check size={11} /> : <AlertTriangle size={11} />}
                                {choiceStatusLabel(choice)}
                              </span>
                              <span className="cr-block-line-hint mono">
                                L{seg.startLine}
                              </span>
                            </div>

                            <div className="cr-block-actions">
                              {hasBase && (
                                <button
                                  type="button"
                                  className={`cr-act-btn ghost ${baseOpen ? "active" : ""}`}
                                  onClick={(ev) => {
                                    ev.stopPropagation();
                                    setExpandedBaseIds((prev) => {
                                      const next = new Set(prev);
                                      if (next.has(cIdx)) next.delete(cIdx);
                                      else next.add(cIdx);
                                      return next;
                                    });
                                  }}
                                >
                                  {baseOpen ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                                  <span>{baseOpen ? cr.hideBase : cr.showBase}</span>
                                </button>
                              )}
                              <button
                                type="button"
                                className={`cr-act-btn mine ${choice === "mine" ? "selected" : ""}`}
                                onClick={(ev) => {
                                  ev.stopPropagation();
                                  setBlockChoice(cIdx, "mine");
                                }}
                              >
                                {cr.useMine}
                              </button>
                              <button
                                type="button"
                                className={`cr-act-btn theirs ${choice === "theirs" ? "selected" : ""}`}
                                onClick={(ev) => {
                                  ev.stopPropagation();
                                  setBlockChoice(cIdx, "theirs");
                                }}
                              >
                                {cr.useTheirs}
                              </button>
                              <button
                                type="button"
                                className={`cr-act-btn both ${choice === "both-mine-first" ? "selected" : ""}`}
                                onClick={(ev) => {
                                  ev.stopPropagation();
                                  setBlockChoice(cIdx, "both-mine-first");
                                }}
                              >
                                {cr.useBothMineFirst}
                              </button>
                              <button
                                type="button"
                                className={`cr-act-btn both ${choice === "both-theirs-first" ? "selected" : ""}`}
                                onClick={(ev) => {
                                  ev.stopPropagation();
                                  setBlockChoice(cIdx, "both-theirs-first");
                                }}
                              >
                                {cr.useBothTheirsFirst}
                              </button>
                              {isResolved && (
                                <button
                                  type="button"
                                  className="cr-act-btn ghost icon-only"
                                  onClick={(ev) => {
                                    ev.stopPropagation();
                                    resetBlockChoice(cIdx);
                                  }}
                                  title={cr.resetBlock}
                                >
                                  <RotateCcw size={11} />
                                </button>
                              )}
                            </div>
                          </div>

                          {hasBase && baseOpen && (
                            <div className="cr-base-box">
                              <div className="cr-base-box-header">
                                <span>{cr.paneBase}</span>
                                {seg.baseLabel && (
                                  <span className="mono">{seg.baseLabel}</span>
                                )}
                              </div>
                              <pre className="mono">{seg.baseLines.join("\n")}</pre>
                            </div>
                          )}

                          <table className="cr-table">
                            <colgroup>
                              <col style={{ width: 46 }} />
                              <col style={{ width: "calc(50% - 46px)" }} />
                              <col style={{ width: 46 }} />
                              <col style={{ width: "calc(50% - 46px)" }} />
                            </colgroup>
                            <tbody>
                              {Array.from({ length: rowCount }).map((_, rIdx) => {
                                const mLine = seg.mineLines[rIdx] ?? null;
                                const tLine = seg.theirsLines[rIdx] ?? null;
                                const mEmptyBanner = seg.mineLines.length === 0 && rIdx === 0;
                                const tEmptyBanner = seg.theirsLines.length === 0 && rIdx === 0;
                                return (
                                  <tr key={rIdx}>
                                    <td
                                      className={`cr-ln ${
                                        mLine
                                          ? mineMuted
                                            ? "cr-ln-muted"
                                            : "cr-ln-mine"
                                          : "cr-cell-empty"
                                      }`}
                                    >
                                      {mLine ? mLine.lineNo : ""}
                                    </td>
                                    <td
                                      className={`cr-code cr-col-left ${
                                        mLine
                                          ? mineMuted
                                            ? "cr-cell-muted"
                                            : mineUsed
                                            ? "cr-cell-mine chosen"
                                            : "cr-cell-mine"
                                          : "cr-cell-empty"
                                      }`}
                                    >
                                      {mLine ? (
                                        renderConflictLineContent(mLine, "mine")
                                      ) : mEmptyBanner ? (
                                        <span className="cr-empty-hint">{cr.emptySide}</span>
                                      ) : (
                                        ""
                                      )}
                                    </td>
                                    <td
                                      className={`cr-ln ${
                                        tLine
                                          ? theirsMuted
                                            ? "cr-ln-muted"
                                            : "cr-ln-theirs"
                                          : "cr-cell-empty"
                                      }`}
                                    >
                                      {tLine ? tLine.lineNo : ""}
                                    </td>
                                    <td
                                      className={`cr-code ${
                                        tLine
                                          ? theirsMuted
                                            ? "cr-cell-muted"
                                            : theirsUsed
                                            ? "cr-cell-theirs chosen"
                                            : "cr-cell-theirs"
                                          : "cr-cell-empty"
                                      }`}
                                    >
                                      {tLine ? (
                                        renderConflictLineContent(tLine, "theirs")
                                      ) : tEmptyBanner ? (
                                        <span className="cr-empty-hint">{cr.emptySide}</span>
                                      ) : (
                                        ""
                                      )}
                                    </td>
                                  </tr>
                                );
                              })}
                            </tbody>
                          </table>
                        </div>
                      );
                    })}
                  </div>
                </div>

                {/* Horizontal Draggable Splitter */}
                <div className="cr-splitter-h" onMouseDown={startVerticalSplitDrag} />

                {/* Bottom Half: Live Merged Result Preview / Manual Editor */}
                <div className="cr-bottom-pane">
                  <div className="cr-merged-header">
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <span className="cr-pane-dot merged" />
                      <strong>{cr.paneMerged}</strong>
                      {manualDirty && (
                        <span className="st-badge st-modified">{cr.resolvedManual}</span>
                      )}
                    </div>

                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      {manualDirty && (
                        <button
                          type="button"
                          className="btn sm ghost"
                          onClick={revertManualToBlocks}
                        >
                          <RotateCcw size={11} />
                          <span>{cr.manualResetBtn}</span>
                        </button>
                      )}
                      <div className="segmented">
                        <button
                          type="button"
                          className={`seg-btn ${resultMode === "preview" ? "active" : ""}`}
                          onClick={switchToPreviewMode}
                        >
                          <Eye size={12} />
                          {cr.previewMode}
                        </button>
                        <button
                          type="button"
                          className={`seg-btn ${resultMode === "edit" ? "active" : ""}`}
                          onClick={switchToEditMode}
                        >
                          <Code2 size={12} />
                          {cr.editMode}
                        </button>
                      </div>
                    </div>
                  </div>

                  {resultMode === "edit" ? (
                    <textarea
                      className="cr-manual-editor mono"
                      value={manualDirty ? manualText : assembledText}
                      spellCheck={false}
                      onChange={(e) => {
                        setManualText(e.target.value);
                        setManualDirty(true);
                      }}
                    />
                  ) : (
                    <div className="cr-merged-scroll" ref={mergedScrollRef}>
                      {manualDirty ? (
                        <table className="cr-table">
                          <colgroup>
                            <col style={{ width: 52 }} />
                            <col />
                          </colgroup>
                          <tbody>
                            {manualText.split(/\r?\n/).map((line, idx) => (
                              <tr key={idx} className="cr-row-common">
                                <td className="cr-ln">{idx + 1}</td>
                                <td className="cr-code">{line || " "}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      ) : (
                        mergedPreviewBlocks.map((blk) => {
                          if (blk.kind === "common") {
                            return (
                              <table key={blk.key} className="cr-table">
                                <colgroup>
                                  <col style={{ width: 52 }} />
                                  <col />
                                </colgroup>
                                <tbody>
                                  {blk.lines.map((line, li) => (
                                    <tr key={li} className="cr-row-common">
                                      <td className="cr-ln">{blk.startLineNo + li}</td>
                                      <td className="cr-code">{line || " "}</td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            );
                          }

                          const isResolved = Boolean(blk.choice);
                          const isActive = activeConflictIdx === blk.conflictIndex;
                          return (
                            <div
                              key={blk.key}
                              className={`cr-merged-chunk ${isResolved ? "resolved" : "unresolved"} ${isActive ? "active" : ""}`}
                              data-merged-conflict={blk.conflictIndex}
                              onClick={() => scrollToConflict(blk.conflictIndex)}
                            >
                              <div className="cr-merged-chunk-bar">
                                <span className="mono">
                                  #{blk.conflictIndex + 1}
                                </span>
                                <span>{choiceStatusLabel(blk.choice)}</span>
                                {!isResolved && (
                                  <span style={{ opacity: 0.8 }}>
                                    — {cr.unresolvedBlockHint}
                                  </span>
                                )}
                              </div>
                              {blk.lines.length === 0 ? (
                                <div className="cr-merged-empty-line">
                                  {cr.emptySide}
                                </div>
                              ) : (
                                <table className="cr-table">
                                  <colgroup>
                                    <col style={{ width: 52 }} />
                                    <col />
                                  </colgroup>
                                  <tbody>
                                    {blk.lines.map((line, li) => (
                                      <tr
                                        key={li}
                                        className={
                                          isResolved
                                            ? "cr-merged-row-resolved"
                                            : "cr-merged-row-unresolved"
                                        }
                                      >
                                        <td className="cr-ln">{blk.startLineNo + li}</td>
                                        <td className="cr-code">{line || " "}</td>
                                      </tr>
                                    ))}
                                  </tbody>
                                </table>
                              )}
                            </div>
                          );
                        })
                      )}
                    </div>
                  )}
                </div>
              </div>
            ) : (
              renderFallbackMetaCard()
            )}
          </div>
        </div>

        {/* Footer */}
        <div className="modal-footer cr-footer">
          <div className="cr-footer-left">
            {isMarkersMode && inspection && (
              <span className="form-hint" style={{ margin: 0 }}>
                {manualDirty
                  ? manualHasMarkers
                    ? cr.manualMarkersWarning
                    : cr.manualReady
                  : unresolvedCount > 0
                  ? fmt(cr.remainingCount, { count: unresolvedCount })
                  : fmt(cr.allResolvedReady, { total: totalConflicts })}
              </span>
            )}
          </div>

          <div className="cr-footer-actions">
            <button type="button" className="btn" disabled={busy} onClick={onClose}>
              {dict.common.cancel}
            </button>

            {isMarkersMode ? (
              <>
                <button
                  type="button"
                  className="btn"
                  disabled={busy || loading || !inspection}
                  onClick={() => void handleSave(false)}
                >
                  <Save size={13} />
                  <span>{cr.saveOnly}</span>
                </button>
                <button
                  type="button"
                  className="btn primary"
                  disabled={!canSaveAndResolve}
                  onClick={() => void handleSave(true)}
                  title={
                    !canSaveAndResolve
                      ? manualDirty && manualHasMarkers
                        ? cr.manualMarkersWarning
                        : fmt(cr.remainingCount, { count: unresolvedCount })
                      : cr.saveAndResolve
                  }
                >
                  {busy ? <Spinner size={13} /> : <CheckCircle2 size={13} />}
                  <span>{busy ? cr.saving : cr.saveAndResolve}</span>
                </button>
              </>
            ) : (
              <button
                type="button"
                className="btn primary"
                disabled={busy || loading || !inspection}
                onClick={() => void handleApplyStrategy([selectedFile])}
              >
                {busy ? <Spinner size={13} /> : <CheckCircle2 size={13} />}
                <span>{busy ? dict.loading.resolving : cr.applyStrategy}</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
