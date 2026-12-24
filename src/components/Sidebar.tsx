import { useMemo } from "react";
import {
  ChevronDown,
  ChevronRight,
  Database,
  Download,
  FolderGit2,
  FolderOpen,
  FolderPlus,
  Folders,
  Plus,
  Server,
  Tag,
  X,
} from "lucide-react";
import type { I18nDict } from "../i18n/zh";
import type {
  BookmarkGroup,
  RepoBookmark,
  SvnVersionInfo,
  WorkingCopyBookmark,
} from "../types/svn";
import type { ContextMenuItem } from "./ContextMenu";

interface SidebarProps {
  dict: I18nDict;
  width: number;
  workingCopies: WorkingCopyBookmark[];
  repositories: RepoBookmark[];
  groups: BookmarkGroup[];
  activeWcPath: string | null;
  activeRepoUrl: string | null;
  wcChangeCounts: Record<string, { modified: number; conflicted: number }>;
  svnVersion: SvnVersionInfo | null;
  onSelectWc: (wc: WorkingCopyBookmark) => void;
  onSelectRepo: (repo: RepoBookmark) => void;
  onRemoveWc: (wc: WorkingCopyBookmark) => void;
  onRemoveRepo: (repo: RepoBookmark) => void;
  onCreateGroup: (scope: "wc" | "repo") => void;
  onToggleGroupCollapsed: (group: BookmarkGroup) => void;
  onGroupContextMenu: (e: React.MouseEvent, group: BookmarkGroup) => void;
  onCheckout: () => void;
  onOpenExistingWc: () => void;
  onCreateLocalRepo: () => void;
  onAddRepo: () => void;
  onOpenSettings: () => void;
  onWcContextMenu: (e: React.MouseEvent, wc: WorkingCopyBookmark) => void;
  onRepoContextMenu: (e: React.MouseEvent, repo: RepoBookmark) => void;
}

const GROUP_COLOR_VARS: Record<string, string> = {
  blue: "var(--group-blue)",
  indigo: "var(--group-indigo)",
  emerald: "var(--group-emerald)",
  amber: "var(--group-amber)",
  rose: "var(--group-rose)",
  cyan: "var(--group-cyan)",
};

export function groupDotColor(color?: string | null): string {
  if (color && GROUP_COLOR_VARS[color]) return GROUP_COLOR_VARS[color];
  return "var(--group-blue)";
}

export function Sidebar({
  dict,
  width,
  workingCopies,
  repositories,
  groups,
  activeWcPath,
  activeRepoUrl,
  wcChangeCounts,
  svnVersion,
  onSelectWc,
  onSelectRepo,
  onRemoveWc,
  onRemoveRepo,
  onCreateGroup,
  onToggleGroupCollapsed,
  onGroupContextMenu,
  onCheckout,
  onOpenExistingWc,
  onCreateLocalRepo,
  onAddRepo,
  onOpenSettings,
  onWcContextMenu,
  onRepoContextMenu,
}: SidebarProps) {
  const wcGroups = useMemo(() => groups.filter((g) => g.scope === "wc"), [groups]);
  const repoGroups = useMemo(() => groups.filter((g) => g.scope === "repo"), [groups]);

  const wcGrouping = useMemo(() => {
    const validIds = new Set(wcGroups.map((g) => g.id));
    const byGroup = new Map<string, WorkingCopyBookmark[]>();
    const ungrouped: WorkingCopyBookmark[] = [];
    for (const g of wcGroups) byGroup.set(g.id, []);
    for (const wc of workingCopies) {
      if (wc.groupId && validIds.has(wc.groupId)) {
        byGroup.get(wc.groupId)!.push(wc);
      } else {
        ungrouped.push(wc);
      }
    }
    return { byGroup, ungrouped };
  }, [wcGroups, workingCopies]);

  const repoGrouping = useMemo(() => {
    const validIds = new Set(repoGroups.map((g) => g.id));
    const byGroup = new Map<string, RepoBookmark[]>();
    const ungrouped: RepoBookmark[] = [];
    for (const g of repoGroups) byGroup.set(g.id, []);
    for (const repo of repositories) {
      if (repo.groupId && validIds.has(repo.groupId)) {
        byGroup.get(repo.groupId)!.push(repo);
      } else {
        ungrouped.push(repo);
      }
    }
    return { byGroup, ungrouped };
  }, [repoGroups, repositories]);

  const renderWcItem = (wc: WorkingCopyBookmark, nested = false) => {
    const counts = wcChangeCounts[wc.path];
    const isActive = activeWcPath === wc.path;
    const customLabel = wc.label?.trim() || "";
    const displayName = customLabel || wc.name;
    const parentSegment = wc.path.split(/[\\/]/).slice(-2, -1)[0] || wc.path;
    const pathHint = customLabel ? `${wc.name} · ${parentSegment}` : parentSegment;
    const tooltip = customLabel ? `${customLabel}\n${wc.path}` : wc.path;

    return (
      <div
        key={wc.id}
        className={`sidebar-item ${isActive ? "active" : ""} ${nested ? "nested" : ""}`}
        role="button"
        tabIndex={0}
        onClick={() => onSelectWc(wc)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onSelectWc(wc);
          }
        }}
        onContextMenu={(e) => onWcContextMenu(e, wc)}
        title={tooltip}
      >
        <FolderGit2
          size={15}
          style={{ flexShrink: 0, color: isActive ? "var(--accent)" : "var(--text-tertiary)" }}
        />
        <div className="sidebar-item-main">
          <div className="sidebar-item-name-row">
            <span className="sidebar-item-name">{displayName}</span>
            {customLabel && (
              <Tag
                size={10}
                className="sidebar-label-icon"
                aria-hidden="true"
              />
            )}
          </div>
          <div className="sidebar-item-sub">
            {wc.wcFormat != null && (
              <span className={`fmt-tag ${wc.wcFormat >= 32 ? "" : "legacy"}`}>
                F{wc.wcFormat}
              </span>
            )}
            {wc.storePristine === false && (
              <span className="fmt-tag">{dict.sidebar.pristineOff}</span>
            )}
            <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
              {pathHint}
            </span>
          </div>
        </div>
        {counts && counts.conflicted > 0 ? (
          <span className="badge-count danger">{counts.conflicted}</span>
        ) : counts && counts.modified > 0 ? (
          <span className="badge-count warn">{counts.modified}</span>
        ) : null}
        <button
          type="button"
          className="sidebar-remove-btn"
          onClick={(e) => {
            e.stopPropagation();
            onRemoveWc(wc);
          }}
          title={dict.sidebar.removeFromList}
          aria-label={dict.sidebar.removeFromList}
        >
          <X size={13} />
        </button>
      </div>
    );
  };

  const renderRepoItem = (repo: RepoBookmark, nested = false) => {
    const isActive = !activeWcPath && activeRepoUrl === repo.url;
    const customLabel = repo.label?.trim() || "";
    const displayName = customLabel || repo.name;
    const tooltip = customLabel ? `${customLabel}\n${repo.url}` : repo.url;

    return (
      <div
        key={repo.id}
        className={`sidebar-item ${isActive ? "active" : ""} ${nested ? "nested" : ""}`}
        role="button"
        tabIndex={0}
        onClick={() => onSelectRepo(repo)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onSelectRepo(repo);
          }
        }}
        onContextMenu={(e) => onRepoContextMenu(e, repo)}
        title={tooltip}
      >
        <Server
          size={14}
          style={{ flexShrink: 0, color: isActive ? "var(--accent)" : "var(--text-tertiary)" }}
        />
        <div className="sidebar-item-main">
          <div className="sidebar-item-name-row">
            <span className="sidebar-item-name">{displayName}</span>
            {customLabel && (
              <Tag
                size={10}
                className="sidebar-label-icon"
                aria-hidden="true"
              />
            )}
          </div>
          <div className="sidebar-item-sub">{repo.url}</div>
        </div>
        <button
          type="button"
          className="sidebar-remove-btn"
          onClick={(e) => {
            e.stopPropagation();
            onRemoveRepo(repo);
          }}
          title={dict.sidebar.removeFromList}
          aria-label={dict.sidebar.removeFromList}
        >
          <X size={13} />
        </button>
      </div>
    );
  };

  return (
    <aside className="sidebar" style={{ width }}>
      <div className="sidebar-scroll">
        {/* Working Copies Section */}
        <section className="sidebar-section">
          <div className="sidebar-section-header">
            <span>{dict.sidebar.workingCopies}</span>
            <div className="sidebar-section-actions">
              <button
                className="mini-icon-btn"
                onClick={() => onCreateGroup("wc")}
                title={dict.sidebar.newGroup}
              >
                <Folders size={13} />
              </button>
              <button className="mini-icon-btn" onClick={onOpenExistingWc} title={dict.sidebar.openExisting}>
                <FolderOpen size={13} />
              </button>
              <button className="mini-icon-btn" onClick={onCheckout} title={dict.sidebar.checkout}>
                <Download size={13} />
              </button>
              <button className="mini-icon-btn" onClick={onCreateLocalRepo} title={dict.sidebar.createLocalRepo}>
                <FolderPlus size={13} />
              </button>
            </div>
          </div>

          <div className="sidebar-list">
            {workingCopies.length === 0 && wcGroups.length === 0 ? (
              <div className="sidebar-empty">{dict.sidebar.noWc}</div>
            ) : wcGroups.length === 0 ? (
              workingCopies.map((wc) => renderWcItem(wc, false))
            ) : (
              <>
                {wcGroups.map((group) => {
                  const members = wcGrouping.byGroup.get(group.id) ?? [];
                  let groupModified = 0;
                  let groupConflicted = 0;
                  for (const m of members) {
                    const c = wcChangeCounts[m.path];
                    if (c) {
                      groupModified += c.modified;
                      groupConflicted += c.conflicted;
                    }
                  }
                  const hasActiveChild = members.some((m) => m.path === activeWcPath);
                  return (
                    <div key={group.id} className="sidebar-group">
                      <div
                        className={`sidebar-group-header ${hasActiveChild && group.collapsed ? "has-active" : ""}`}
                        role="button"
                        tabIndex={0}
                        onClick={() => onToggleGroupCollapsed(group)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            onToggleGroupCollapsed(group);
                          }
                        }}
                        onContextMenu={(e) => onGroupContextMenu(e, group)}
                        title={group.name}
                      >
                        {group.collapsed ? (
                          <ChevronRight size={13} className="sidebar-group-chevron" />
                        ) : (
                          <ChevronDown size={13} className="sidebar-group-chevron" />
                        )}
                        <span
                          className="sidebar-group-dot"
                          style={{ background: groupDotColor(group.color) }}
                        />
                        <span className="sidebar-group-name">{group.name}</span>
                        <span className="sidebar-group-count tabular">{members.length}</span>
                        {group.collapsed && groupConflicted > 0 ? (
                          <span className="badge-count danger">{groupConflicted}</span>
                        ) : group.collapsed && groupModified > 0 ? (
                          <span className="badge-count warn">{groupModified}</span>
                        ) : null}
                      </div>
                      {!group.collapsed && (
                        <div className="sidebar-group-children">
                          {members.length === 0 ? (
                            <div className="sidebar-group-empty">{dict.sidebar.emptyGroup}</div>
                          ) : (
                            members.map((wc) => renderWcItem(wc, true))
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}

                {wcGrouping.ungrouped.length > 0 && (
                  <div className="sidebar-ungrouped">
                    <div className="sidebar-ungrouped-label">
                      <span>{dict.sidebar.ungrouped}</span>
                      <span className="tabular">{wcGrouping.ungrouped.length}</span>
                    </div>
                    <div className="sidebar-list">
                      {wcGrouping.ungrouped.map((wc) => renderWcItem(wc, false))}
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        </section>

        {/* Repositories Section */}
        <section className="sidebar-section">
          <div className="sidebar-section-header">
            <span>{dict.sidebar.repositories}</span>
            <div className="sidebar-section-actions">
              <button
                className="mini-icon-btn"
                onClick={() => onCreateGroup("repo")}
                title={dict.sidebar.newGroup}
              >
                <Folders size={13} />
              </button>
              <button className="mini-icon-btn" onClick={onAddRepo} title={dict.sidebar.addRepo}>
                <Plus size={14} />
              </button>
            </div>
          </div>

          <div className="sidebar-list">
            {repositories.length === 0 && repoGroups.length === 0 ? (
              <div className="sidebar-empty">{dict.sidebar.noRepo}</div>
            ) : repoGroups.length === 0 ? (
              repositories.map((repo) => renderRepoItem(repo, false))
            ) : (
              <>
                {repoGroups.map((group) => {
                  const members = repoGrouping.byGroup.get(group.id) ?? [];
                  const hasActiveChild =
                    !activeWcPath && members.some((m) => m.url === activeRepoUrl);
                  return (
                    <div key={group.id} className="sidebar-group">
                      <div
                        className={`sidebar-group-header ${hasActiveChild && group.collapsed ? "has-active" : ""}`}
                        role="button"
                        tabIndex={0}
                        onClick={() => onToggleGroupCollapsed(group)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            onToggleGroupCollapsed(group);
                          }
                        }}
                        onContextMenu={(e) => onGroupContextMenu(e, group)}
                        title={group.name}
                      >
                        {group.collapsed ? (
                          <ChevronRight size={13} className="sidebar-group-chevron" />
                        ) : (
                          <ChevronDown size={13} className="sidebar-group-chevron" />
                        )}
                        <span
                          className="sidebar-group-dot"
                          style={{ background: groupDotColor(group.color) }}
                        />
                        <span className="sidebar-group-name">{group.name}</span>
                        <span className="sidebar-group-count tabular">{members.length}</span>
                      </div>
                      {!group.collapsed && (
                        <div className="sidebar-group-children">
                          {members.length === 0 ? (
                            <div className="sidebar-group-empty">{dict.sidebar.emptyGroup}</div>
                          ) : (
                            members.map((repo) => renderRepoItem(repo, true))
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}

                {repoGrouping.ungrouped.length > 0 && (
                  <div className="sidebar-ungrouped">
                    <div className="sidebar-ungrouped-label">
                      <span>{dict.sidebar.ungrouped}</span>
                      <span className="tabular">{repoGrouping.ungrouped.length}</span>
                    </div>
                    <div className="sidebar-list">
                      {repoGrouping.ungrouped.map((repo) => renderRepoItem(repo, false))}
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        </section>
      </div>

      <button
        className="sidebar-footer"
        onClick={onOpenSettings}
        title={
          svnVersion
            ? `${svnVersion.binaryPath}\nSVN ${svnVersion.version} (${svnVersion.source})`
            : dict.sidebar.svnMissing
        }
        style={{ width: "100%", textAlign: "left" }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 7, minWidth: 0 }}>
          <span className={`status-dot ${svnVersion ? (svnVersion.supports115 ? "ok" : "warn") : "err"}`} />
          <span className="mono" style={{ fontSize: 11.2, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {svnVersion
              ? `${dict.sidebar.svnReady} ${svnVersion.version} · ${
                  svnVersion.source === "bundled"
                    ? dict.modals.settings.sourceBundled
                    : svnVersion.source === "custom"
                    ? dict.modals.settings.sourceCustom
                    : dict.modals.settings.sourceSystem
                }`
              : dict.sidebar.svnMissing}
          </span>
        </div>
        {svnVersion?.supports115 && (
          <Database size={12} style={{ color: "var(--status-svn115)", flexShrink: 0 }} />
        )}
      </button>
    </aside>
  );
}

export type { ContextMenuItem };
