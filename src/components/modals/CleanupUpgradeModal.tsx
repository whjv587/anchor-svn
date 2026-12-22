import { useState } from "react";
import { Database, X } from "lucide-react";
import type { I18nDict } from "../../i18n/zh";
import type { CleanupOptions, SvnVersionInfo } from "../../types/svn";

interface CleanupUpgradeModalProps {
  dict: I18nDict;
  wcPath: string;
  initialTab?: "cleanup" | "upgrade";
  svnVersion: SvnVersionInfo | null;
  currentFormat?: number | null;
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

  const handleCleanup = async () => {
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
    } finally {
      setBusy(false);
    }
  };

  const handleUpgrade = async () => {
    setBusy(true);
    try {
      await onUpgrade(compatVersion || null);
      onClose();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-dialog" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2>{dict.modals.cleanup.title}</h2>
          <button className="mini-icon-btn" onClick={onClose}><X size={16} /></button>
        </div>

        <div className="modal-body">
          <div className="segmented" style={{ alignSelf: "flex-start" }}>
            <button className={`seg-btn ${tab === "cleanup" ? "active" : ""}`} onClick={() => setTab("cleanup")}>
              {dict.modals.cleanup.cleanupTab}
            </button>
            <button className={`seg-btn ${tab === "upgrade" ? "active" : ""}`} onClick={() => setTab("upgrade")}>
              {dict.modals.cleanup.upgradeTab}
            </button>
          </div>

          {tab === "cleanup" ? (
            <>
              <label className="checkbox-row">
                <input type="checkbox" checked={vacuumPristines} onChange={(e) => setVacuumPristines(e.target.checked)} />
                {dict.modals.cleanup.vacuumPristines}
              </label>
              <label className="checkbox-row">
                <input type="checkbox" checked={includeExternals} onChange={(e) => setIncludeExternals(e.target.checked)} />
                {dict.modals.cleanup.includeExternals}
              </label>
              <label className="checkbox-row">
                <input type="checkbox" checked={removeUnversioned} onChange={(e) => setRemoveUnversioned(e.target.checked)} />
                {dict.modals.cleanup.removeUnversioned}
              </label>
              <label className="checkbox-row">
                <input type="checkbox" checked={removeIgnored} onChange={(e) => setRemoveIgnored(e.target.checked)} />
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
                  disabled={svnVersion ? !svnVersion.supportsCompatibleVersion : false}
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
          <button className="btn" onClick={onClose}>{dict.common.cancel}</button>
          {tab === "cleanup" ? (
            <button className="btn primary" disabled={busy} onClick={() => void handleCleanup()}>
              {dict.modals.cleanup.runCleanup}
            </button>
          ) : (
            <button className="btn primary" disabled={busy} onClick={() => void handleUpgrade()}>
              {dict.modals.cleanup.runUpgrade}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
