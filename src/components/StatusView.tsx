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
import type { DiffResult, ImageDiffData, StatusEntry } from "../types/svn";
import { isCommitableStatus, parentDir, statusCodeChar, statusCssClass } from "../lib/format";
import { DiffViewer } from "./DiffViewer";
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
  pristineOnDemand: boolean;
  onRowContextMenu: (e: React.MouseEvent, entry: StatusEntry) => void;
  onQuickCommit: (message: string, paths: string[]) => Promise<void>;
  onDoubleClickFile: (entry: StatusEntry) => void;
}

interface TreeNode {
  name: string;
  path: string;
  isDir: boolean;
  entry?: StatusEntry;
  children: TreeNode[];
}

function buildTree(entries: StatusEntry[]): TreeNode[] {
  const root: TreeNode = { name: "", path: "", isDir: true, children: [] };
  const map = new Map<string, TreeNode>();
  map.set("", root);

  const ensureDir = (dirPath: string): TreeNode => {
    const existing = map.get(dirPath);
    if (existing) return existing;
    const p = parentDir(dirPath);
    const parent = ensureDir(p);
    const name = dirPath.split("/").pop() || dirPath;
    const node: TreeNode = { name, path: dirPath, isDir: true, children: [] };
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
      });
    }
  }

  const sortRec = (node: TreeNode) => {
    node.children.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    node.children.forEach(sortRec);
  };
  sortRec(root);
  return root.children;
}

export function StatusView({
  dict,
  entries,
  loading,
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
  pristineOnDemand,
  onRowContextMenu,
  onQuickCommit,
  onDoubleClickFile,
}: StatusViewProps) {
  const [viewMode, setViewMode] = useState<"changes" | "tree">("changes");
  const [filter, setFilter] = useState<StatusFilter>("all");
  const [query, setQuery] = useState("");
  const [quickMsg, setQuickMsg] = useState("");
  const [committing, setCommitting] = useState(false);
  const [splitPct, setSplitPct] = useState(44);
  const [collapsedDirs, setCollapsedDirs] = useState<Set<string>>(new Set());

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

  const treeNodes = useMemo(() => buildTree(filtered), [filtered]);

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

  const renderTree = (nodes: TreeNode[], depth: number): React.ReactNode =>
    nodes.map((node) => {
      const collapsed = collapsedDirs.has(node.path);
      const entry = node.entry;
      const isFocused = entry && focusedPath === entry.relPath;
      return (
        <div key={node.path}>
          <div
            className={`tree-row ${isFocused ? "selected" : ""}`}
            style={{ paddingLeft: 10 + depth * 16 }}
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
              collapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />
            ) : (
              <span style={{ width: 13 }} />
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
              <Folder size={14} style={{ color: "var(--accent)", flexShrink: 0 }} />
            ) : (
              <File size={13} style={{ color: "var(--text-tertiary)", flexShrink: 0 }} />
            )}
            <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {node.name}
            </span>
            {entry && entry.itemStatus !== "normal" && (
              <span className={`st-badge ${statusCssClass(entry.itemStatus)}`}>
                {statusCodeChar(entry.itemStatus)}
              </span>
            )}
            {entry?.lockOwner && <Lock size={11} style={{ color: "var(--status-locked)" }} />}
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
      </div>

      <div className="split-h">
        {/* Left: Status Table or Tree */}
        <div style={{ width: `${splitPct}%`, display: "flex", flexDirection: "column", minWidth: 260, overflow: "hidden", borderRight: "1px solid var(--border-subtle)" }}>
          {loading && entries.length > 0 && <IndeterminateBar subtle />}
          <div className="list-scroll">
            {loading && entries.length === 0 ? (
              <ViewSkeleton variant="table" label={dict.loading.refreshing} rows={8} />
            ) : filtered.length === 0 ? (
              <div className="empty-state">
                <strong>{dict.status.noChanges}</strong>
                <span style={{ fontSize: 12 }}>{dict.status.noChangesHint}</span>
              </div>
            ) : viewMode === "tree" ? (
              renderTree(treeNodes, 0)
            ) : (
              <table className="data-table">
                <thead>
                  <tr>
                    <th style={{ width: 28 }}>
                      <input
                        type="checkbox"
                        checked={allVisibleSelected}
                        onChange={toggleAllVisible}
                      />
                    </th>
                    <th>{dict.status.colFile}</th>
                    <th style={{ width: 64 }}>{dict.status.colStatus}</th>
                    <th style={{ width: 58 }}>{dict.status.colRev}</th>
                    {counts.incoming > 0 && <th style={{ width: 64 }}>{dict.status.colRemote}</th>}
                    {counts.locked > 0 && <th style={{ width: 32 }}>{dict.status.colLock}</th>}
                  </tr>
                </thead>
                <tbody>
                  {grouped.map((group) => (
                    <Fragment key={group.name ?? "_all"}>
                      {group.name && (
                        <tr className="group-row">
                          <td colSpan={6}>
                            {group.name} ({group.items.length})
                          </td>
                        </tr>
                      )}
                      {group.items.map((e) => {
                        const isFocused = focusedPath === e.relPath;
                        const dir = parentDir(e.relPath);
                        const hasPropMod = e.propsStatus !== "none" && e.propsStatus !== "normal";
                        return (
                          <tr
                            key={e.relPath}
                            className={`row-item ${isFocused ? "selected" : ""}`}
                            onClick={() => onFocusPath(e)}
                            onContextMenu={(ev) => onRowContextMenu(ev, e)}
                            onDoubleClick={() => !e.isDir && onDoubleClickFile(e)}
                          >
                            <td onClick={(ev) => ev.stopPropagation()}>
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
                                <span className="cell-name">{e.name}</span>
                                {dir && <span className="cell-dir">{dir}</span>}
                                {e.switched && <span className="fmt-tag">SW</span>}
                                {e.copied && <span className="fmt-tag">+</span>}
                              </div>
                            </td>
                            <td>
                              <div style={{ display: "inline-flex", gap: 3, alignItems: "center" }}>
                                <span className={`st-badge ${statusCssClass(e.treeConflicted ? "conflicted" : e.itemStatus)}`}>
                                  {statusLabel(e.treeConflicted ? "conflicted" : e.itemStatus)}
                                </span>
                                {hasPropMod && (
                                  <span className="st-badge st-incoming" title={`props: ${e.propsStatus}`}>
                                    P
                                  </span>
                                )}
                              </div>
                            </td>
                            <td className="mono" style={{ color: "var(--text-tertiary)", fontSize: 11.5 }}>
                              {e.revision != null ? `r${e.revision}` : "—"}
                            </td>
                            {counts.incoming > 0 && (
                              <td>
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
                              <td title={e.lockOwner ? `${e.lockOwner}: ${e.lockComment || ""}` : e.repoLockOwner || ""}>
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
            pristineOnDemand={pristineOnDemand}
            emptyLabel={focusedPath ? dict.diff.noDiff : dict.status.selectFileDiff}
          />
        </div>
      </div>
    </div>
  );
}
