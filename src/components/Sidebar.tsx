import {
  Database,
  Download,
  FolderGit2,
  FolderOpen,
  FolderPlus,
  Plus,
  Server,
  X,
} from "lucide-react";
import type { I18nDict } from "../i18n/zh";
import type { RepoBookmark, SvnVersionInfo, WorkingCopyBookmark } from "../types/svn";
import type { ContextMenuItem } from "./ContextMenu";

interface SidebarProps {
  dict: I18nDict;
  width: number;
  workingCopies: WorkingCopyBookmark[];
  repositories: RepoBookmark[];
  activeWcPath: string | null;
  activeRepoUrl: string | null;
  wcChangeCounts: Record<string, { modified: number; conflicted: number }>;
  svnVersion: SvnVersionInfo | null;
  onSelectWc: (wc: WorkingCopyBookmark) => void;
  onSelectRepo: (repo: RepoBookmark) => void;
  onRemoveWc: (wc: WorkingCopyBookmark) => void;
  onRemoveRepo: (repo: RepoBookmark) => void;
  onCheckout: () => void;
  onOpenExistingWc: () => void;
  onCreateLocalRepo: () => void;
  onAddRepo: () => void;
  onOpenSettings: () => void;
  onWcContextMenu: (e: React.MouseEvent, wc: WorkingCopyBookmark) => void;
  onRepoContextMenu: (e: React.MouseEvent, repo: RepoBookmark) => void;
}

export function Sidebar({
  dict,
  width,
  workingCopies,
  repositories,
  activeWcPath,
  activeRepoUrl,
  wcChangeCounts,
  svnVersion,
  onSelectWc,
  onSelectRepo,
  onRemoveWc,
  onRemoveRepo,
  onCheckout,
  onOpenExistingWc,
  onCreateLocalRepo,
  onAddRepo,
  onOpenSettings,
  onWcContextMenu,
  onRepoContextMenu,
}: SidebarProps) {
  return (
    <aside className="sidebar" style={{ width }}>
      <div className="sidebar-scroll">
        {/* Working Copies Section */}
        <section>
          <div className="sidebar-section-header">
            <span>{dict.sidebar.workingCopies}</span>
            <div className="sidebar-section-actions">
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
            {workingCopies.length === 0 ? (
              <div className="sidebar-empty">{dict.sidebar.noWc}</div>
            ) : (
              workingCopies.map((wc) => {
                const counts = wcChangeCounts[wc.path];
                const isActive = activeWcPath === wc.path;
                return (
                  <div
                    key={wc.id}
                    className={`sidebar-item ${isActive ? "active" : ""}`}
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
                    title={wc.path}
                  >
                    <FolderGit2 size={15} style={{ flexShrink: 0, color: isActive ? "var(--accent)" : "var(--text-tertiary)" }} />
                    <div className="sidebar-item-main">
                      <div className="sidebar-item-name">{wc.name}</div>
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
                          {wc.path.split(/[\\/]/).slice(-2, -1)[0] || wc.path}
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
              })
            )}
          </div>
        </section>

        {/* Repositories Section */}
        <section>
          <div className="sidebar-section-header">
            <span>{dict.sidebar.repositories}</span>
            <div className="sidebar-section-actions">
              <button className="mini-icon-btn" onClick={onAddRepo} title={dict.sidebar.addRepo}>
                <Plus size={14} />
              </button>
            </div>
          </div>

          <div className="sidebar-list">
            {repositories.length === 0 ? (
              <div className="sidebar-empty">{dict.sidebar.noRepo}</div>
            ) : (
              repositories.map((repo) => {
                const isActive = !activeWcPath && activeRepoUrl === repo.url;
                return (
                  <div
                    key={repo.id}
                    className={`sidebar-item ${isActive ? "active" : ""}`}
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
                    title={repo.url}
                  >
                    <Server size={14} style={{ flexShrink: 0, color: isActive ? "var(--accent)" : "var(--text-tertiary)" }} />
                    <div className="sidebar-item-main">
                      <div className="sidebar-item-name">{repo.name}</div>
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
              })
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
