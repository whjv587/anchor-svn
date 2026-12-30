import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDownToLine,
  Download,
  GitBranch,
  GitCompare,
  GitMerge,
  History,
  RefreshCw,
  RotateCcw,
  Search,
} from "lucide-react";
import type { I18nDict } from "../i18n/zh";
import type { DiffFile, DiffResult, LogEntry, LogPath } from "../types/svn";
import { formatShortDate, joinPath, splitForMiddleEllipsis, statusCssClass } from "../lib/format";
import { api, parseStructuredError } from "../lib/tauri";
import { openDiffSideInExternalApp } from "../lib/openDiffFile";
import { wcCache } from "../lib/wcCache";
import { DiffViewer, type DiffSideOpenConfig } from "./DiffViewer";
import { IndeterminateBar, Spinner, ViewSkeleton } from "./LoadingUI";

interface LogViewProps {
  dict: I18nDict;
  target: string; // wcPath or URL
  wcPath?: string | null;
  repoRoot?: string | null;
  highlightRev?: number | null;
  canCompareWithWc?: boolean;
  showFullFile?: boolean;
  onToggleShowFullFile?: () => void;
  platform?: string;
  externalEditor?: string | null;
  onComparePathWithWc?: (logPath: LogPath, rev: number) => void;
  onOpenRevisionCompare?: (leftRev: string, rightRev: string) => void;
  onPathContextMenu?: (
    e: React.MouseEvent,
    logPath: LogPath,
    rev: number,
    onViewCommitDiff: () => void
  ) => void;
  onUpdateToRev?: (rev: number) => void;
  onReverseMerge?: (rev: number) => void;
  onRevertToRev?: (rev: number) => void;
  onMergeRev?: (rev: number) => void;
  onBranchFromRev?: (rev: number) => void;
  onExportRev?: (rev: number) => void;
  onError: (err: unknown) => void;
}

interface LogDiffMeta {
  leftRev: number;
  rightRev: number;
  targetBase: string;
  isSinglePath: boolean;
  singlePathAction?: string;
  commitPaths?: LogPath[];
}

function actionClass(action: string): string {
  switch (action.toUpperCase()) {
    case "A": return statusCssClass("added");
    case "D": return statusCssClass("deleted");
    case "R": return statusCssClass("replaced");
    case "M":
    default: return statusCssClass("modified");
  }
}

export function LogView({
  dict,
  target,
  wcPath,
  repoRoot,
  highlightRev,
  canCompareWithWc,
  showFullFile = false,
  onToggleShowFullFile,
  platform = "macos",
  externalEditor,
  onComparePathWithWc,
  onOpenRevisionCompare,
  onPathContextMenu,
  onUpdateToRev,
  onReverseMerge,
  onRevertToRev,
  onMergeRev,
  onBranchFromRev,
  onExportRev,
  onError,
}: LogViewProps) {
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [limit, setLimit] = useState(100);
  const [stopOnCopy, setStopOnCopy] = useState(false);
  const [mergeHistory, setMergeHistory] = useState(false);
  const [search, setSearch] = useState("");
  const [selectedRevs, setSelectedRevs] = useState<number[]>([]);
  const [focusedEntry, setFocusedEntry] = useState<LogEntry | null>(null);
  const [diff, setDiff] = useState<DiffResult | null>(null);
  const [diffMeta, setDiffMeta] = useState<LogDiffMeta | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [comparingTwo, setComparingTwo] = useState(false);
  const [ignoreWs, setIgnoreWs] = useState(false);
  const [focusedDiffTarget, setFocusedDiffTarget] = useState<string | null>(null);
  const resolvedRootRef = useRef<{ target: string; root: string } | null>(null);
  const logReqIdRef = useRef(0);
  const logTaskIdRef = useRef<string | null>(null);
  const diffReqIdRef = useRef(0);

  const cancelInFlightLog = () => {
    if (logTaskIdRef.current) {
      const tid = logTaskIdRef.current;
      logTaskIdRef.current = null;
      void api.cancelTask(tid).catch(() => {});
    }
  };

  const applyLogItems = (items: LogEntry[]) => {
    setLogs(items);
    if (highlightRev) {
      const hit = items.find((i) => i.revision === highlightRev);
      if (hit) {
        setFocusedEntry(hit);
        setSelectedRevs([hit.revision]);
        return;
      }
    }
    if (items.length > 0) {
      setFocusedEntry((prev) => {
        const kept = prev ? items.find((i) => i.revision === prev.revision) : null;
        const next = kept ?? items[0];
        setSelectedRevs([next.revision]);
        return next;
      });
    } else {
      setFocusedEntry(null);
      setSelectedRevs([]);
    }
  };

  const loadLogs = async (lim = limit, searchText = search, isLoadMore = false) => {
    if (!target) return;
    cancelInFlightLog();
    logReqIdRef.current += 1;
    const reqId = logReqIdRef.current;
    const taskId = crypto.randomUUID();
    logTaskIdRef.current = taskId;
    const cacheKey = wcCache.buildLogKey(target, stopOnCopy, mergeHistory, searchText);
    setLoading(true);
    setLoadingMore(isLoadMore);
    try {
      const items = await api.log(
        target,
        lim,
        null,
        null,
        stopOnCopy,
        mergeHistory,
        searchText.trim() || null,
        null,
        taskId
      );
      if (reqId !== logReqIdRef.current) return;
      wcCache.setLogCache(cacheKey, items, lim, wcPath ?? null);
      applyLogItems(items);
    } catch (err) {
      if (reqId === logReqIdRef.current) {
        if (parseStructuredError(err)?.kind !== "Cancelled") {
          onError(err);
        }
      }
    } finally {
      if (logTaskIdRef.current === taskId) {
        logTaskIdRef.current = null;
      }
      if (reqId === logReqIdRef.current) {
        setLoading(false);
        setLoadingMore(false);
      }
    }
  };

  useEffect(() => {
    setDiff(null);
    setFocusedDiffTarget(null);
    resolvedRootRef.current = null;
    return () => {
      cancelInFlightLog();
    };
  }, [target]);

  useEffect(() => {
    if (!target) return;
    const cacheKey = wcCache.buildLogKey(target, stopOnCopy, mergeHistory, search);
    const cached = wcCache.getLogCache(cacheKey);
    if (cached && cached.entries.length > 0) {
      applyLogItems(cached.entries);
      // SWR: show cached commits immediately, then silently refresh from HEAD so
      // commits made externally or by other agents always show up without manual retry.
      void loadLogs(Math.max(limit, cached.limit), search, false);
    } else {
      setLogs([]);
      setFocusedEntry(null);
      setSelectedRevs([]);
      void loadLogs(limit, search, false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target, stopOnCopy, mergeHistory, highlightRev]);

  const loadRevDiff = async (
    rev: number,
    path?: string | null,
    ws = ignoreWs,
    full = showFullFile,
    entryHint?: LogEntry | null
  ) => {
    diffReqIdRef.current += 1;
    const reqId = diffReqIdRef.current;
    setDiffLoading(true);
    setComparingTwo(false);
    try {
      let effectiveRoot = repoRoot || null;
      if (path && !effectiveRoot) {
        if (resolvedRootRef.current?.target === target) {
          effectiveRoot = resolvedRootRef.current.root;
        } else {
          const info = await api.wcInfo(target);
          if (reqId !== diffReqIdRef.current) return;
          effectiveRoot = info.repoRoot || null;
          if (effectiveRoot) {
            resolvedRootRef.current = { target, root: effectiveRoot };
          }
        }
      }
      const diffTarget = path && effectiveRoot ? `${effectiveRoot.replace(/\/+$/, "")}${path}` : target;
      setFocusedDiffTarget(path || null);
      const res = await api.diffRevisions(diffTarget, null, null, rev, ws, full);
      if (reqId !== diffReqIdRef.current) return;
      const entryForPaths = entryHint ?? (focusedEntry?.revision === rev ? focusedEntry : null);
      const matchedPath = path
        ? entryForPaths?.paths.find((lp) => lp.path === path)
        : undefined;
      setDiffMeta({
        leftRev: rev - 1,
        rightRev: rev,
        targetBase: diffTarget,
        isSinglePath: Boolean(path),
        singlePathAction: matchedPath?.action,
        commitPaths: entryForPaths?.paths,
      });
      setDiff(res);
    } catch (err) {
      if (reqId === diffReqIdRef.current) {
        setDiff(null);
        setDiffMeta(null);
        onError(err);
      }
    } finally {
      if (reqId === diffReqIdRef.current) {
        setDiffLoading(false);
      }
    }
  };

  const compareSelectedTwo = async (ws = ignoreWs, full = showFullFile) => {
    if (selectedRevs.length !== 2 || diffLoading) return;
    diffReqIdRef.current += 1;
    const reqId = diffReqIdRef.current;
    const [a, b] = [...selectedRevs].sort((x, y) => x - y);
    setDiffLoading(true);
    setComparingTwo(true);
    try {
      const res = await api.diffRevisions(target, String(a), String(b), null, ws, full);
      if (reqId !== diffReqIdRef.current) return;
      setDiffMeta({
        leftRev: a,
        rightRev: b,
        targetBase: target,
        isSinglePath: false,
      });
      setDiff(res);
      setFocusedDiffTarget(`r${a}:r${b}`);
    } catch (err) {
      if (reqId === diffReqIdRef.current) {
        onError(err);
      }
    } finally {
      if (reqId === diffReqIdRef.current) {
        setDiffLoading(false);
        setComparingTwo(false);
      }
    }
  };

  const handleRowClick = (e: React.MouseEvent, entry: LogEntry) => {
    if (e.metaKey || e.ctrlKey) {
      setSelectedRevs((prev) => {
        if (prev.includes(entry.revision)) return prev.filter((r) => r !== entry.revision);
        if (prev.length >= 2) return [prev[1], entry.revision];
        return [...prev, entry.revision];
      });
    } else {
      setSelectedRevs([entry.revision]);
    }
    setFocusedEntry(entry);
    void loadRevDiff(entry.revision, null, ignoreWs, showFullFile, entry);
  };

  const openSideConfig: DiffSideOpenConfig | null = useMemo(() => {
    if (!diffMeta) return null;
    const findActionForFile = (file: DiffFile): string | undefined => {
      if (diffMeta.isSinglePath) return diffMeta.singlePathAction;
      if (!diffMeta.commitPaths) return undefined;
      const norm = file.path.replace(/\\/g, "/").replace(/^\/+/, "");
      const hit = diffMeta.commitPaths.find((lp) => {
        const lpNorm = lp.path.replace(/^\/+/, "");
        return lpNorm === norm || lpNorm.endsWith(`/${norm}`);
      });
      return hit?.action;
    };

    const resolveTargetForFile = (file: DiffFile): { target: string; relPath: string } => {
      if (diffMeta.isSinglePath) {
        return { target: diffMeta.targetBase, relPath: file.path || diffMeta.targetBase };
      }
      const cleanRel = file.path.replace(/\\/g, "/").replace(/^\/+/, "");
      if (diffMeta.targetBase.includes("://")) {
        const base = diffMeta.targetBase.replace(/\/+$/, "");
        if (cleanRel && !base.endsWith(`/${cleanRel}`)) {
          return { target: `${base}/${cleanRel}`, relPath: cleanRel };
        }
        return { target: base, relPath: cleanRel || base };
      }
      return {
        target: cleanRel ? joinPath(diffMeta.targetBase, cleanRel) : diffMeta.targetBase,
        relPath: cleanRel || diffMeta.targetBase,
      };
    };

    return {
      leftLabel: diffMeta.leftRev >= 1 ? `r${diffMeta.leftRev}` : "r0",
      rightLabel: `r${diffMeta.rightRev}`,
      leftReadOnly: true,
      rightReadOnly: true,
      externalEditor,
      canOpenFileSide: (side, file) => {
        const action = findActionForFile(file)?.toUpperCase();
        if (side === "left") {
          if (diffMeta.leftRev < 1) return false;
          if (action === "A") return false;
          return true;
        }
        if (action === "D") return false;
        return true;
      },
      onOpenSide: async (side, mode, file) => {
        if (!file) return;
        const rev = side === "left" ? diffMeta.leftRev : diffMeta.rightRev;
        if (rev < 1) return;
        const resolved = resolveTargetForFile(file);
        try {
          await openDiffSideInExternalApp(
            {
              wcPath: wcPath ?? null,
              target: resolved.target,
              relPath: resolved.relPath,
              revision: String(rev),
            },
            mode,
            { platform, pickerTitle: dict.diff.openWithPickerTitle }
          );
        } catch (err) {
          onError(err);
        }
      },
    };
  }, [diffMeta, wcPath, platform, externalEditor, dict.diff.openWithPickerTitle, onError]);

  const reloadActiveDiff = (nextWs: boolean, nextFull: boolean) => {
    if (diffMeta && focusedDiffTarget?.startsWith("r") && focusedDiffTarget.includes(":r")) {
      void compareSelectedTwo(nextWs, nextFull);
    } else if (focusedEntry) {
      void loadRevDiff(focusedEntry.revision, focusedDiffTarget, nextWs, nextFull, focusedEntry);
    }
  };

  return (
    <div className="view-body">
      <div className="subbar">
        <div className="subbar-group">
          <div className="search-box">
            <Search size={13} />
            <input
              className="input sm"
              style={{ width: 210 }}
              placeholder={dict.common.search}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !loading) void loadLogs(limit, search, false);
              }}
            />
          </div>
          <button className="btn sm" onClick={() => void loadLogs(limit, search, false)} disabled={loading}>
            <RefreshCw size={12} className={loading && !loadingMore ? "spin" : ""} />
            <span>{dict.common.refresh}</span>
          </button>
          <label className="checkbox-row" style={{ fontSize: 11.8, color: "var(--text-secondary)" }}>
            <input type="checkbox" checked={stopOnCopy} disabled={loading} onChange={(e) => setStopOnCopy(e.target.checked)} />
            {dict.log.stopOnCopy}
          </label>
          <label className="checkbox-row" style={{ fontSize: 11.8, color: "var(--text-secondary)" }}>
            <input type="checkbox" checked={mergeHistory} disabled={loading} onChange={(e) => setMergeHistory(e.target.checked)} />
            {dict.log.mergeHistory}
          </label>
        </div>

        <div className="subbar-group">
          {selectedRevs.length === 2 ? (
            <button
              className="btn sm primary"
              disabled={diffLoading}
              onClick={() => {
                if (onOpenRevisionCompare) {
                  const minR = Math.min(...selectedRevs);
                  const maxR = Math.max(...selectedRevs);
                  onOpenRevisionCompare(`r${minR}`, `r${maxR}`);
                } else {
                  void compareSelectedTwo();
                }
              }}
            >
              {comparingTwo ? <Spinner size={12} /> : <GitCompare size={13} />}
              {comparingTwo
                ? dict.loading.computingDiff
                : `${dict.log.compareTwo} (r${Math.min(...selectedRevs)} : r${Math.max(...selectedRevs)})`}
            </button>
          ) : (
            <>
              <span style={{ fontSize: 11.2, color: "var(--text-tertiary)" }}>{dict.log.hintCompare}</span>
              {onOpenRevisionCompare && (
                <button
                  className="btn sm"
                  onClick={() => {
                    if (focusedEntry && focusedEntry.revision > 1) {
                      onOpenRevisionCompare(
                        `r${focusedEntry.revision - 1}`,
                        `r${focusedEntry.revision}`
                      );
                    } else {
                      onOpenRevisionCompare("PREV", "HEAD");
                    }
                  }}
                >
                  <GitCompare size={13} />
                  <span>{dict.log.compareRevsBtn}</span>
                </button>
              )}
            </>
          )}
          <button
            className="btn sm"
            onClick={() => {
              const next = limit + 100;
              setLimit(next);
              void loadLogs(next, search, true);
            }}
            disabled={loading}
          >
            {loadingMore && <Spinner size={12} />}
            <span>{loadingMore ? dict.loading.loadingMoreLog : dict.log.loadMore}</span>
          </button>
        </div>
        {loading && logs.length > 0 && <IndeterminateBar subtle className="overlay-bar" />}
      </div>

      <div className="split-v">
        {/* Top: Log table */}
        <div className="list-scroll" style={{ flex: "0 0 46%", borderBottom: "1px solid var(--border-subtle)" }}>
          {loading && logs.length === 0 ? (
            <ViewSkeleton variant="table" label={dict.loading.loadingLog} rows={8} />
          ) : logs.length === 0 ? (
            <div className="empty-state">
              <div className="empty-state-icon">
                <History size={22} />
              </div>
              <strong>{dict.log.noLogs}</strong>
            </div>
          ) : (
            <table className="data-table">
              <colgroup>
                <col style={{ width: 78 }} />
                <col />
                <col style={{ width: 116 }} />
                <col style={{ width: 138 }} />
              </colgroup>
              <thead>
                <tr>
                  <th className="col-meta">{dict.log.colRev}</th>
                  <th>{dict.log.colMessage}</th>
                  <th className="col-meta">{dict.log.colAuthor}</th>
                  <th className="col-meta">{dict.log.colDate}</th>
                </tr>
              </thead>
              <tbody>
                {logs.map((entry) => {
                  const selected = selectedRevs.includes(entry.revision);
                  const firstLine = entry.message.split("\n")[0] || "(no message)";
                  return (
                    <tr
                      key={entry.revision}
                      className={`row-item ${selected ? "selected" : ""}`}
                      onClick={(e) => handleRowClick(e, entry)}
                    >
                      <td className="col-meta mono" style={{ fontWeight: 650, color: "var(--accent-text)" }}>
                        r{entry.revision}
                      </td>
                      <td>
                        <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }} title={firstLine}>
                          <span style={{ flex: "0 1 auto", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                            {firstLine}
                          </span>
                          {entry.paths.length > 0 && (
                            <span className="fmt-tag legacy">{entry.paths.length}</span>
                          )}
                          {entry.mergedRevisions.length > 0 && (
                            <span className="fmt-tag">+{entry.mergedRevisions.length}m</span>
                          )}
                        </div>
                      </td>
                      <td className="col-meta" style={{ color: "var(--text-secondary)" }} title={entry.author || ""}>
                        {entry.author || "—"}
                      </td>
                      <td className="col-meta mono" style={{ fontSize: 11.3, color: "var(--text-tertiary)" }}>
                        {formatShortDate(entry.date)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>

        {/* Bottom: Details + Changed paths + Diff */}
        <div className="split-h" style={{ flex: 1 }}>
          <div style={{ width: "36%", minWidth: 260, borderRight: "1px solid var(--border-subtle)", display: "flex", flexDirection: "column", overflow: "hidden" }}>
            {!focusedEntry ? (
              <div className="empty-state">{dict.log.selectLog}</div>
            ) : (
              <div className="list-scroll" style={{ padding: 12, display: "flex", flexDirection: "column", gap: 10 }}>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 6 }}>
                  <span className="mono" style={{ fontWeight: 700, fontSize: 14, color: "var(--accent-text)" }}>
                    r{focusedEntry.revision}
                  </span>
                  <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                    {onOpenRevisionCompare && focusedEntry.revision > 0 && (
                      <button
                        className="btn sm"
                        onClick={() =>
                          onOpenRevisionCompare(
                            `r${Math.max(0, focusedEntry.revision - 1)}`,
                            `r${focusedEntry.revision}`
                          )
                        }
                        title={dict.log.compareFullCommit}
                      >
                        <GitCompare size={12} />
                        <span>{dict.log.compareFullCommit}</span>
                      </button>
                    )}
                    {onUpdateToRev && (
                      <button className="btn sm" onClick={() => onUpdateToRev(focusedEntry.revision)} title={dict.log.updateToRev}>
                        <ArrowDownToLine size={12} />
                      </button>
                    )}
                    {onMergeRev && (
                      <button className="btn sm" onClick={() => onMergeRev(focusedEntry.revision)} title={dict.log.mergeToWc}>
                        <GitMerge size={12} />
                      </button>
                    )}
                    {onReverseMerge && (
                      <button className="btn sm" onClick={() => onReverseMerge(focusedEntry.revision)} title={dict.log.reverseMerge}>
                        <RotateCcw size={12} />
                      </button>
                    )}
                    {onRevertToRev && (
                      <button className="btn sm" onClick={() => onRevertToRev(focusedEntry.revision)} title={dict.log.revertToRev}>
                        <History size={12} />
                      </button>
                    )}
                    {onBranchFromRev && (
                      <button className="btn sm" onClick={() => onBranchFromRev(focusedEntry.revision)} title={dict.log.branchFromRev}>
                        <GitBranch size={12} />
                      </button>
                    )}
                    {onExportRev && (
                      <button className="btn sm" onClick={() => onExportRev(focusedEntry.revision)} title={dict.log.exportRev}>
                        <Download size={12} />
                      </button>
                    )}
                  </div>
                </div>

                <div style={{ fontSize: 11.8, color: "var(--text-tertiary)" }}>
                  {focusedEntry.author} · {formatShortDate(focusedEntry.date)}
                </div>

                <div
                  style={{
                    background: "var(--bg-surface-alt)",
                    border: "1px solid var(--border-subtle)",
                    borderRadius: "var(--radius-sm)",
                    padding: "8px 10px",
                    whiteSpace: "pre-wrap",
                    wordBreak: "break-word",
                    fontSize: 12.5,
                  }}
                >
                  {focusedEntry.message || "(no commit message)"}
                </div>

                <div>
                  <div style={{ fontSize: 11.2, fontWeight: 650, color: "var(--text-tertiary)", marginBottom: 6, textTransform: "uppercase" }}>
                    {dict.log.changedPaths} ({focusedEntry.paths.length})
                  </div>
                  <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                    {focusedEntry.paths.map((p: LogPath, idx: number) => {
                      const [pHead, pTail] = splitForMiddleEllipsis(p.path, "path");
                      const isFile = p.kind !== "dir";
                      return (
                        <div
                          key={`${p.path}-${idx}`}
                          role="button"
                          tabIndex={0}
                          className={`tree-row log-path-row ${focusedDiffTarget === p.path ? "selected" : ""}`}
                          style={{ borderRadius: 5, borderBottom: "none", textAlign: "left", width: "100%" }}
                          title={p.path}
                          onClick={() => void loadRevDiff(focusedEntry.revision, p.path, ignoreWs)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              void loadRevDiff(focusedEntry.revision, p.path, ignoreWs);
                            }
                          }}
                          onContextMenu={(e) => {
                            if (onPathContextMenu) {
                              onPathContextMenu(e, p, focusedEntry.revision, () => {
                                void loadRevDiff(focusedEntry.revision, p.path, ignoreWs);
                              });
                            }
                          }}
                        >
                          <span className={`st-badge ${actionClass(p.action)}`} style={{ flexShrink: 0 }}>{p.action}</span>
                          <span className="mono" style={{ flex: 1, minWidth: 0, fontSize: 11.4, overflow: "hidden" }}>
                            <span className="mid-ellipsis">
                              <span className="mid-ellipsis-head">{pHead}</span>
                              {pTail && <span className="mid-ellipsis-tail">{pTail}</span>}
                            </span>
                          </span>
                          {p.copyfromPath && (
                            <span style={{ fontSize: 10.5, color: "var(--text-tertiary)", flexShrink: 0 }}>
                              ({dict.log.copyFrom} {p.copyfromPath}@{p.copyfromRev})
                            </span>
                          )}
                          {canCompareWithWc && isFile && onComparePathWithWc && (
                            <button
                              type="button"
                              className="log-path-action"
                              title={`${dict.log.compareWithWc} (r${focusedEntry.revision})`}
                              onClick={(e) => {
                                e.stopPropagation();
                                onComparePathWithWc(p, focusedEntry.revision);
                              }}
                            >
                              <GitCompare size={12} />
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>

                {focusedEntry.mergedRevisions.length > 0 && (
                  <div>
                    <div style={{ fontSize: 11.2, fontWeight: 650, color: "var(--text-tertiary)", marginBottom: 6 }}>
                      {dict.log.mergedRevs} ({focusedEntry.mergedRevisions.length})
                    </div>
                    {focusedEntry.mergedRevisions.map((m) => (
                      <div key={m.revision} style={{ fontSize: 11.5, padding: "4px 6px", color: "var(--text-secondary)" }}>
                        <strong className="mono">r{m.revision}</strong> {m.author}: {m.message.split("\n")[0]}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>

          <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column" }}>
            <DiffViewer
              dict={dict}
              diff={diff}
              loading={diffLoading}
              ignoreWhitespace={ignoreWs}
              showFullFile={showFullFile}
              openSideConfig={openSideConfig}
              onToggleIgnoreWhitespace={() => {
                const next = !ignoreWs;
                setIgnoreWs(next);
                reloadActiveDiff(next, showFullFile);
              }}
              onToggleShowFullFile={
                onToggleShowFullFile
                  ? () => {
                      const next = !showFullFile;
                      onToggleShowFullFile();
                      reloadActiveDiff(ignoreWs, next);
                    }
                  : undefined
              }
            />
          </div>
        </div>
      </div>
    </div>
  );
}
