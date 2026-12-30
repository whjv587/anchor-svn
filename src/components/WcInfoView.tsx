import { useEffect, useState } from "react";
import {
  ArrowUpCircle,
  Database,
  Download,
  FileDiff,
  FolderOpen,
  HardDrive,
  Info,
  RefreshCw,
  Repeat,
  Sparkles,
  Upload,
} from "lucide-react";
import type { I18nDict } from "../i18n/zh";
import type { WcDiskStats, WcInfo } from "../types/svn";
import { fmt } from "../i18n";
import { formatBytes, formatShortDate } from "../lib/format";
import { api } from "../lib/tauri";
import { wcCache } from "../lib/wcCache";

interface WcInfoViewProps {
  dict: I18nDict;
  wcPath: string;
  info: WcInfo | null;
  onRefresh: () => void;
  onOpenUpgrade: () => void;
  onOpenCleanup: () => void;
  onOpenRelocate: () => void;
  onOpenCreatePatch: () => void;
  onOpenApplyPatch: () => void;
  onOpenExport: () => void;
  onError: (err: unknown) => void;
}

export function WcInfoView({
  dict,
  wcPath,
  info,
  onRefresh,
  onOpenUpgrade,
  onOpenCleanup,
  onOpenRelocate,
  onOpenCreatePatch,
  onOpenApplyPatch,
  onOpenExport,
  onError,
}: WcInfoViewProps) {
  const [stats, setStats] = useState<WcDiskStats | null>(null);
  const [loadingStats, setLoadingStats] = useState(false);

  const loadStats = async (force = false) => {
    const cached = wcCache.getDiskStatsCache(
      wcPath,
      info?.revision,
      info?.wcFormat,
      info?.storePristine
    );
    if (cached) {
      setStats(cached.stats);
      if (!force && !cached.dirty && Date.now() - cached.updatedAt < 30_000) {
        return;
      }
    }
    setLoadingStats(true);
    try {
      const s = await api.wcDiskStats(wcPath);
      wcCache.setDiskStatsCache(
        wcPath,
        s,
        info?.revision,
        info?.wcFormat,
        info?.storePristine
      );
      setStats(s);
    } catch (err) {
      onError(err);
    } finally {
      setLoadingStats(false);
    }
  };

  useEffect(() => {
    void loadStats(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wcPath, info?.revision, info?.wcFormat, info?.storePristine]);

  const metaOnlyBytes = stats ? Math.max(0, stats.svnDirBytes - stats.pristineBytes) : 0;
  const totalBytes = stats ? stats.wcBytes + stats.svnDirBytes : 0;
  const pct = (val: number) => (totalBytes > 0 ? Math.max(val > 0 ? 1 : 0, (val / totalBytes) * 100) : 0);

  return (
    <div className="info-scroll">
      {/* SVN 1.15 Format & Disk Usage */}
      <div className="card">
        <div className="card-header">
          <h3 className="card-title">
            <Database size={16} color="var(--status-svn115)" />
            {dict.info.svn115Title}
          </h3>
          <div style={{ display: "flex", gap: 6 }}>
            <button className="btn sm" onClick={() => { onRefresh(); void loadStats(true); }} disabled={loadingStats}>
              <RefreshCw size={12} className={loadingStats ? "spin" : ""} />
              <span>{dict.common.refresh}</span>
            </button>
            {info?.wcFormat != null && info.wcFormat < 32 ? (
              <button className="btn sm primary" onClick={onOpenUpgrade}>
                <ArrowUpCircle size={13} />
                {dict.info.upgradeBtn}
              </button>
            ) : info?.wcFormat != null && info.wcFormat >= 32 && info.storePristine !== false ? (
              <button className="btn sm primary" onClick={onOpenUpgrade}>
                <Sparkles size={13} />
                {dict.info.enableNoPristineBtn}
              </button>
            ) : info?.wcFormat != null && info.wcFormat >= 32 && info.storePristine === false ? (
              <span className="st-badge st-added">{dict.info.alreadyLatest}</span>
            ) : null}
          </div>
        </div>

        <div className="kv-grid" style={{ marginBottom: 16 }}>
          <div className="kv-label">{dict.info.wcFormat}</div>
          <div className="kv-value mono">
            {info?.wcFormat != null ? `Format ${info.wcFormat}` : "—"}
          </div>

          <div className="kv-label">{dict.info.compatibleWith}</div>
          <div className="kv-value mono">{info?.wcCompatibleVersion || "—"}</div>

          <div className="kv-label">{dict.info.storePristine}</div>
          <div className="kv-value">
            {info?.storePristine === false ? (
              <span className="st-badge" style={{ background: "var(--status-svn115-bg)", color: "var(--status-svn115)" }}>
                {dict.info.storePristineNo}
              </span>
            ) : info?.storePristine === true ? (
              <span className="st-badge st-unversioned">{dict.info.storePristineYes}</span>
            ) : (
              "—"
            )}
          </div>
        </div>

        <div className="stat-cards">
          <div className="stat-box">
            <div className="stat-label" style={{ display: "flex", alignItems: "center", gap: 5 }}>
              <span style={{ width: 8, height: 8, borderRadius: 2, background: "var(--accent)", display: "inline-block" }} />
              {dict.info.wcSize}
            </div>
            <div className="stat-val">
              {loadingStats && !stats ? (
                <span className="skel-block" style={{ width: 78, height: 18 }} />
              ) : stats ? (
                formatBytes(stats.wcBytes)
              ) : (
                "—"
              )}
            </div>
          </div>

          <div className="stat-box">
            <div className="stat-label" style={{ display: "flex", alignItems: "center", gap: 5 }}>
              <span style={{ width: 8, height: 8, borderRadius: 2, background: "#8b5cf6", display: "inline-block" }} />
              {dict.info.pristineSize}
            </div>
            <div className="stat-val">
              {loadingStats && !stats ? (
                <span className="skel-block" style={{ width: 78, height: 18 }} />
              ) : stats ? (
                formatBytes(stats.pristineBytes)
              ) : (
                "—"
              )}
            </div>
            {stats && (
              <div style={{ fontSize: 11, color: "var(--text-tertiary)", marginTop: 2 }}>
                {fmt(dict.info.pristineFiles, { count: stats.pristineFileCount })}
              </div>
            )}
          </div>

          <div className="stat-box">
            <div className="stat-label" style={{ display: "flex", alignItems: "center", gap: 5 }}>
              <span style={{ width: 8, height: 8, borderRadius: 2, background: "#94a3b8", display: "inline-block" }} />
              {dict.info.metaSize}
            </div>
            <div className="stat-val">
              {loadingStats && !stats ? (
                <span className="skel-block" style={{ width: 78, height: 18 }} />
              ) : stats ? (
                formatBytes(metaOnlyBytes)
              ) : (
                "—"
              )}
            </div>
          </div>
        </div>

        {stats && (
          <>
            <div className="disk-bar">
              <div className="disk-bar-seg wc" style={{ width: `${pct(stats.wcBytes)}%` }} />
              <div className="disk-bar-seg pristine" style={{ width: `${pct(stats.pristineBytes)}%` }} />
              <div className="disk-bar-seg meta" style={{ width: `${pct(metaOnlyBytes)}%` }} />
            </div>
            <div style={{ fontSize: 11.5, color: "var(--text-tertiary)", marginTop: 8, display: "flex", alignItems: "center", gap: 6 }}>
              <HardDrive size={12} />
              <span>{dict.info.diskSavedTip}</span>
            </div>
          </>
        )}
      </div>

      {/* Overview */}
      <div className="card">
        <div className="card-header">
          <h3 className="card-title">
            <Info size={16} color="var(--accent)" />
            {dict.info.overview}
          </h3>
          <button className="btn sm" onClick={() => void api.revealInFileManager(wcPath)}>
            <FolderOpen size={13} />
            {dict.common.revealInFinder}
          </button>
        </div>

        {info && (
          <div className="kv-grid">
            <div className="kv-label">{dict.common.path}</div>
            <div className="kv-value mono">{info.wcRoot || wcPath}</div>

            <div className="kv-label">{dict.info.repoUrl}</div>
            <div className="kv-value mono">{info.url}</div>

            <div className="kv-label">{dict.info.relUrl}</div>
            <div className="kv-value mono">{info.relativeUrl}</div>

            <div className="kv-label">{dict.info.repoRoot}</div>
            <div className="kv-value mono">{info.repoRoot}</div>

            <div className="kv-label">{dict.info.repoUuid}</div>
            <div className="kv-value mono">{info.repoUuid}</div>

            <div className="kv-label">{dict.info.revision}</div>
            <div className="kv-value mono">r{info.revision}</div>

            <div className="kv-label">{dict.info.lastChanged}</div>
            <div className="kv-value">
              <span className="mono">r{info.lastChangedRev}</span> · {info.lastChangedAuthor} · {formatShortDate(info.lastChangedDate)}
            </div>

            <div className="kv-label">{dict.info.depth}</div>
            <div className="kv-value mono">{info.depth}</div>

            <div className="kv-label">{dict.info.schedule}</div>
            <div className="kv-value mono">{info.schedule}</div>
          </div>
        )}
      </div>

      {/* Maintenance Tools */}
      <div className="card">
        <div className="card-header">
          <h3 className="card-title">{dict.info.tools}</h3>
        </div>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
          <button className="btn" onClick={onOpenCleanup}>
            <Sparkles size={14} />
            {dict.info.cleanupBtn}
          </button>
          <button className="btn" onClick={onOpenRelocate}>
            <Repeat size={14} />
            {dict.info.relocateBtn}
          </button>
          <button className="btn" onClick={onOpenCreatePatch}>
            <FileDiff size={14} />
            {dict.info.createPatchBtn}
          </button>
          <button className="btn" onClick={onOpenApplyPatch}>
            <Upload size={14} />
            {dict.info.applyPatchBtn}
          </button>
          <button className="btn" onClick={onOpenExport}>
            <Download size={14} />
            {dict.info.exportBtn}
          </button>
        </div>
      </div>
    </div>
  );
}
