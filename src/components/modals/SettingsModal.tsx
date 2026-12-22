import { useState } from "react";
import { CheckCircle2, AlertCircle, X } from "lucide-react";
import type { I18nDict } from "../../i18n/zh";
import type { AppSettings, SvnVersionInfo } from "../../types/svn";
import { api } from "../../lib/tauri";

interface SettingsModalProps {
  dict: I18nDict;
  settings: AppSettings;
  svnVersion: SvnVersionInfo | null;
  onSave: (settings: AppSettings) => Promise<void>;
  onClose: () => void;
}

export function SettingsModal({ dict, settings, svnVersion, onSave, onClose }: SettingsModalProps) {
  const [draft, setDraft] = useState<AppSettings>({ ...settings });
  const [probed, setProbed] = useState<SvnVersionInfo | null>(svnVersion);
  const [probeError, setProbeError] = useState<string | null>(null);

  const probe = async () => {
    setProbeError(null);
    try {
      const info = await api.getSvnVersion(draft.svnBinaryPath?.trim() || null);
      setProbed(info);
    } catch (err) {
      setProbed(null);
      setProbeError(err instanceof Error ? err.message : JSON.stringify(err));
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-dialog" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2>{dict.modals.settings.title}</h2>
          <button className="mini-icon-btn" onClick={onClose}><X size={16} /></button>
        </div>

        <div className="modal-body">
          <div className="form-grid-2">
            <div className="form-field">
              <label className="form-label">{dict.modals.settings.language}</label>
              <select
                className="select"
                value={draft.language}
                onChange={(e) => setDraft({ ...draft, language: e.target.value as "zh" | "en" })}
              >
                <option value="zh">简体中文</option>
                <option value="en">English</option>
              </select>
            </div>
            <div className="form-field">
              <label className="form-label">{dict.modals.settings.theme}</label>
              <select
                className="select"
                value={draft.theme}
                onChange={(e) => setDraft({ ...draft, theme: e.target.value as "system" | "light" | "dark" })}
              >
                <option value="system">{dict.modals.settings.themeSystem}</option>
                <option value="light">{dict.modals.settings.themeLight}</option>
                <option value="dark">{dict.modals.settings.themeDark}</option>
              </select>
            </div>
          </div>

          <div className="form-field">
            <label className="form-label">{dict.modals.settings.svnPath}</label>
            <div className="form-row">
              <input
                className="input mono"
                style={{ flex: 1 }}
                placeholder="/opt/homebrew/bin/svn"
                value={draft.svnBinaryPath ?? ""}
                onChange={(e) => setDraft({ ...draft, svnBinaryPath: e.target.value || null })}
              />
              <button className="btn" onClick={() => void probe()}>
                {dict.common.refresh}
              </button>
            </div>
            <span className="form-hint">{dict.modals.settings.svnPathHint}</span>
          </div>

          <div className="svn115-box">
            <div className="svn115-box-title">{dict.modals.settings.diagnostics}</div>
            {probed ? (
              <div style={{ fontSize: 12, display: "flex", flexDirection: "column", gap: 4 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 6, color: "var(--status-added)" }}>
                  <CheckCircle2 size={14} />
                  <strong className="mono">SVN {probed.version}</strong>
                </div>
                <div className="mono" style={{ color: "var(--text-secondary)", fontSize: 11.3 }}>
                  {probed.binaryPath}
                </div>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 3 }}>
                  <span className={`st-badge ${probed.supports115 ? "st-added" : "st-modified"}`}>
                    1.15: {probed.supports115 ? "OK" : "NO"}
                  </span>
                  <span className={`st-badge ${probed.supportsStorePristine ? "st-added" : "st-unversioned"}`}>
                    --store-pristine
                  </span>
                  <span className={`st-badge ${probed.supportsCompatibleVersion ? "st-added" : "st-unversioned"}`}>
                    --compatible-version
                  </span>
                </div>
              </div>
            ) : (
              <div style={{ display: "flex", alignItems: "center", gap: 6, color: "var(--status-deleted)", fontSize: 12 }}>
                <AlertCircle size={14} />
                <span>{probeError || dict.sidebar.svnMissing}</span>
              </div>
            )}
          </div>

          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={draft.defaultStorePristine === false}
              onChange={(e) => setDraft({ ...draft, defaultStorePristine: e.target.checked ? false : null })}
            />
            {dict.modals.settings.defaultPristine}
          </label>

          <div className="form-field">
            <label className="form-label">{dict.modals.settings.defaultCompat}</label>
            <select
              className="select"
              value={draft.defaultCompatibleVersion ?? ""}
              onChange={(e) => setDraft({ ...draft, defaultCompatibleVersion: e.target.value || null })}
            >
              <option value="">{dict.modals.checkout.compatDefault}</option>
              <option value="1.15">{dict.modals.checkout.compat115}</option>
              <option value="1.14">{dict.modals.checkout.compat114}</option>
              <option value="1.8">{dict.modals.checkout.compat18}</option>
            </select>
          </div>

          <div className="form-field">
            <label className="form-label">{dict.modals.settings.externalEditor}</label>
            <input
              className="input mono"
              placeholder="code"
              value={draft.externalEditor ?? ""}
              onChange={(e) => setDraft({ ...draft, externalEditor: e.target.value || null })}
            />
          </div>
        </div>

        <div className="modal-footer">
          <button className="btn" onClick={onClose}>{dict.common.cancel}</button>
          <button
            className="btn primary"
            onClick={async () => {
              await onSave(draft);
              onClose();
            }}
          >
            {dict.common.save}
          </button>
        </div>
      </div>
    </div>
  );
}
