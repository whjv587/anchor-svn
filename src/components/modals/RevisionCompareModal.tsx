import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeftRight,
  CheckCircle2,
  FileCode2,
  Folder,
  GitCompare,
  History,
  Info,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import type { I18nDict } from "../../i18n/zh";
import { fmt } from "../../i18n";
import type {
  CompareRevisionResult,
  DiffSummaryEntry,
  DiffSummaryResult,
  LogEntry,
} from "../../types/svn";
import { formatShortDate, splitForMiddleEllipsis, statusCssClass } from "../../lib/format";
import { api } from "../../lib/tauri";
import { openDiffSideInExternalApp } from "../../lib/openDiffFile";
import { DiffViewer, type DiffCompareContext, type DiffSideOpenConfig } from "../DiffViewer";
import { IndeterminateBar, Spinner, ViewSkeleton } from "../LoadingUI";
import { RevisionPicker } from "../RevisionPicker";

interface RevisionCompareModalProps {
  dict: I18nDict;
  /** Local WC root, local subdirectory, or remote SVN URL. */
  target: string;
  /** Optional local working copy root for context. */
  wcPath?: string | null;
  /** Human-readable scope label displayed in the header subtitle. */
  scopeLabel: string;
  initialLeftRev?: string | null;
  initialRightRev?: string | null;
  showFullFile: boolean;
  onToggleShowFullFile: () => void;
  platform: string;
  externalEditor?: string | null;
  onError: (err: unknown) => void;
  onClose: () => void;
}

type StatusFilter = "all" | "modified" | "added" | "deleted";

function normalizeDisplayRev(raw: string): string {
  const t = raw.trim();
  if (!t) return "";
  if (/^\d+$/.test(t)) return `r${t}`;
  if (/^[rR]\d+$/.test(t)) return `r${t.slice(1)}`;
  return t.toUpperCase();
}

function statusBadgeInfo(entry: DiffSummaryEntry): { letter: string; cls: string } {
  switch (entry.itemStatus) {
    case "added":
      return { letter: "A", cls: statusCssClass("added") };
    case "deleted":
    case "missing":
      return { letter: "D", cls: statusCssClass("deleted") };
    case "replaced":
      return { letter: "R", cls: statusCssClass("replaced") };
    case "modified":
      return { letter: "M", cls: statusCssClass("modified") };
    case "conflicted":
      return { letter: "C", cls: statusCssClass("conflicted") };
    default:
      if (entry.propsStatus === "modified") {
        return { letter: "P", cls: statusCssClass("modified") };
      }
      return { letter: "M", cls: statusCssClass("modified") };
  }
}

export function RevisionCompareModal({
  dict,
  target,
  wcPath,
  scopeLabel,
  initialLeftRev,
  initialRightRev,
  showFullFile,
  onToggleShowFullFile,
  platform,
  externalEditor,
  onError,
  onClose,
}: RevisionCompareModalProps) {
  const targetIsUrl = target.includes("://");
  const canUseWorking = !targetIsUrl;
  const localBase = targetIsUrl ? "" : target;

  const defaultLeft = initialLeftRev?.trim()
    ? normalizeDisplayRev(initialLeftRev)
    : canUseWorking
    ? "BASE"
    : "PREV";
  const defaultRight = initialRightRev?.trim()
    ? normalizeDisplayRev(initialRightRev)
    : "HEAD";

  const [leftInput, setLeftInput] = useState(defaultLeft);
  const [rightInput, setRightInput] = useState(defaultRight);

  const [summaryLoading, setSummaryLoading] = useState(false);
  const [summary, setSummary] = useState<DiffSummaryResult | null>(null);
  const [summaryError, setSummaryError] = useState<string | null>(null);

  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedEntryPath, setSelectedEntryPath] = useState<string | null>(null);

  const [ignoreWs, setIgnoreWs] = useState(false);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileResult, setFileResult] = useState<CompareRevisionResult | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);

  const [logPickerOpen, setLogPickerOpen] = useState(false);
  const [logPickSide, setLogPickSide] = useState<"left" | "right">("left");
  const [logLoading, setLogLoading] = useState(false);
  const [logEntries, setLogEntries] = useState<LogEntry[]>([]);
  const [logLoaded, setLogLoaded] = useState(false);

  const summaryReqIdRef = useRef(0);
  const fileReqIdRef = useRef(0);
  const logReqIdRef = useRef(0);

  const leftPresets = useMemo(
    () => (canUseWorking ? (["BASE", "PREV", "HEAD"] as const) : (["PREV", "HEAD"] as const)),
    [canUseWorking]
  );
  const rightPresets = useMemo(
    () => (canUseWorking ? (["HEAD", "BASE", "WORKING"] as const) : (["HEAD"] as const)),
    [canUseWorking]
  );

  const [scopeHead, scopeTail] = useMemo(
    () => splitForMiddleEllipsis(scopeLabel, "path"),
    [scopeLabel]
  );

  const runSummary = useCallback(
    async (leftRev: string, rightRev: string) => {
      const l = leftRev.trim();
      const r = rightRev.trim() || (canUseWorking ? "WORKING" : "HEAD");
      if (!l) return;
      summaryReqIdRef.current += 1;
      const reqId = summaryReqIdRef.current;
      setLeftInput(normalizeDisplayRev(l));
      setRightInput(normalizeDisplayRev(r));
      setSummaryLoading(true);
      setSummaryError(null);
      setFileResult(null);
      setFileError(null);
      try {
        const res = await api.diffSummary(target, wcPath ?? null, l, r, null);
        if (reqId !== summaryReqIdRef.current) return;
        setSummary(res);
        setLeftInput(res.leftRev);
        setRightInput(res.rightRev);
        const firstFile = res.entries.find((e) => e.kind !== "dir") ?? res.entries[0] ?? null;
        setSelectedEntryPath(firstFile ? firstFile.path : null);
      } catch (err) {
        if (reqId !== summaryReqIdRef.current) return;
        setSummary(null);
        setSelectedEntryPath(null);
        const msg =
          typeof err === "object" && err && "details" in err
            ? JSON.stringify((err as { details?: unknown }).details)
            : String(err);
        setSummaryError(msg);
        onError(err);
      } finally {
        if (reqId === summaryReqIdRef.current) {
          setSummaryLoading(false);
        }
      }
    },
    [canUseWorking, target, wcPath, onError]
  );

  const loadLogEntries = useCallback(async () => {
    logReqIdRef.current += 1;
    const reqId = logReqIdRef.current;
    setLogLoading(true);
    try {
      const logs = await api.log(target, 60, null, null, false, false, null);
      if (reqId !== logReqIdRef.current) return;
      setLogEntries(logs);
      setLogLoaded(true);
    } catch (err) {
      if (reqId !== logReqIdRef.current) return;
      onError(err);
    } finally {
      if (reqId === logReqIdRef.current) {
        setLogLoading(false);
      }
    }
  }, [target, onError]);

  // Initial load on mount / target change
  useEffect(() => {
    void runSummary(defaultLeft, defaultRight);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target, initialLeftRev, initialRightRev]);

  // Lazy load commit logs when user toggles "Pick from Log"
  useEffect(() => {
    if (logPickerOpen && !logLoaded && !logLoading) {
      void loadLogEntries();
    }
  }, [logPickerOpen, logLoaded, logLoading, loadLogEntries]);

  const counts = useMemo(() => {
    const entries = summary?.entries ?? [];
    let mod = 0;
    let add = 0;
    let del = 0;
    for (const e of entries) {
      if (e.itemStatus === "added") add += 1;
      else if (e.itemStatus === "deleted" || e.itemStatus === "missing") del += 1;
      else mod += 1;
    }
    return { total: entries.length, mod, add, del };
  }, [summary]);

  const filteredEntries = useMemo(() => {
    const entries = summary?.entries ?? [];
    const q = searchQuery.trim().toLowerCase();
    return entries.filter((e) => {
      if (statusFilter === "added" && e.itemStatus !== "added") return false;
      if (statusFilter === "deleted" && e.itemStatus !== "deleted" && e.itemStatus !== "missing") {
        return false;
      }
      if (
        statusFilter === "modified" &&
        (e.itemStatus === "added" || e.itemStatus === "deleted" || e.itemStatus === "missing")
      ) {
        return false;
      }
      if (q && !e.path.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [summary, statusFilter, searchQuery]);

  const selectedEntry = useMemo(() => {
    if (!summary || !selectedEntryPath) return null;
    return summary.entries.find((e) => e.path === selectedEntryPath) ?? null;
  }, [summary, selectedEntryPath]);

  // Load full single-file diff whenever the selected file, summary revs, ignoreWs, or showFullFile changes
  useEffect(() => {
    if (!summary || !selectedEntry || selectedEntry.kind === "dir") {
      setFileResult(null);
      setFileError(null);
      setFileLoading(false);
      return;
    }
    fileReqIdRef.current += 1;
    const reqId = fileReqIdRef.current;
    setFileLoading(true);
    setFileError(null);

    const rightArg = summary.rightRev === "WORKING" ? null : summary.rightRev;
    void api
      .compareFileRevision(
        localBase,
        selectedEntry.path,
        summary.leftRev,
        selectedEntry.fullTarget,
        ignoreWs,
        showFullFile,
        null,
        rightArg
      )
      .then((res) => {
        if (reqId !== fileReqIdRef.current) return;
        setFileResult(res);
      })
      .catch((err) => {
        if (reqId !== fileReqIdRef.current) return;
        setFileResult(null);
        const msg =
          typeof err === "object" && err && "details" in err
            ? JSON.stringify((err as { details?: unknown }).details)
            : String(err);
        setFileError(msg);
        onError(err);
      })
      .finally(() => {
        if (reqId === fileReqIdRef.current) {
          setFileLoading(false);
        }
      });
  }, [summary, selectedEntry, localBase, ignoreWs, showFullFile, onError]);

  const swapSides = () => {
    const nextLeft = rightInput.trim();
    const nextRight = leftInput.trim();
    if (!nextLeft || !nextRight) return;
    if (nextLeft.toUpperCase() === "WORKING") return;
    setLeftInput(nextLeft);
    setRightInput(nextRight);
    void runSummary(nextLeft, nextRight);
  };

  const applyLogRev = (revStr: string, side: "left" | "right", autoSwitchSide = false) => {
    const formatted = normalizeDisplayRev(revStr);
    if (side === "left") {
      setLeftInput(formatted);
      if (autoSwitchSide) setLogPickSide("right");
    } else {
      setRightInput(formatted);
      if (autoSwitchSide) setLogPickSide("left");
    }
  };

  const compareContext: DiffCompareContext | null = useMemo(() => {
    if (!fileResult) return null;
    return {
      leftLabel: fileResult.leftLabel,
      rightLabel: fileResult.rightLabel,
      revision: fileResult.revision,
      status: fileResult.status,
      oldBytes: fileResult.oldBytes,
      newBytes: fileResult.newBytes,
      note: fileResult.note,
    };
  }, [fileResult]);

  const openSideConfig: DiffSideOpenConfig | null = useMemo(() => {
    if (!fileResult || !selectedEntry) return null;
    const rightIsWorking = fileResult.rightLabel === "WORKING";
    const leftAvailable =
      fileResult.status !== "missing_in_revision" &&
      fileResult.status !== "missing_in_both" &&
      fileResult.status !== "unversioned";
    const rightAvailable =
      fileResult.status !== "missing_in_wc" &&
      fileResult.status !== "missing_in_right" &&
      fileResult.status !== "missing_in_both";
    return {
      leftLabel: fileResult.leftLabel,
      rightLabel: rightIsWorking ? dict.diff.workingCopyLabel : fileResult.rightLabel,
      leftAvailable,
      rightAvailable,
      leftReadOnly: true,
      rightReadOnly: !rightIsWorking,
      externalEditor,
      onOpenSide: async (side, mode) => {
        try {
          if (side === "left") {
            await openDiffSideInExternalApp(
              {
                wcPath: localBase || null,
                target: selectedEntry.fullTarget,
                relPath: selectedEntry.path,
                revision: fileResult.leftLabel,
              },
              mode,
              { platform, pickerTitle: dict.diff.openWithPickerTitle }
            );
          } else {
            await openDiffSideInExternalApp(
              {
                wcPath: localBase || null,
                target: rightIsWorking ? "" : selectedEntry.fullTarget,
                relPath: selectedEntry.path,
                revision: rightIsWorking ? null : fileResult.rightLabel,
              },
              mode,
              { platform, pickerTitle: dict.diff.openWithPickerTitle }
            );
          }
        } catch (err) {
          onError(err);
        }
      },
    };
  }, [fileResult, selectedEntry, localBase, dict.diff, externalEditor, platform, onError]);

  const leftRevNormDisplay = normalizeDisplayRev(leftInput);
  const rightRevNormDisplay = normalizeDisplayRev(rightInput);
  const canSwap = rightRevNormDisplay !== "WORKING" && Boolean(leftRevNormDisplay && rightRevNormDisplay);

  const handleFileListKeyDown = (e: React.KeyboardEvent) => {
    if (!filteredEntries.length) return;
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const curIdx = filteredEntries.findIndex((it) => it.path === selectedEntryPath);
    const nextIdx =
      e.key === "ArrowDown"
        ? Math.min(filteredEntries.length - 1, curIdx < 0 ? 0 : curIdx + 1)
        : Math.max(0, curIdx <= 0 ? 0 : curIdx - 1);
    setSelectedEntryPath(filteredEntries[nextIdx].path);
  };

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div className="modal-dialog rev-compare-modal-dialog">
        <div className="modal-header">
          <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0, flex: 1 }}>
            <GitCompare size={16} style={{ color: "var(--accent)", flexShrink: 0 }} />
            <h3 style={{ flexShrink: 0 }}>{dict.compare.revCompareTitle}</h3>
            <span className="compare-file-pill mono" title={scopeLabel}>
              <span className="mid-ellipsis">
                <span className="mid-ellipsis-head">{scopeHead}</span>
                {scopeTail && <span className="mid-ellipsis-tail">{scopeTail}</span>}
              </span>
            </span>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
            <button
              type="button"
              className={`btn sm ${logPickerOpen ? "active" : ""}`}
              onClick={() => setLogPickerOpen((v) => !v)}
              title={dict.compare.pickFromLog}
            >
              <History size={13} />
              <span>{dict.compare.pickFromLog}</span>
            </button>
            <button
              type="button"
              className="btn sm ghost"
              onClick={onClose}
              title={dict.common.close}
            >
              <X size={15} />
            </button>
          </div>
        </div>

        {/* Revision pair selection bar */}
        <form
          className="compare-bar"
          onSubmit={(e) => {
            e.preventDefault();
            void runSummary(leftInput, rightInput);
          }}
        >
          <div className="compare-bar-group">
            <span className="compare-bar-label">{dict.compare.leftRevLabel}</span>
            <RevisionPicker
              dict={dict}
              size="sm"
              style={{ width: 148 }}
              target={target}
              presets={leftPresets}
              format="r-prefixed"
              value={leftInput}
              disabled={summaryLoading}
              onFocusInput={() => setLogPickSide("left")}
              onChange={setLeftInput}
              onCommit={(val) => {
                if (!summaryLoading && val.trim()) {
                  void runSummary(val, rightInput);
                }
              }}
              placeholder={dict.compare.revPlaceholder}
              ariaLabel={dict.compare.leftRevLabel}
              onError={onError}
            />
            <div className="compare-bar-presets">
              {leftPresets.map((preset) => (
                <button
                  key={`L-${preset}`}
                  type="button"
                  className={`chip mono ${leftRevNormDisplay === preset ? "active" : ""}`}
                  onClick={() => {
                    setLeftInput(preset);
                    void runSummary(preset, rightInput);
                  }}
                  disabled={summaryLoading}
                >
                  {preset}
                </button>
              ))}
            </div>
          </div>

          <button
            type="button"
            className="btn sm ghost"
            style={{ padding: "0 6px" }}
            onClick={swapSides}
            disabled={!canSwap || summaryLoading}
            title={dict.compare.swapRevs}
          >
            <ArrowLeftRight size={13} />
          </button>

          <div className="compare-bar-group">
            <span className="compare-bar-label">{dict.compare.rightRevLabel}</span>
            <RevisionPicker
              dict={dict}
              size="sm"
              style={{ width: 148 }}
              target={target}
              presets={rightPresets}
              format="r-prefixed"
              value={rightInput}
              disabled={summaryLoading}
              onFocusInput={() => setLogPickSide("right")}
              onChange={setRightInput}
              onCommit={(val) => {
                if (!summaryLoading && leftInput.trim()) {
                  void runSummary(leftInput, val);
                }
              }}
              placeholder={dict.compare.rightRevPlaceholder}
              ariaLabel={dict.compare.rightRevLabel}
              onError={onError}
            />
            <div className="compare-bar-presets">
              {rightPresets.map((preset) => (
                <button
                  key={`R-${preset}`}
                  type="button"
                  className={`chip mono ${rightRevNormDisplay === preset ? "active" : ""}`}
                  onClick={() => {
                    setRightInput(preset);
                    void runSummary(leftInput, preset);
                  }}
                  disabled={summaryLoading}
                >
                  {preset}
                </button>
              ))}
            </div>
          </div>

          <button
            type="submit"
            className="btn sm primary"
            style={{ marginLeft: "auto" }}
            disabled={summaryLoading || !leftInput.trim()}
          >
            {summaryLoading ? <Spinner size={12} /> : <GitCompare size={13} />}
            <span>{dict.compare.runBtn}</span>
          </button>
          {summaryLoading && <IndeterminateBar subtle className="overlay-bar" />}
        </form>

        {/* Optional collapsible Pick-from-Log drawer */}
        {logPickerOpen && (
          <div className="rev-compare-log-drawer">
            <div className="rev-compare-log-drawer-header">
              <div className="compare-history-pick-row">
                <button
                  type="button"
                  className={`chip ${logPickSide === "left" ? "active" : ""}`}
                  onClick={() => setLogPickSide("left")}
                >
                  {dict.compare.pickForLeft}
                </button>
                <button
                  type="button"
                  className={`chip ${logPickSide === "right" ? "active" : ""}`}
                  onClick={() => setLogPickSide("right")}
                >
                  {dict.compare.pickForRight}
                </button>
              </div>
              <span className="rev-compare-log-hint">{dict.compare.historyHint}</span>
              <div className="rev-compare-log-actions">
                <button
                  type="button"
                  className="btn sm ghost"
                  onClick={() => void loadLogEntries()}
                  disabled={logLoading}
                  title={dict.common.refresh}
                >
                  {logLoading ? <Spinner size={12} /> : <RefreshCw size={12} />}
                </button>
                <button
                  type="button"
                  className="btn sm ghost"
                  onClick={() => setLogPickerOpen(false)}
                  title={dict.common.close}
                >
                  <X size={13} />
                </button>
              </div>
            </div>
            <div className="rev-compare-log-list">
              {logLoading && logEntries.length === 0 ? (
                <div className="compare-history-empty">
                  <Spinner size={14} />
                  <span>{dict.compare.historyLoading}</span>
                </div>
              ) : logEntries.length === 0 ? (
                <div className="compare-history-empty">{dict.compare.historyEmpty}</div>
              ) : (
                logEntries.map((entry) => {
                  const revTag = `r${entry.revision}`;
                  const isLeft = leftRevNormDisplay === revTag;
                  const isRight = rightRevNormDisplay === revTag;
                  const firstLine = (entry.message || "").split("\n")[0].trim() || "—";
                  return (
                    <div
                      key={entry.revision}
                      className={`rev-compare-log-item ${isLeft || isRight ? "active" : ""}`}
                      onClick={() => applyLogRev(String(entry.revision), logPickSide, true)}
                      role="button"
                      tabIndex={0}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          applyLogRev(String(entry.revision), logPickSide, true);
                        }
                      }}
                    >
                      <span className="fmt-tag mono">{revTag}</span>
                      {isLeft && <span className="compare-side-dot left">{dict.diff.leftPrefix}</span>}
                      {isRight && (
                        <span className="compare-side-dot right">{dict.diff.rightPrefix}</span>
                      )}
                      <span className="rev-compare-log-msg" title={entry.message}>
                        {firstLine}
                      </span>
                      <span className="rev-compare-log-meta">
                        {entry.author || "—"} · {formatShortDate(entry.date)}
                      </span>
                      <span className="compare-history-quick-btns">
                        <button
                          type="button"
                          className="compare-quick-pill"
                          onClick={(e) => {
                            e.stopPropagation();
                            applyLogRev(String(entry.revision), "left", false);
                          }}
                        >
                          {dict.compare.setLeft}
                        </button>
                        <button
                          type="button"
                          className="compare-quick-pill"
                          onClick={(e) => {
                            e.stopPropagation();
                            applyLogRev(String(entry.revision), "right", false);
                          }}
                        >
                          {dict.compare.setRight}
                        </button>
                      </span>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        )}

        {/* Main master-detail split body */}
        <div className="rev-compare-body">
          {/* Left pane: changed files summary */}
          <aside className="rev-compare-files-pane">
            <div className="rev-compare-files-header">
              <div className="rev-compare-files-title-row">
                <strong>{fmt(dict.compare.changedFilesTitle, { count: counts.total })}</strong>
                {summary && (
                  <span className="rev-compare-rev-pill mono">
                    {summary.leftRev} → {summary.rightRev}
                  </span>
                )}
              </div>
              {summary && counts.total > 0 && (
                <div className="rev-compare-stats-line">
                  {fmt(dict.compare.summaryStats, {
                    total: counts.total,
                    mod: counts.mod,
                    add: counts.add,
                    del: counts.del,
                  })}
                </div>
              )}
              <div className="rev-compare-filter-chips">
                <button
                  type="button"
                  className={`chip ${statusFilter === "all" ? "active" : ""}`}
                  onClick={() => setStatusFilter("all")}
                >
                  {dict.common.all} ({counts.total})
                </button>
                <button
                  type="button"
                  className={`chip ${statusFilter === "modified" ? "active" : ""}`}
                  onClick={() => setStatusFilter("modified")}
                >
                  M ({counts.mod})
                </button>
                <button
                  type="button"
                  className={`chip ${statusFilter === "added" ? "active" : ""}`}
                  onClick={() => setStatusFilter("added")}
                >
                  A ({counts.add})
                </button>
                <button
                  type="button"
                  className={`chip ${statusFilter === "deleted" ? "active" : ""}`}
                  onClick={() => setStatusFilter("deleted")}
                >
                  D ({counts.del})
                </button>
              </div>
              <div className="rev-compare-search">
                <Search size={13} className="rev-compare-search-icon" />
                <input
                  type="text"
                  className="input sm rev-compare-search-input"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder={dict.compare.filterFilesPlaceholder}
                />
                {searchQuery && (
                  <button
                    type="button"
                    className="rev-compare-search-clear"
                    onClick={() => setSearchQuery("")}
                    aria-label={dict.common.close}
                  >
                    <X size={12} />
                  </button>
                )}
              </div>
            </div>

            <div
              className="rev-compare-file-list"
              tabIndex={0}
              onKeyDown={handleFileListKeyDown}
            >
              {summaryLoading ? (
                <div style={{ padding: "12px" }}>
                  <ViewSkeleton variant="table" rows={7} label={dict.compare.loadingSummary} />
                </div>
              ) : filteredEntries.length === 0 ? (
                <div className="rev-compare-list-empty">
                  {summary && summary.entries.length === 0
                    ? dict.compare.noChangedFilesTitle
                    : dict.common.none}
                </div>
              ) : (
                filteredEntries.map((entry) => {
                  const badge = statusBadgeInfo(entry);
                  const isActive = entry.path === selectedEntryPath;
                  const [head, tail] = splitForMiddleEllipsis(entry.path, "path");
                  return (
                    <button
                      key={entry.path}
                      type="button"
                      className={`rev-compare-file-item ${isActive ? "active" : ""}`}
                      onClick={() => setSelectedEntryPath(entry.path)}
                      title={entry.path}
                    >
                      <span className={`st-badge ${badge.cls}`}>{badge.letter}</span>
                      {entry.kind === "dir" ? (
                        <Folder size={13} className="rev-compare-entry-icon dir" />
                      ) : (
                        <FileCode2 size={13} className="rev-compare-entry-icon" />
                      )}
                      <span className="rev-compare-entry-path mono">
                        <span className="mid-ellipsis">
                          <span className="mid-ellipsis-head">{head}</span>
                          {tail && <span className="mid-ellipsis-tail">{tail}</span>}
                        </span>
                      </span>
                      {entry.propsStatus === "modified" && (
                        <span className="rev-compare-prop-tag" title="Property modified">
                          P
                        </span>
                      )}
                    </button>
                  );
                })
              )}
            </div>
          </aside>

          {/* Right pane: complete single-file DiffViewer */}
          <div className="rev-compare-diff-pane">
            {summaryLoading ? (
              <div className="compare-empty-prompt">
                <ViewSkeleton variant="diff" rows={10} label={dict.compare.loadingSummary} />
              </div>
            ) : summaryError ? (
              <div className="compare-empty-prompt error">
                <p>{summaryError}</p>
              </div>
            ) : !summary ? (
              <div className="compare-empty-prompt">
                <GitCompare size={28} strokeWidth={1.5} />
                <p>{dict.compare.enterTwoRevsPrompt}</p>
              </div>
            ) : summary.entries.length === 0 ? (
              <div className="compare-status-card ok" style={{ margin: "auto" }}>
                <div className="compare-status-icon">
                  <CheckCircle2 size={24} />
                </div>
                <strong>{dict.compare.noChangedFilesTitle}</strong>
                <p>
                  {fmt(dict.compare.noChangedFilesDesc, {
                    left: summary.leftRev,
                    right: summary.rightRev,
                  })}
                </p>
              </div>
            ) : !selectedEntry ? (
              <div className="compare-empty-prompt">
                <GitCompare size={26} strokeWidth={1.5} />
                <p>{dict.compare.selectFileToDiff}</p>
              </div>
            ) : selectedEntry.kind === "dir" ? (
              <div className="compare-status-card info" style={{ margin: "auto" }}>
                <div className="compare-status-icon">
                  <Folder size={24} />
                </div>
                <strong className="mono">{selectedEntry.path}</strong>
                <p>{dict.compare.dirEntryHint}</p>
                {selectedEntry.propsStatus === "modified" && (
                  <div className="diff-banner" style={{ marginTop: 8 }}>
                    <Info size={13} />
                    <span>{dict.diff.propertyOnly}</span>
                  </div>
                )}
              </div>
            ) : fileError && !fileLoading ? (
              <div className="compare-empty-prompt error">
                <p>{fileError}</p>
              </div>
            ) : (
              <DiffViewer
                dict={dict}
                diff={fileResult?.diff ?? null}
                imageDiff={fileResult?.imageDiff ?? null}
                loading={fileLoading}
                ignoreWhitespace={ignoreWs}
                onToggleIgnoreWhitespace={() => setIgnoreWs((v) => !v)}
                showFullFile={showFullFile}
                onToggleShowFullFile={onToggleShowFullFile}
                compareContext={compareContext}
                openSideConfig={openSideConfig}
              />
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
