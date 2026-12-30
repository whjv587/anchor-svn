import { Fragment, useMemo, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  File,
  Folder,
  FolderTree,
  List,
  Lock,
  Search,
  Send,
} from "lucide-react";
import type { I18nDict } from "../i18n/zh";
import { fmt } from "../i18n";
import type { DiffResult, ImageDiffData, StatusEntry } from "../types/svn";
import { isCommitableStatus, parentDir, shownStatus, splitForMiddleEllipsis, statusCodeChar, statusCssClass } from "../lib/format";
import { DiffViewer, type DiffSideOpenConfig } from "./DiffViewer";
import { IndeterminateBar, Spinner, ViewSkeleton } from "./LoadingUI";

export type StatusFilter =
  | "all"
  | "modified"
  | "added"
  | "deleted"
  | "conflicted"
  | "unversioned"
  | "locked"
  | "incoming";

interface StatusViewProps {
  dict: I18nDict;
  entries: StatusEntry[];
  loading: boolean;
  hasCachedData?: boolean;
  includeAll: boolean;
  onToggleIncludeAll: () => void;
  selectedPaths: Set<string>;
  onSelectPaths: React.Dispatch<React.SetStateAction<Set<string>>>;
  focusedPath: string | null;
  onFocusPath: (entry: StatusEntry) => void;
  diff: DiffResult | null;
  imageDiff: ImageDiffData | null;
  diffLoading: boolean;
  ignoreWhitespace: boolean;
  onToggleIgnoreWhitespace: () => void;
  showFullFile: boolean;
  onToggleShowFullFile: () => void;
  diffOpenSideConfig?: DiffSideOpenConfig | null;
  pristineOnDemand: boolean;
  onRowContextMenu: (e: React.MouseEvent, entry: StatusEntry) => void;
  onQuickCommit: (message: string, paths: string[]) => Promise<void>;
  onDoubleClickFile: (entry: StatusEntry) => void;
  onCompareWithRevision?: (entry: StatusEntry) => void;
  onResolveConflict?: (entry: StatusEntry) => void;
}

interface TreeNodeSummary {
  totalChanged: number;
  highestStatus: string | null;
  distinctStatuses: string[];
  countsByStatus: Record<string, number>;
}

interface TreeNode {
  name: string;
  path: string;
  isDir: boolean;
  entry?: StatusEntry;
  children: TreeNode[];
  summary: TreeNodeSummary;
}

const STATUS_PRIORITY: readonly string[] = [
  "conflicted",
  "obstructed",
  "deleted",
  "missing",
  "incomplete",
  "replaced",
  "modified",
  "added",
  "unversioned",
  "incoming",
];

function emptySummary(): TreeNodeSummary {
  return {
    totalChanged: 0,
    highestStatus: null,
    distinctStatuses: [],
    countsByStatus: {},
  };
}

function getEffectiveStatusForAggregation(e: StatusEntry): string | null {
  if (e.treeConflicted || e.itemStatus === "conflicted" || e.propsStatus === "conflicted") {
    return "conflicted";
  }
  if (e.itemStatus && e.itemStatus !== "normal" && e.itemStatus !== "none" && e.itemStatus !== "ignored") {
    return e.itemStatus;
  }
  if (e.propsStatus && e.propsStatus !== "none" && e.propsStatus !== "normal") {
    return "modified";
  }
  if (e.repoItemStatus && e.repoItemStatus !== "none") {
    return "incoming";
  }
  return null;
}

function sortStatusesByPriority(statuses: string[]): string[] {
  return statuses.sort((a, b) => {
    const ia = STATUS_PRIORITY.indexOf(a);
    const ib = STATUS_PRIORITY.indexOf(b);
    return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
  });
}

function buildTree(entries: StatusEntry[]): TreeNode[] {
  const root: TreeNode = { name: "", path: "", isDir: true, children: [], summary: emptySummary() };
  const map = new Map<string, TreeNode>();
  map.set("", root);

  const ensureDir = (dirPath: string): TreeNode => {
    const existing = map.get(dirPath);
    if (existing) return existing;
    const p = parentDir(dirPath);
    const parent = ensureDir(p);
    const name = dirPath.split("/").pop() || dirPath;
    const node: TreeNode = { name, path: dirPath, isDir: true, children: [], summary: emptySummary() };
    parent.children.push(node);
    map.set(dirPath, node);
    return node;
  };

  for (const e of entries) {
    const rel = e.relPath.replace(/\\/g, "/").replace(/^\/+/, "");
    if (!rel || rel === ".") continue;
    if (e.isDir) {
      const node = ensureDir(rel);
      node.entry = e;
    } else {
      const p = parentDir(rel);
      const parent = ensureDir(p);
      parent.children.push({
        name: e.name,
        path: rel,
        isDir: false,
        entry: e,
        children: [],
        summary: emptySummary(),
      });
    }
  }

  const finalizeRec = (node: TreeNode): Record<string, number> => {
    node.children.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

    const descendantCounts: Record<string, number> = {};
    for (const child of node.children) {
      const childSubtreeCounts = finalizeRec(child);
      for (const [st, cnt] of Object.entries(childSubtreeCounts)) {
        descendantCounts[st] = (descendantCounts[st] ?? 0) + cnt;
      }
      if (child.entry) {
        const own = getEffectiveStatusForAggregation(child.entry);
        if (own) {
          descendantCounts[own] = (descendantCounts[own] ?? 0) + 1;
        }
      }
    }

    const distinct = sortStatusesByPriority(Object.keys(descendantCounts));
    const total = Object.values(descendantCounts).reduce((a, b) => a + b, 0);
    node.summary = {
      totalChanged: total,
      highestStatus: distinct[0] ?? null,
      distinctStatuses: distinct,
      countsByStatus: descendantCounts,
    };

    return descendantCounts;
  };

  finalizeRec(root);
  return root.children;
}

export function StatusView({
  dict,
  entries,
  loading,
  hasCachedData,
  includeAll,
  onToggleIncludeAll,
  selectedPaths,
  onSelectPaths,
  focusedPath,
  onFocusPath,
  diff,
  imageDiff,
  diffLoading,
  ignoreWhitespace,
  onToggleIgnoreWhitespace,
  showFullFile,
  onToggleShowFullFile,
  diffOpenSideConfig,
  pristineOnDemand,
  onRowContextMenu,
  onQuickCommit,
  onDoubleClickFile,
  onCompareWithRevision,
  onResolveConflict,
}: StatusViewProps) {
  const [viewMode, setViewMode] = useState<"changes" | "tree">("changes");
  const [filter, setFilter] = useState<StatusFilter>("all");
  const [query, setQuery] = useState("");
  const [quickMsg, setQuickMsg] = useState("");
  const [committing, setCommitting] = useState(false);
  const [splitPct, setSplitPct] = useState(44);
  const [collapsedDirs, setCollapsedDirs] = useState<Set<string>>(new Set());

  const focusedEntry = useMemo(
    () => (focusedPath ? entries.find((e) => e.relPath === focusedPath) ?? null : null),
    [entries, focusedPath]
  );

  const focusedIsConflicted = Boolean(
    focusedEntry &&
      (focusedEntry.itemStatus === "conflicted" ||
        focusedEntry.propsStatus === "conflicted" ||
        focusedEntry.treeConflicted)
  );

  const counts = useMemo(() => {
    const c = { all: 0, modified: 0, added: 0, deleted: 0, conflicted: 0, unversioned: 0, locked: 0, incoming: 0 };
    for (const e of entries) {
      c.all += 1;
      if (e.itemStatus === "modified" || e.propsStatus === "modified" || e.itemStatus === "replaced") c.modified += 1;
      if (e.itemStatus === "added") c.added += 1;
      if (e.itemStatus === "deleted" || e.itemStatus === "missing") c.deleted += 1;
      if (e.itemStatus === "conflicted" || e.propsStatus === "conflicted" || e.treeConflicted) c.conflicted += 1;
      if (e.itemStatus === "unversioned") c.unversioned += 1;
      if (e.lockOwner || e.repoLockOwner) c.locked += 1;
      if (e.repoItemStatus && e.repoItemStatus !== "none") c.incoming += 1;
    }
    return c;
  }, [entries]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return entries.filter((e) => {
      if (q && !e.relPath.toLowerCase().includes(q) && !e.name.toLowerCase().includes(q)) {
        return false;
      }
      switch (filter) {
        case "modified":
          return e.itemStatus === "modified" || e.propsStatus === "modified" || e.itemStatus === "replaced";
        case "added":
          return e.itemStatus === "added";
        case "deleted":
          return e.itemStatus === "deleted" || e.itemStatus === "missing";
        case "conflicted":
          return e.itemStatus === "conflicted" || e.propsStatus === "conflicted" || e.treeConflicted;
        case "unversioned":
          return e.itemStatus === "unversioned";
        case "locked":
          return Boolean(e.lockOwner || e.repoLockOwner);
        case "incoming":
          return Boolean(e.repoItemStatus && e.repoItemStatus !== "none");
        default:
          return true;
      }
    });
  }, [entries, filter, query]);

  const grouped = useMemo(() => {
    const hasCl = filtered.some((e) => Boolean(e.changelist));
    if (!hasCl) return [{ name: null as string | null, items: filtered }];
    const map = new Map<string, StatusEntry[]>();
    const ungrouped: StatusEntry[] = [];
    for (const e of filtered) {
      if (e.changelist) {
        const list = map.get(e.changelist) ?? [];
        list.push(e);
        map.set(e.changelist, list);
      } else {
        ungrouped.push(e);
      }
    }
    const res: Array<{ name: string | null; items: StatusEntry[] }> = [];
    for (const [k, v] of map.entries()) {
      res.push({ name: k, items: v });
    }
    if (ungrouped.length > 0) {
      res.push({ name: dict.status.changelistNone, items: ungrouped });
    }
    return res;
  }, [filtered, dict.status.changelistNone]);

  const treeNodes = useMemo(() => {
    const nodes = buildTree(filtered);
    const rootEntry = filtered.find((e) => e.relPath === ".");
    if (rootEntry) {
      nodes.unshift({
        name: `. (${dict.modals.commit.rootLabel})`,
        path: ".",
        isDir: true,
        entry: rootEntry,
        children: [],
        summary: emptySummary(),
      });
    }
    return nodes;
  }, [filtered, dict.modals.commit.rootLabel]);

  const toggleSelect = (relPath: string) => {
    onSelectPaths((prev) => {
      const next = new Set(prev);
      if (next.has(relPath)) next.delete(relPath);
      else next.add(relPath);
      return next;
    });
  };

  const visibleSelectable = useMemo(() => {
    const commitableVisible = filtered.filter((e) => isCommitableStatus(e.itemStatus, e.propsStatus));
    return commitableVisible.length > 0 ? commitableVisible : filtered;
  }, [filtered]);

  const allVisibleSelected =
    visibleSelectable.length > 0 && visibleSelectable.every((e) => selectedPaths.has(e.relPath));

  const toggleAllVisible = () => {
    onSelectPaths((prev) => {
      const allSelected =
        visibleSelectable.length > 0 && visibleSelectable.every((e) => prev.has(e.relPath));
      const next = new Set(prev);
      if (allSelected) {
        visibleSelectable.forEach((e) => next.delete(e.relPath));
      } else {
        visibleSelectable.forEach((e) => next.add(e.relPath));
      }
      return next;
    });
  };

  const startSplitDrag = (e: React.MouseEvent) => {
    e.preventDefault();
    const container = (e.currentTarget as HTMLElement).parentElement;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    const onMove = (me: MouseEvent) => {
      const pct = ((me.clientX - rect.left) / rect.width) * 100;
      setSplitPct(Math.max(24, Math.min(72, pct)));
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const commitableSelected = useMemo(() => {
    const arr = entries.filter(
      (e) => selectedPaths.has(e.relPath) && isCommitableStatus(e.itemStatus, e.propsStatus)
    );
    return arr.map((e) => e.relPath);
  }, [entries, selectedPaths]);

  const handleQuickCommit = async () => {
    const msg = quickMsg.trim();
    if (committing || !msg || commitableSelected.length === 0) return;
    setCommitting(true);
    try {
      await onQuickCommit(msg, commitableSelected);
      setQuickMsg("");
    } catch {
      // Already handled by App error handler
    } finally {
      setCommitting(false);
    }
  };

  const statusLabel = (s: string) =>
    (dict.status.labels as Record<string, string>)[s] || s;

  const formatSummaryTooltip = (summary: TreeNodeSummary): string => {
    const detail = summary.distinctStatuses
      .map((st) => {
        const ch = st === "incoming" ? "↓" : statusCodeChar(st);
        return `${ch}×${summary.countsByStatus[st] ?? 0}`;
      })
      .join(", ");
    return fmt(dict.status.treeDirSummary, { count: summary.totalChanged, detail });
  };

  const renderTree = (nodes: TreeNode[], depth: number): React.ReactNode =>
    nodes.map((node) => {
      const collapsed = collapsedDirs.has(node.path);
      const entry = node.entry;
      const isFocused = Boolean(entry && focusedPath === entry.relPath);
      const effStatus = entry ? (entry.treeConflicted ? "conflicted" : entry.itemStatus) : null;
      const showItemBadge = Boolean(effStatus && effStatus !== "normal" && effStatus !== "none");
      const hasPropMod = Boolean(entry && entry.propsStatus !== "none" && entry.propsStatus !== "normal");
      const hasIncoming = Boolean(entry && entry.repoItemStatus && entry.repoItemStatus !== "none");
      const hasLock = Boolean(entry && (entry.lockOwner || entry.repoLockOwner));
      const isConflicted =
        effStatus === "conflicted" || entry?.propsStatus === "conflicted";
      const isRemoved = effStatus === "deleted" || effStatus === "missing";
      const dirHasChanges = node.isDir && node.summary.totalChanged > 0;
      const dirHasConflict = dirHasChanges && node.summary.highestStatus === "conflicted";

      return (
        <div key={node.path}>
          <div
            className={`tree-row ${isFocused ? "selected" : ""}`}
            style={{ paddingLeft: 10 + depth * 16 }}
            title={node.path}
            onClick={() => {
              if (node.isDir) {
                const next = new Set(collapsedDirs);
                if (next.has(node.path)) next.delete(node.path);
                else next.add(node.path);
                setCollapsedDirs(next);
              }
              if (entry) onFocusPath(entry);
            }}
            onContextMenu={(e) => entry && onRowContextMenu(e, entry)}
            onDoubleClick={() => entry && !entry.isDir && onDoubleClickFile(entry)}
          >
            {node.isDir ? (
              collapsed ? (
                <ChevronRight size={13} style={{ flexShrink: 0, color: "var(--text-tertiary)" }} />
              ) : (
                <ChevronDown size={13} style={{ flexShrink: 0, color: "var(--text-tertiary)" }} />
              )
            ) : (
              <span style={{ width: 13, flexShrink: 0 }} />
            )}
            {entry && (
              <input
                type="checkbox"
                checked={selectedPaths.has(entry.relPath)}
                onClick={(ev) => ev.stopPropagation()}
                onChange={() => toggleSelect(entry.relPath)}
                style={{ flexShrink: 0 }}
              />
            )}
            {node.isDir ? (
              <Folder
                size={14}
                style={{
                  color: dirHasConflict || isConflicted ? "var(--status-conflicted)" : "var(--accent)",
                  flexShrink: 0,
                }}
              />
            ) : (
              <File size={13} style={{ color: "var(--text-tertiary)", flexShrink: 0 }} />
            )}
            <span
              className={`tree-node-name ${isConflicted ? "is-conflicted" : ""} ${isRemoved ? "is-removed" : ""}`}
            >
              {node.name}
            </span>
            {entry?.switched && <span className="fmt-tag" style={{ flexShrink: 0 }}>SW</span>}
            {entry?.copied && <span className="fmt-tag" style={{ flexShrink: 0 }}>+</span>}

            <span className="tree-node-meta">
              {dirHasChanges && (
                <span
                  className={`tree-dir-summary ${dirHasConflict ? "has-conflict" : ""} ${collapsed ? "is-collapsed" : ""}`}
                  title={formatSummaryTooltip(node.summary)}
                >
                  <span className="tree-dir-dots" aria-hidden="true">
                    {node.summary.distinctStatuses.slice(0, 3).map((st) => (
                      <span key={st} className={`tree-status-dot ${statusCssClass(st)}`} />
                    ))}
                  </span>
                  <span className="tabular">{node.summary.totalChanged}</span>
                </span>
              )}
              {hasLock && (
                <span
                  title={
                    entry?.lockOwner
                      ? `${entry.lockOwner}: ${entry.lockComment || ""}`
                      : entry?.repoLockOwner || ""
                  }
                  style={{ display: "inline-flex", alignItems: "center", flexShrink: 0 }}
                >
                  <Lock size={11} style={{ color: "var(--status-locked)" }} />
                </span>
              )}
              {hasIncoming && entry?.repoItemStatus && (
                <span
                  className="st-badge st-incoming mono"
                  title={`${dict.status.colRemote}: ${statusLabel(entry.repoItemStatus)}${entry.repoRev ? ` (r${entry.repoRev})` : ""}`}
                >
                  ↓{statusCodeChar(entry.repoItemStatus)}
                </span>
              )}
              {hasPropMod && entry && (
                <span
                  className={`st-badge mono tree-status-char ${entry.propsStatus === "conflicted" ? "st-conflicted" : "st-incoming"}`}
                  title={`props: ${statusLabel(entry.propsStatus)}`}
                >
                  P
                </span>
              )}
              {showItemBadge && effStatus && (
                <span
                  className={`st-badge mono tree-status-char ${statusCssClass(effStatus)}`}
                  title={`${statusCodeChar(effStatus)} — ${statusLabel(effStatus)}`}
                >
                  {statusCodeChar(effStatus)}
                </span>
              )}
            </span>
          </div>
          {node.isDir && !collapsed && renderTree(node.children, depth + 1)}
        </div>
      );
    });

  const filters: Array<{ key: StatusFilter; label: string; count: number }> = [
    { key: "all", label: dict.status.filterAll, count: counts.all },
    { key: "modified", label: dict.status.filterModified, count: counts.modified },
    { key: "added", label: dict.status.filterAdded, count: counts.added },
    { key: "deleted", label: dict.status.filterDeleted, count: counts.deleted },
    { key: "conflicted", label: dict.status.filterConflicted, count: counts.conflicted },
    { key: "unversioned", label: dict.status.filterUnversioned, count: counts.unversioned },
    { key: "locked", label: dict.status.filterLocked, count: counts.locked },
    { key: "incoming", label: dict.status.filterIncoming, count: counts.incoming },
  ];

  return (
    <div className="view-body">
      <div className="subbar">
        <div className="subbar-group">
          <div className="segmented">
            <button
              className={`seg-btn ${viewMode === "changes" ? "active" : ""}`}
              onClick={() => setViewMode("changes")}
            >
              <List size={12} />
              {dict.status.modeChanges}
            </button>
            <button
              className={`seg-btn ${viewMode === "tree" ? "active" : ""}`}
              onClick={() => setViewMode("tree")}
            >
              <FolderTree size={12} />
              {dict.status.modeTree}
            </button>
          </div>

          {filters.map((f) =>
            f.key === "all" || f.count > 0 || filter === f.key ? (
              <button
                key={f.key}
                className={`chip ${filter === f.key ? "active" : ""}`}
                onClick={() => setFilter(f.key)}
              >
                <span>{f.label}</span>
                <span className="tabular" style={{ opacity: 0.72 }}>{f.count}</span>
              </button>
            ) : null
          )}
        </div>

        <div className="subbar-group">
          <label className="checkbox-row" style={{ fontSize: 11.8, color: "var(--text-secondary)" }}>
            <input type="checkbox" checked={includeAll} onChange={onToggleIncludeAll} />
            {dict.status.showAllFiles}
          </label>
          <div className="search-box">
            <Search size={13} />
            <input
              className="input sm"
              style={{ width: 170 }}
              placeholder={dict.common.search}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
        </div>
        {loading && (hasCachedData || entries.length > 0) && <IndeterminateBar subtle className="overlay-bar" />}
      </div>

      <div className="split-h">
        {/* Left: Status Table or Tree */}
        <div style={{ width: `${splitPct}%`, display: "flex", flexDirection: "column", minWidth: 260, overflow: "hidden", borderRight: "1px solid var(--border-subtle)" }}>
          <div
            className="list-scroll"
            tabIndex={0}
            onKeyDown={(ev) => {
              if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
              const rows = [...ev.currentTarget.querySelectorAll<HTMLElement>("tr[data-path]")];
              if (rows.length === 0) return;
              const onControl = (ev.target as HTMLElement).closest("input, button, select");
              if (ev.key === " " && focusedPath && !onControl) {
                ev.preventDefault();
                toggleSelect(focusedPath);
              } else if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
                ev.preventDefault();
                const at = rows.findIndex((r) => r.dataset.path === focusedPath);
                const step = ev.key === "ArrowDown" ? 1 : -1;
                const row = rows[at < 0 ? 0 : Math.min(rows.length - 1, Math.max(0, at + step))];
                const next = entries.find((e) => e.relPath === row.dataset.path);
                row.scrollIntoView({ block: "nearest" });
                if (next && next.relPath !== focusedPath) onFocusPath(next);
              }
            }}
          >
            {loading && !hasCachedData && entries.length === 0 ? (
              <ViewSkeleton variant="table" label={dict.loading.refreshing} rows={8} />
            ) : filtered.length === 0 ? (
              <div className="empty-state">
                <div className="empty-state-icon success" aria-hidden="true">
                  <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" />
                    <polyline points="22 4 12 14.01 9 11.01" />
                  </svg>
                </div>
                <strong>{dict.status.noChanges}</strong>
                <span style={{ fontSize: 12, maxWidth: 260 }}>{dict.status.noChangesHint}</span>
              </div>
            ) : viewMode === "tree" ? (
              renderTree(treeNodes, 0)
            ) : (
              <table className="data-table">
                <colgroup>
                  <col style={{ width: 30 }} />
                  <col />
                  <col style={{ width: 78 }} />
                  <col style={{ width: 62 }} />
                  {counts.incoming > 0 && <col style={{ width: 68 }} />}
                  {counts.locked > 0 && <col style={{ width: 28 }} />}
                </colgroup>
                <thead>
                  <tr>
                    <th className="col-check">
                      <input
                        type="checkbox"
                        checked={allVisibleSelected}
                        onChange={toggleAllVisible}
                      />
                    </th>
                    <th>{dict.status.colFile}</th>
                    <th className="col-meta">{dict.status.colStatus}</th>
                    <th className="col-meta">{dict.status.colRev}</th>
                    {counts.incoming > 0 && <th className="col-meta">{dict.status.colRemote}</th>}
                    {counts.locked > 0 && <th className="col-meta">{dict.status.colLock}</th>}
                  </tr>
                </thead>
                <tbody>
                  {grouped.map((group) => (
                    <Fragment key={group.name ?? "_all"}>
                      {group.name && (
                        <tr className="group-row">
                          <td colSpan={4 + (counts.incoming > 0 ? 1 : 0) + (counts.locked > 0 ? 1 : 0)}>
                            {group.name} ({group.items.length})
                          </td>
                        </tr>
                      )}
                      {group.items.map((e) => {
                        const isFocused = focusedPath === e.relPath;
                        const dir = parentDir(e.relPath);
                        const [nameHead, nameTail] = splitForMiddleEllipsis(e.relPath === "." ? "." : e.name, "filename");
                        const [dirHead, dirTail] = dir ? splitForMiddleEllipsis(dir, "path") : ["", ""];
                        const hasPropMod = e.propsStatus !== "none" && e.propsStatus !== "normal";
                        return (
                          <tr
                            key={e.relPath}
                            data-path={e.relPath}
                            className={`row-item ${isFocused ? "selected" : ""}`}
                            onClick={() => onFocusPath(e)}
                            onContextMenu={(ev) => onRowContextMenu(ev, e)}
                            onDoubleClick={() => !e.isDir && onDoubleClickFile(e)}
                          >
                            <td className="col-check" onClick={(ev) => ev.stopPropagation()}>
                              <input
                                type="checkbox"
                                checked={selectedPaths.has(e.relPath)}
                                onChange={() => toggleSelect(e.relPath)}
                              />
                            </td>
                            <td>
                              <div className="cell-path" title={e.relPath}>
                                {e.isDir ? (
                                  <Folder size={13} style={{ color: "var(--accent)", flexShrink: 0 }} />
                                ) : (
                                  <File size={13} style={{ color: "var(--text-tertiary)", flexShrink: 0 }} />
                                )}
                                <span className="cell-name">
                                  {nameTail ? (
                                    <span className="mid-ellipsis">
                                      <span className="mid-ellipsis-head">{nameHead}</span>
                                      <span className="mid-ellipsis-tail">{nameTail}</span>
                                    </span>
                                  ) : (
                                    e.relPath === "." ? `. (${dict.modals.commit.rootLabel})` : e.name
                                  )}
                                </span>
                                {dir && (
                                  <span className="cell-dir">
                                    <span className="mid-ellipsis">
                                      <span className="mid-ellipsis-head">{dirHead}</span>
                                      {dirTail && <span className="mid-ellipsis-tail">{dirTail}</span>}
                                    </span>
                                  </span>
                                )}
                                {e.switched && <span className="fmt-tag">SW</span>}
                                {e.copied && <span className="fmt-tag">+</span>}
                              </div>
                            </td>
                            <td className="col-meta">
                              <div style={{ display: "inline-flex", gap: 3, alignItems: "center", maxWidth: "100%" }}>
                                <span className={`st-badge ${statusCssClass(e.treeConflicted ? "conflicted" : shownStatus(e.itemStatus, e.propsStatus))}`}>
                                  {statusLabel(e.treeConflicted ? "conflicted" : shownStatus(e.itemStatus, e.propsStatus))}
                                </span>
                                {hasPropMod && (
                                  <span className="st-badge st-incoming" title={`props: ${e.propsStatus}`}>
                                    P
                                  </span>
                                )}
                              </div>
                            </td>
                            <td className="col-meta mono" style={{ color: "var(--text-tertiary)", fontSize: 11.5 }} title={e.revision != null ? `r${e.revision}` : ""}>
                              {e.revision != null ? `r${e.revision}` : "—"}
                            </td>
                            {counts.incoming > 0 && (
                              <td className="col-meta">
                                {e.repoItemStatus && e.repoItemStatus !== "none" ? (
                                  <span className="st-badge st-incoming">
                                    {statusCodeChar(e.repoItemStatus)} {e.repoRev ? `r${e.repoRev}` : ""}
                                  </span>
                                ) : (
                                  "—"
                                )}
                              </td>
                            )}
                            {counts.locked > 0 && (
                              <td className="col-meta" title={e.lockOwner ? `${e.lockOwner}: ${e.lockComment || ""}` : e.repoLockOwner || ""}>
                                {(e.lockOwner || e.repoLockOwner) && (
                                  <Lock size={12} style={{ color: "var(--status-locked)" }} />
                                )}
                              </td>
                            )}
                          </tr>
                        );
                      })}
                    </Fragment>
                  ))}
                </tbody>
              </table>
            )}
          </div>

          {/* Quick commit bar */}
          <div className="quick-commit-bar">
            <textarea
              className="textarea"
              rows={2}
              placeholder={dict.status.quickCommitPlaceholder}
              value={quickMsg}
              disabled={committing}
              onChange={(e) => setQuickMsg(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                  e.preventDefault();
                  void handleQuickCommit();
                }
              }}
            />
            <button
              className="btn primary"
              style={{ height: 36 }}
              disabled={committing || !quickMsg.trim() || commitableSelected.length === 0}
              onClick={() => void handleQuickCommit()}
            >
              {committing ? <Spinner size={13} /> : <Send size={13} />}
              <span>
                {committing
                  ? dict.loading.committing
                  : `${dict.status.quickCommitBtn} (${commitableSelected.length})`}
              </span>
            </button>
          </div>
        </div>

        <div className="splitter-v" onMouseDown={startSplitDrag} />

        {/* Right: Diff Viewer */}
        <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column" }}>
          <DiffViewer
            dict={dict}
            diff={diff}
            imageDiff={imageDiff}
            loading={diffLoading}
            ignoreWhitespace={ignoreWhitespace}
            onToggleIgnoreWhitespace={onToggleIgnoreWhitespace}
            showFullFile={showFullFile}
            onToggleShowFullFile={onToggleShowFullFile}
            openSideConfig={diffOpenSideConfig}
            pristineOnDemand={pristineOnDemand}
            emptyLabel={focusedPath ? dict.diff.noDiff : dict.status.selectFileDiff}
            onCompareWithRevision={
              focusedEntry && !focusedEntry.isDir && onCompareWithRevision
                ? () => onCompareWithRevision(focusedEntry)
                : undefined
            }
            isConflicted={focusedIsConflicted}
            onResolveConflict={
              focusedEntry && focusedIsConflicted && onResolveConflict
                ? () => onResolveConflict(focusedEntry)
                : undefined
            }
          />
        </div>
      </div>
    </div>
  );
}
