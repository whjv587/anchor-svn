import { useState } from "react";
import { AlertTriangle, CheckCircle2, Database, Sparkles, X } from "lucide-react";
import type { I18nDict } from "../../i18n/zh";
import { fmt } from "../../i18n";
import { confirmDialog } from "../../lib/dialog";
import { api } from "../../lib/tauri";
import type { CleanupOptions, SvnVersionInfo } from "../../types/svn";
import { ModalProgressStrip, Spinner } from "../LoadingUI";

interface CleanupUpgradeModalProps {
  dict: I18nDict;
  wcPath: string;
  initialTab?: "cleanup" | "upgrade";
  svnVersion: SvnVersionInfo | null;
  currentFormat?: number | null;
  storePristine?: boolean | null;
  liveDetail?: string | null;
  onCleanup: (opts: CleanupOptions) => Promise<void>;
  onUpgrade: (compatibleVersion: string | null, enableNoPristine: boolean) => Promise<void>;
  onError: (err: unknown) => void;
  onClose: () => void;
}

function is115OrNewer(version: string): boolean {
  const parts = version.trim().split(".");
  const major = Number(parts[0] ?? 0);
  const minor = Number(parts[1] ?? 0);
  return major > 1 || (major === 1 && minor >= 15);
}

export function CleanupUpgradeModal({
  dict,
  wcPath,
  initialTab = "cleanup",
  svnVersion,
  currentFormat,
  storePristine,
  liveDetail,
  onCleanup,
  onUpgrade,
  onError,
  onClose,
}: CleanupUpgradeModalProps) {
  const [tab, setTab] = useState<"cleanup" | "upgrade">(initialTab);
  const [removeUnversioned, setRemoveUnversioned] = useState(false);
  const [removeIgnored, setRemoveIgnored] = useState(false);
  const [vacuumPristines, setVacuumPristines] = useState(true);
  const [includeExternals, setIncludeExternals] = useState(false);
  const [compatVersion, setCompatVersion] = useState("1.15");
  const [enableNoPristine, setEnableNoPristine] = useState(true);
  const [busy, setBusy] = useState(false);

  const supports115 = svnVersion ? svnVersion.supports115 && svnVersion.supportsCompatibleVersion : true;
  const alreadyFormat32 = currentFormat != null && currentFormat >= 32;
  const alreadyNoPristine = alreadyFormat32 && storePristine === false;
  const canEnableNoPristineForTarget = supports115 && is115OrNewer(compatVersion);
  const effectiveNoPristine = alreadyFormat32
    ? supports115 && !alreadyNoPristine
    : canEnableNoPristineForTarget && enableNoPristine;

  const loadingLabel = tab === "cleanup" ? dict.loading.cleaning : dict.loading.upgrading;

  const handleCleanup = async () => {
    if (busy) return;
    setBusy(true);
    if (removeUnversioned || removeIgnored) {
      try {
        const doomed = await api.cleanupPreview(wcPath, removeUnversioned, removeIgnored);
        const t = dict.modals.cleanup;
        const shown = doomed.slice(0, 10).map((p) => `• ${p}`);
        if (doomed.length > shown.length) shown.push("…");
        const note = includeExternals ? `\n\n${t.confirmDeleteExternals}` : "";
        const ok =
          (doomed.length === 0 && !includeExternals) ||
          (await confirmDialog({
            title: t.confirmDeleteTitle,
            message: `${fmt(t.confirmDeleteMsg, { count: doomed.length })}\n\n${shown.join("\n")}${note}`,
            confirmLabel: dict.common.delete,
            danger: true,
          }));
        if (!ok) {
          setBusy(false);
          return;
        }
      } catch (err) {
        onError(err);
        setBusy(false);
        return;
      }
    }
    try {
      await onCleanup({
        wcPath,
        removeUnversioned,
        removeIgnored,
        vacuumPristines,
        includeExternals,
      });
      onClose();
    } catch {
      // Handled by caller
    } finally {
      setBusy(false);
    }
  };

  const handleUpgrade = async () => {
    if (busy || alreadyNoPristine) return;
    const targetVersion = alreadyFormat32 ? "1.15" : compatVersion || null;
    if ((effectiveNoPristine || is115OrNewer(targetVersion ?? "")) && !supports115) {
      return;
    }

    const confirmMessage = alreadyFormat32
      ? dict.modals.cleanup.confirmEnableNoPristineMsg
      : effectiveNoPristine
      ? dict.modals.cleanup.confirmUpgradeMsg
      : fmt(dict.modals.cleanup.confirmUpgradeFormatOnlyMsg, {
          version: targetVersion || "1.15",
        });

    const ok = await confirmDialog({
      title: dict.modals.cleanup.confirmUpgradeTitle,
      message: confirmMessage,
      confirmLabel: alreadyFormat32
        ? dict.modals.cleanup.runEnableNoPristine
        : dict.modals.cleanup.runUpgrade,
    });
    if (!ok) return;

    setBusy(true);
    try {
      await onUpgrade(targetVersion, effectiveNoPristine);
      onClose();
    } catch {
      // Handled by caller
    } finally {
      setBusy(false);
    }
  };

  const upgradeDisabled =
    busy ||
    alreadyNoPristine ||
    (!supports115 && (alreadyFormat32 || is115OrNewer(compatVersion)));

  return (
    <div className="modal-backdrop" onClick={() => !busy && onClose()}>
      <div className="modal-dialog" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2>{dict.modals.cleanup.title}</h2>
          <button className="mini-icon-btn" disabled={busy} onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        {busy && <ModalProgressStrip label={loadingLabel} detail={liveDetail} />}

        <div className="modal-body">
          <div className="segmented" style={{ alignSelf: "flex-start" }}>
            <button
              className={`seg-btn ${tab === "cleanup" ? "active" : ""}`}
              disabled={busy}
              onClick={() => setTab("cleanup")}
            >
              {dict.modals.cleanup.cleanupTab}
            </button>
            <button
              className={`seg-btn ${tab === "upgrade" ? "active" : ""}`}
              disabled={busy}
              onClick={() => setTab("upgrade")}
            >
              {dict.modals.cleanup.upgradeTab}
            </button>
          </div>

          {tab === "cleanup" ? (
            <>
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={vacuumPristines}
                  disabled={busy}
                  onChange={(e) => setVacuumPristines(e.target.checked)}
                />
                {dict.modals.cleanup.vacuumPristines}
              </label>
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={includeExternals}
                  disabled={busy}
                  onChange={(e) => setIncludeExternals(e.target.checked)}
                />
                {dict.modals.cleanup.includeExternals}
              </label>
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={removeUnversioned}
                  disabled={busy}
                  onChange={(e) => setRemoveUnversioned(e.target.checked)}
                />
                {dict.modals.cleanup.removeUnversioned}
              </label>
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={removeIgnored}
                  disabled={busy}
                  onChange={(e) => setRemoveIgnored(e.target.checked)}
                />
                {dict.modals.cleanup.removeIgnored}
              </label>
            </>
          ) : (
            <div className="svn115-box">
              <div className="svn115-box-title">
                <Database size={14} />
                <span>{dict.modals.cleanup.upgradeTab}</span>
                {currentFormat != null && (
                  <span className="st-badge st-incoming">F{currentFormat}</span>
                )}
                {storePristine === false && (
                  <span
                    className="st-badge"
                    style={{
                      background: "var(--status-svn115-bg)",
                      color: "var(--status-svn115)",
                    }}
                  >
                    {dict.info.storePristineNo}
                  </span>
                )}
                {storePristine === true && (
                  <span className="st-badge st-unversioned">
                    {dict.info.storePristineYes}
                  </span>
                )}
              </div>

              {alreadyNoPristine ? (
                <div
                  style={{
                    display: "flex",
                    alignItems: "flex-start",
                    gap: 8,
                    padding: "10px 12px",
                    borderRadius: 8,
                    background: "var(--status-added-bg, rgba(16, 185, 129, 0.1))",
                    color: "var(--text-primary)",
                    fontSize: 12.5,
                    lineHeight: 1.5,
                  }}
                >
                  <CheckCircle2
                    size={16}
                    style={{ flexShrink: 0, marginTop: 1, color: "var(--status-added)" }}
                  />
                  <span>{dict.modals.cleanup.alreadyNoPristine}</span>
                </div>
              ) : alreadyFormat32 ? (
                <>
                  <span className="form-hint">
                    {dict.modals.cleanup.alreadyFormat32Cached}
                  </span>
                  <div
                    style={{
                      display: "flex",
                      alignItems: "flex-start",
                      gap: 8,
                      padding: "9px 11px",
                      borderRadius: 8,
                      background: "var(--status-svn115-bg)",
                      color: "var(--text-primary)",
                      fontSize: 12,
                      lineHeight: 1.5,
                    }}
                  >
                    <Sparkles
                      size={15}
                      style={{ flexShrink: 0, marginTop: 1, color: "var(--status-svn115)" }}
                    />
                    <span>{dict.modals.cleanup.enableNoPristineHint}</span>
                  </div>
                </>
              ) : (
                <>
                  <span className="form-hint">{dict.modals.cleanup.upgradeDesc}</span>
                  <div className="form-field">
                    <label className="form-label">{dict.modals.checkout.compatLabel}</label>
                    <select
                      className="select"
                      value={compatVersion}
                      disabled={busy || (svnVersion ? !svnVersion.supportsCompatibleVersion : false)}
                      onChange={(e) => {
                        const next = e.target.value;
                        setCompatVersion(next);
                        if (!is115OrNewer(next)) {
                          setEnableNoPristine(false);
                        } else {
                          setEnableNoPristine(true);
                        }
                      }}
                    >
                      {Array.from(
                        new Set([...(svnVersion?.supportedCompatibleVersions ?? []), "1.15", "1.14", "1.8"])
                      )
                        .sort((a, b) => {
                          const [am, an] = a.split(".").map(Number);
                          const [bm, bn] = b.split(".").map(Number);
                          return bm !== am ? bm - am : bn - an;
                        })
                        .map((v) => (
                          <option key={v} value={v}>
                            {v === "1.15"
                              ? dict.modals.checkout.compat115
                              : v === "1.14"
                              ? dict.modals.checkout.compat114
                              : v === "1.8"
                              ? dict.modals.checkout.compat18
                              : `${v} (auto-detected)`}
                          </option>
                        ))}
                    </select>
                  </div>

                  <label className="checkbox-row" style={{ alignItems: "flex-start" }}>
                    <input
                      type="checkbox"
                      style={{ marginTop: 3 }}
                      checked={effectiveNoPristine}
                      disabled={busy || !canEnableNoPristineForTarget}
                      onChange={(e) => setEnableNoPristine(e.target.checked)}
                    />
                    <span style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                      <span style={{ fontWeight: 500 }}>
                        {dict.modals.cleanup.enableNoPristine}
                      </span>
                      <span className="form-hint" style={{ margin: 0 }}>
                        {dict.modals.cleanup.enableNoPristineHint}
                      </span>
                    </span>
                  </label>
                </>
              )}

              {!supports115 && !alreadyNoPristine && (
                <div
                  style={{
                    display: "flex",
                    alignItems: "flex-start",
                    gap: 8,
                    padding: "8px 10px",
                    borderRadius: 8,
                    background: "rgba(239, 68, 68, 0.1)",
                    color: "var(--danger, #ef4444)",
                    fontSize: 12,
                    lineHeight: 1.45,
                  }}
                >
                  <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 1 }} />
                  <span>{dict.modals.cleanup.svn115RequiredHint}</span>
                </div>
              )}

              {!alreadyNoPristine && (effectiveNoPristine || is115OrNewer(compatVersion)) && (
                <div
                  style={{
                    display: "flex",
                    alignItems: "flex-start",
                    gap: 8,
                    padding: "8px 10px",
                    borderRadius: 8,
                    background: "rgba(245, 158, 11, 0.1)",
                    color: "var(--text-secondary)",
                    fontSize: 12,
                    lineHeight: 1.5,
                  }}
                >
                  <AlertTriangle
                    size={15}
                    style={{ flexShrink: 0, marginTop: 1, color: "#d97706" }}
                  />
                  <span>{dict.modals.cleanup.upgradeWarning}</span>
                </div>
              )}
            </div>
          )}
        </div>

        <div className="modal-footer">
          <button className="btn" disabled={busy} onClick={onClose}>
            {dict.common.cancel}
          </button>
          {tab === "cleanup" ? (
            <button
              className="btn primary"
              disabled={busy}
              onClick={() => void handleCleanup()}
            >
              {busy && <Spinner size={13} />}
              <span>{busy ? dict.loading.cleaning : dict.modals.cleanup.runCleanup}</span>
            </button>
          ) : (
            <button
              className="btn primary"
              disabled={upgradeDisabled}
              onClick={() => void handleUpgrade()}
            >
              {busy && <Spinner size={13} />}
              <span>
                {busy
                  ? dict.loading.upgrading
                  : alreadyFormat32 && !alreadyNoPristine
                  ? dict.modals.cleanup.runEnableNoPristine
                  : dict.modals.cleanup.runUpgrade}
              </span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
