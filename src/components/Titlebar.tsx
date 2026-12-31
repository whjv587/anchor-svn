import {
  Anchor,
  ArrowDownToLine,
  ArrowUpFromLine,
  GitBranch,
  GitCompare,
  GitMerge,
  Globe,
  PanelBottom,
  PanelLeft,
  Moon,
  RefreshCw,
  Repeat,
  Settings,
  Sparkles,
  Sun,
  Monitor,
  Radar,
} from "lucide-react";
import type { I18nDict } from "../i18n/zh";
import type { WcInfo } from "../types/svn";
import { baseName, extractBranchLabel } from "../lib/format";
import { IndeterminateBar, Spinner } from "./LoadingUI";

interface TitlebarProps {
  dict: I18nDict;
  isMac: boolean;
  activeWcInfo: WcInfo | null;
  activeWcPath: string | null;
  activeWcLabel?: string | null;
  activeWcFallbackUrl?: string | null;
  activeWcFallbackFormat?: number | null;
  activeWcFallbackPristine?: boolean | null;
  modifiedCount: number;
  incomingCount: number;
  runningCount: number;
  busy: boolean;
  activeOpKind?: string | null;
  activeOpLabel?: string | null;
  activityOpen: boolean;
  sidebarOpen: boolean;
  lang: "zh" | "en";
  theme: "system" | "light" | "dark";
  onRefresh: () => void;
  onCheckUpdates: () => void;
  onUpdate: () => void;
  onCommit: () => void;
  onBranchTag: () => void;
  onMerge: () => void;
  onSwitch: () => void;
  onCompareRevs: () => void;
  onCleanup: () => void;
  onToggleActivity: () => void;
  onToggleSidebar: () => void;
  onToggleLang: () => void;
  onCycleTheme: () => void;
  onOpenSettings: () => void;
}

export function Titlebar({
  dict,
  isMac,
  activeWcInfo,
  activeWcPath,
  activeWcLabel,
  activeWcFallbackUrl,
  activeWcFallbackFormat,
  activeWcFallbackPristine,
  modifiedCount,
  incomingCount,
  runningCount,
  busy,
  activeOpKind,
  activeOpLabel,
  activityOpen,
  sidebarOpen,
  lang,
  theme,
  onRefresh,
  onCheckUpdates,
  onUpdate,
  onCommit,
  onBranchTag,
  onMerge,
  onSwitch,
  onCompareRevs,
  onCleanup,
  onToggleActivity,
  onToggleSidebar,
  onToggleLang,
  onCycleTheme,
  onOpenSettings,
}: TitlebarProps) {
  const effectiveUrl = activeWcInfo?.url || activeWcFallbackUrl || "";
  const branch = activeWcInfo
    ? extractBranchLabel(activeWcInfo.relativeUrl, activeWcInfo.url)
    : effectiveUrl
    ? extractBranchLabel("", effectiveUrl)
    : "";
  const effectiveFormat = activeWcInfo?.wcFormat ?? activeWcFallbackFormat ?? null;
  const effectivePristine = activeWcInfo?.storePristine ?? activeWcFallbackPristine ?? null;
  const defaultTitle = activeWcPath ? baseName(activeWcPath) : "";
  const wcTitle = activeWcLabel?.trim() || defaultTitle;
  const wcTooltip = activeWcLabel?.trim() && activeWcPath
    ? `${activeWcLabel.trim()}\n${activeWcPath}`
    : (activeWcPath ?? "");
  const hasWc = Boolean(activeWcPath);
  const isActive = busy || runningCount > 0 || Boolean(activeOpLabel);

  return (
    <header className={`titlebar ${isMac ? "" : "non-mac"}`}>
      <button
        type="button"
        className={`tb-btn icon-only ${sidebarOpen ? "active" : ""}`}
        onMouseDown={(e) => e.stopPropagation()}
        onClick={onToggleSidebar}
        title={`${sidebarOpen ? dict.toolbar.hideSidebar : dict.toolbar.showSidebar} (${isMac ? "⌘⌃S" : "Ctrl+Shift+S"})`}
      >
        <PanelLeft size={15} />
      </button>
      <div className="titlebar-left" data-tauri-drag-region>
        {!hasWc ? (
          <div className="titlebar-brand" data-tauri-drag-region>
            <Anchor size={16} color="var(--accent)" />
            <span>{dict.appName}</span>
            <span className="titlebar-pill svn115">SVN 1.15</span>
          </div>
        ) : (
          <>
            <span className="titlebar-wc-title" title={wcTooltip} data-tauri-drag-region>
              {wcTitle}
            </span>
            {branch && (
              <span className="titlebar-pill branch" title={effectiveUrl}>
                <GitBranch size={11} />
                {branch}
              </span>
            )}
            {activeWcInfo && (
              <span className="titlebar-pill mono">r{activeWcInfo.revision}</span>
            )}
            {effectiveFormat != null && (
              <span
                className={`titlebar-pill ${effectiveFormat >= 32 ? "svn115" : ""}`}
                title={
                  effectivePristine === false
                    ? dict.info.storePristineNo
                    : dict.info.storePristineYes
                }
              >
                {dict.toolbar.formatPrefix}
                {effectiveFormat}
                {effectivePristine === false ? ` · ${dict.toolbar.pristineOnDemand}` : ""}
              </span>
            )}
          </>
        )}
        {activeOpLabel && (
          <button
            type="button"
            className="titlebar-op-pill"
            onClick={onToggleActivity}
            title={`${activeOpLabel} — ${dict.loading.viewConsole}`}
          >
            <Spinner size={11} />
            <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{activeOpLabel}</span>
          </button>
        )}
      </div>

      <div className="titlebar-actions">
        {hasWc && (
          <>
            <button className="tb-btn" onClick={onRefresh} disabled={busy} title={`${dict.toolbar.refresh} (⌘R)`}>
              <RefreshCw size={14} className={activeOpKind === "refresh" ? "spin" : ""} />
              <span>{dict.toolbar.refresh}</span>
            </button>
            <button className="tb-btn" onClick={onCheckUpdates} disabled={busy} title={`${dict.toolbar.checkUpdates} (⌘⇧U)`}>
              {activeOpKind === "check-updates" ? <Spinner size={14} /> : <Radar size={14} />}
              <span>{dict.toolbar.checkUpdates}</span>
              {incomingCount > 0 && <span className="badge-count muted">{incomingCount}</span>}
            </button>
            <button className="tb-btn" onClick={onUpdate} disabled={busy} title={`${dict.toolbar.update} (⌘U)`}>
              {activeOpKind === "update" ? <Spinner size={14} /> : <ArrowDownToLine size={14} />}
              <span>{dict.toolbar.update}</span>
            </button>
            <button className="tb-btn primary" onClick={onCommit} disabled={busy} title={`${dict.toolbar.commit} (⌘K)`}>
              {activeOpKind === "commit" ? <Spinner size={14} /> : <ArrowUpFromLine size={14} />}
              <span>{dict.toolbar.commit}</span>
              {modifiedCount > 0 && <span className="badge-count on-accent">{modifiedCount}</span>}
            </button>

            <div className="tb-sep" />

            <button className="tb-btn" onClick={onBranchTag} disabled={busy || !activeWcInfo} title={dict.toolbar.branchTag}>
              {activeOpKind === "branch-tag" ? <Spinner size={14} /> : <GitBranch size={14} />}
              <span>{dict.toolbar.branchTag}</span>
            </button>
            <button className="tb-btn" onClick={onMerge} disabled={busy || !activeWcInfo} title={dict.toolbar.merge}>
              {activeOpKind === "merge" ? <Spinner size={14} /> : <GitMerge size={14} />}
              <span>{dict.toolbar.merge}</span>
            </button>
            <button className="tb-btn" onClick={onSwitch} disabled={busy || !activeWcInfo} title={dict.toolbar.switch}>
              {activeOpKind === "switch" || activeOpKind === "relocate" ? <Spinner size={14} /> : <Repeat size={14} />}
              <span>{dict.toolbar.switch}</span>
            </button>
            <button className="tb-btn" onClick={onCompareRevs} disabled={busy || !activeWcPath} title={dict.toolbar.compareRevs}>
              <GitCompare size={14} />
              <span>{dict.toolbar.compareRevs}</span>
            </button>
            <button className="tb-btn" onClick={onCleanup} disabled={busy} title={dict.toolbar.cleanup}>
              {activeOpKind === "cleanup" || activeOpKind === "upgrade" ? <Spinner size={14} /> : <Sparkles size={14} />}
              <span>{dict.toolbar.cleanup}</span>
            </button>

            <div className="tb-sep" />
          </>
        )}

        <button
          className={`tb-btn icon-only tb-activity-btn ${activityOpen ? "active" : ""}`}
          onClick={onToggleActivity}
          title={`${activityOpen ? dict.toolbar.hideActivity : dict.toolbar.showActivity} (${isMac ? "⌘J" : "Ctrl+J"})`}
        >
          {runningCount > 0 ? <Spinner size={15} /> : <PanelBottom size={15} />}
          {isActive && <span className="tb-activity-dot" />}
        </button>

        <button
          className="tb-btn icon-only"
          onClick={onToggleLang}
          title={lang === "zh" ? "Switch to English" : "切换为简体中文"}
        >
          <Globe size={15} />
        </button>

        <button
          className="tb-btn icon-only"
          onClick={onCycleTheme}
          title={`${dict.modals.settings.theme}: ${theme}`}
        >
          {theme === "dark" ? <Moon size={15} /> : theme === "light" ? <Sun size={15} /> : <Monitor size={15} />}
        </button>

        <button
          className="tb-btn icon-only"
          onClick={onOpenSettings}
          title={`${dict.toolbar.settings} (⌘,)`}
        >
          <Settings size={15} />
        </button>
      </div>

      {isActive && <IndeterminateBar subtle className="titlebar-progress" />}
    </header>
  );
}
