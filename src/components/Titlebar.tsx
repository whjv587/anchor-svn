import {
  Activity,
  Anchor,
  ArrowDownToLine,
  ArrowUpFromLine,
  GitBranch,
  GitMerge,
  Globe,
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

interface TitlebarProps {
  dict: I18nDict;
  isMac: boolean;
  activeWcInfo: WcInfo | null;
  activeWcPath: string | null;
  modifiedCount: number;
  incomingCount: number;
  runningCount: number;
  busy: boolean;
  activityOpen: boolean;
  lang: "zh" | "en";
  theme: "system" | "light" | "dark";
  onRefresh: () => void;
  onCheckUpdates: () => void;
  onUpdate: () => void;
  onCommit: () => void;
  onBranchTag: () => void;
  onMerge: () => void;
  onSwitch: () => void;
  onCleanup: () => void;
  onToggleActivity: () => void;
  onToggleLang: () => void;
  onCycleTheme: () => void;
  onOpenSettings: () => void;
}

export function Titlebar({
  dict,
  isMac,
  activeWcInfo,
  activeWcPath,
  modifiedCount,
  incomingCount,
  runningCount,
  busy,
  activityOpen,
  lang,
  theme,
  onRefresh,
  onCheckUpdates,
  onUpdate,
  onCommit,
  onBranchTag,
  onMerge,
  onSwitch,
  onCleanup,
  onToggleActivity,
  onToggleLang,
  onCycleTheme,
  onOpenSettings,
}: TitlebarProps) {
  const branch = activeWcInfo ? extractBranchLabel(activeWcInfo.relativeUrl, activeWcInfo.url) : "";
  const wcTitle = activeWcPath ? baseName(activeWcPath) : "";
  const hasWc = Boolean(activeWcPath);

  return (
    <header className={`titlebar ${isMac ? "" : "non-mac"}`} data-tauri-drag-region>
      <div className="titlebar-left" data-tauri-drag-region>
        {!hasWc ? (
          <div className="titlebar-brand" data-tauri-drag-region>
            <Anchor size={16} color="var(--accent)" />
            <span>{dict.appName}</span>
            <span className="titlebar-pill svn115">SVN 1.15</span>
          </div>
        ) : (
          <>
            <span className="titlebar-wc-title" title={activeWcPath ?? ""} data-tauri-drag-region>
              {wcTitle}
            </span>
            {branch && (
              <span className="titlebar-pill branch" title={activeWcInfo?.url}>
                <GitBranch size={11} />
                {branch}
              </span>
            )}
            {activeWcInfo && (
              <span className="titlebar-pill mono">r{activeWcInfo.revision}</span>
            )}
            {activeWcInfo?.wcFormat != null && (
              <span
                className={`titlebar-pill ${activeWcInfo.wcFormat >= 32 ? "svn115" : ""}`}
                title={
                  activeWcInfo.storePristine === false
                    ? dict.info.storePristineNo
                    : dict.info.storePristineYes
                }
              >
                {dict.toolbar.formatPrefix}
                {activeWcInfo.wcFormat}
                {activeWcInfo.storePristine === false ? ` · ${dict.toolbar.pristineOnDemand}` : ""}
              </span>
            )}
          </>
        )}
      </div>

      <div className="titlebar-actions">
        {hasWc && (
          <>
            <button className="tb-btn" onClick={onRefresh} disabled={busy} title={`${dict.toolbar.refresh} (⌘R)`}>
              <RefreshCw size={14} className={busy ? "spin" : ""} />
              <span>{dict.toolbar.refresh}</span>
            </button>
            <button className="tb-btn" onClick={onCheckUpdates} disabled={busy} title={`${dict.toolbar.checkUpdates} (⌘⇧U)`}>
              <Radar size={14} />
              <span>{dict.toolbar.checkUpdates}</span>
              {incomingCount > 0 && <span className="badge-count muted">{incomingCount}</span>}
            </button>
            <button className="tb-btn" onClick={onUpdate} disabled={busy} title={`${dict.toolbar.update} (⌘U)`}>
              <ArrowDownToLine size={14} />
              <span>{dict.toolbar.update}</span>
            </button>
            <button className="tb-btn primary" onClick={onCommit} disabled={busy} title={`${dict.toolbar.commit} (⌘K)`}>
              <ArrowUpFromLine size={14} />
              <span>{dict.toolbar.commit}</span>
              {modifiedCount > 0 && <span className="badge-count on-accent">{modifiedCount}</span>}
            </button>

            <div className="tb-sep" />

            <button className="tb-btn" onClick={onBranchTag} disabled={busy || !activeWcInfo} title={dict.toolbar.branchTag}>
              <GitBranch size={14} />
              <span>{dict.toolbar.branchTag}</span>
            </button>
            <button className="tb-btn" onClick={onMerge} disabled={busy || !activeWcInfo} title={dict.toolbar.merge}>
              <GitMerge size={14} />
              <span>{dict.toolbar.merge}</span>
            </button>
            <button className="tb-btn" onClick={onSwitch} disabled={busy || !activeWcInfo} title={dict.toolbar.switch}>
              <Repeat size={14} />
              <span>{dict.toolbar.switch}</span>
            </button>
            <button className="tb-btn" onClick={onCleanup} disabled={busy} title={dict.toolbar.cleanup}>
              <Sparkles size={14} />
              <span>{dict.toolbar.cleanup}</span>
            </button>

            <div className="tb-sep" />
          </>
        )}

        <button
          className={`tb-btn icon-only ${activityOpen ? "active" : ""}`}
          onClick={onToggleActivity}
          title={`${dict.toolbar.activity} (⌘J)`}
        >
          <Activity size={15} className={runningCount > 0 ? "spin" : ""} />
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
    </header>
  );
}
