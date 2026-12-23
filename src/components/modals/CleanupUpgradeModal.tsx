import { useState } from "react";
import { Database, X } from "lucide-react";
import type { I18nDict } from "../../i18n/zh";
import type { CleanupOptions, SvnVersionInfo } from "../../types/svn";
import { ModalProgressStrip, Spinner } from "../LoadingUI";

interface CleanupUpgradeModalProps {
  dict: I18nDict;
  wcPath: string;
  initialTab?: "cleanup" | "upgrade";
  svnVersion: SvnVersionInfo | null;
  currentFormat?: number | null;
  liveDetail?: string | null;
  onCleanup: (opts: CleanupOptions) => Promise<void>;
  onUpgrade: (compatibleVersion: string | null) => Promise<void>;
  onClose: () => void;
}

export function CleanupUpgradeModal({
  dict,
  wcPath,
  initialTab = "cleanup",
  svnVersion,
  currentFormat,
  liveDetail,
  onCleanup,
  onUpgrade,
  onClose,
}: CleanupUpgradeModalProps) {
  const [tab, setTab] = useState<"cleanup" | "upgrade">(initialTab);
  const [removeUnversioned, setRemoveUnversioned] = useState(false);
  const [removeIgnored, setRemoveIgnored] = useState(false);
  const [vacuumPristines, setVacuumPristines] = useState(true);
  const [includeExternals, setIncludeExternals] = useState(false);
  const [compatVersion, setCompatVersion] = useState("1.15");
  const [busy, setBusy] = useState(false);

  const loadingLabel = tab === "cleanup" ? dict.loading.cleaning : dict.loading.upgrading;

  const handleCleanup = async () => {
    if (busy) return;
    setBusy(true);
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
    if (busy) return;
    setBusy(true);
    try {
      await onUpgrade(compatVersion || null);
      onClose();
    } catch {
      // Handled by caller
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={() => !busy && onClose()}>
      <div className="modal-dialog" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2>{dict.modals.cleanup.title}</h2>
          <button className="mini-icon-btn" disabled={busy} onClick={onClose}><X size={16} /></button>
        </div>

        {busy && <ModalProgressStrip label={loadingLabel} detail={liveDetail} />}

        <div className="modal-body">
          <div className="segmented" style={{ alignSelf: "flex-start" }}>
            <button className={`seg-btn ${tab === "cleanup" ? "active" : ""}`} disabled={busy} onClick={() => setTab("cleanup")}>
              {dict.modals.cleanup.cleanupTab}
            </button>
            <button className={`seg-btn ${tab === "upgrade" ? "active" : ""}`} disabled={busy} onClick={() => setTab("upgrade")}>
              {dict.modals.cleanup.upgradeTab}
            </button>
          </div>

          {tab === "cleanup" ? (
            <>
              <label className="checkbox-row">
                <input type="checkbox" checked={vacuumPristines} disabled={busy} onChange={(e) => setVacuumPristines(e.target.checked)} />
                {dict.modals.cleanup.vacuumPristines}
              </label>
              <label className="checkbox-row">
                <input type="checkbox" checked={includeExternals} disabled={busy} onChange={(e) => setIncludeExternals(e.target.checked)} />
                {dict.modals.cleanup.includeExternals}
              </label>
              <label className="checkbox-row">
                <input type="checkbox" checked={removeUnversioned} disabled={busy} onChange={(e) => setRemoveUnversioned(e.target.checked)} />
                {dict.modals.cleanup.removeUnversioned}
              </label>
              <label className="checkbox-row">
                <input type="checkbox" checked={removeIgnored} disabled={busy} onChange={(e) => setRemoveIgnored(e.target.checked)} />
                {dict.modals.cleanup.removeIgnored}
              </label>
            </>
          ) : (
            <div className="svn115-box">
              <div className="svn115-box-title">
                <Database size={14} />
                <span>{dict.modals.cleanup.upgradeTab}</span>
                {currentFormat != null && <span className="st-badge st-incoming">F{currentFormat}</span>}
              </div>
              <span className="form-hint">{dict.modals.cleanup.upgradeDesc}</span>
              <div className="form-field">
                <label className="form-label">{dict.modals.checkout.compatLabel}</label>
                <select
                  className="select"
                  value={compatVersion}
                  disabled={busy || (svnVersion ? !svnVersion.supportsCompatibleVersion : false)}
                  onChange={(e) => setCompatVersion(e.target.value)}
                >
                  {Array.from(new Set([...(svnVersion?.supportedCompatibleVersions ?? []), "1.15", "1.14", "1.8"]))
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
            </div>
          )}
        </div>

        <div className="modal-footer">
          <button className="btn" disabled={busy} onClick={onClose}>{dict.common.cancel}</button>
          {tab === "cleanup" ? (
            <button className="btn primary" disabled={busy} onClick={() => void handleCleanup()}>
              {busy && <Spinner size={13} />}
              <span>{busy ? dict.loading.cleaning : dict.modals.cleanup.runCleanup}</span>
            </button>
          ) : (
            <button className="btn primary" disabled={busy} onClick={() => void handleUpgrade()}>
              {busy && <Spinner size={13} />}
              <span>{busy ? dict.loading.upgrading : dict.modals.cleanup.runUpgrade}</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
