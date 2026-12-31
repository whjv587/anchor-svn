import { fmt } from "../../i18n";
import { useEffect, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { AlertCircle, CheckCircle2, FolderOpen, RotateCcw, X } from "lucide-react";
import type { I18nDict } from "../../i18n/zh";
import type { AppSettings, SavedLogin, SvnVersionInfo } from "../../types/svn";
import { api, formatErrorMessage } from "../../lib/tauri";
import { Spinner } from "../LoadingUI";

interface SettingsModalProps {
  dict: I18nDict;
  settings: AppSettings;
  svnVersion: SvnVersionInfo | null;
  onSave: (settings: AppSettings) => Promise<void>;
  onClose: () => void;
}

export function SettingsModal({ dict, settings, svnVersion, onSave, onClose }: SettingsModalProps) {
  const [draft, setDraft] = useState<AppSettings>({ ...settings });
  const [engineMode, setEngineMode] = useState<"bundled" | "custom">(
    settings.svnBinaryPath && settings.svnBinaryPath.trim() ? "custom" : "bundled"
  );
  const [probed, setProbed] = useState<SvnVersionInfo | null>(svnVersion);
  const [probeError, setProbeError] = useState<string | null>(null);
  const [probing, setProbing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [detected, setDetected] = useState<SvnVersionInfo[]>([]);
  const [savedLogins, setSavedLogins] = useState<SavedLogin[]>([]);

  useEffect(() => {
    void api.listSavedLogins().then(setSavedLogins).catch(() => setSavedLogins([]));
  }, []);

  const probe = async (mode: "bundled" | "custom", pathValue: string | null) => {
    setProbeError(null);
    const trimmed = pathValue?.trim() || "";
    if (mode === "custom" && !trimmed) {
      setProbed(null);
      setProbeError(dict.modals.settings.invalidCustomPath);
      return;
    }
    setProbing(true);
    try {
      const info = await api.probeSvnBinary(mode === "custom" ? trimmed : null);
      setProbed(info);
    } catch (err) {
      setProbed(null);
      setProbeError(formatErrorMessage(err) || dict.modals.settings.invalidCustomPath);
    } finally {
      setProbing(false);
    }
  };

  useEffect(() => {
    void api.listDetectedSvnBinaries().then(setDetected).catch(() => {});
  }, []);

  const switchMode = (nextMode: "bundled" | "custom") => {
    setEngineMode(nextMode);
    if (nextMode === "bundled") {
      setDraft((prev) => ({ ...prev, svnBinaryPath: null }));
      void probe("bundled", null);
    } else {
      const initialPath = draft.svnBinaryPath || "";
      if (initialPath.trim()) {
        void probe("custom", initialPath);
      } else {
        setProbed(null);
        setProbeError(null);
      }
    }
  };

  const pickBinaryFile = async () => {
    const selected = await open({ directory: false, multiple: false });
    if (typeof selected === "string" && selected.trim()) {
      setEngineMode("custom");
      setDraft((prev) => ({ ...prev, svnBinaryPath: selected }));
      await probe("custom", selected);
    }
  };

  const sourceLabel = (src: SvnVersionInfo["source"]) => {
    if (src === "bundled") return dict.modals.settings.sourceBundled;
    if (src === "custom") return dict.modals.settings.sourceCustom;
    return dict.modals.settings.sourceSystem;
  };

  const compatChoices = Array.from(
    new Set([
      ...(probed?.supportedCompatibleVersions ?? []),
      "1.15",
      "1.14",
      "1.8",
    ])
  ).sort((a, b) => {
    const [am, an] = a.split(".").map(Number);
    const [bm, bn] = b.split(".").map(Number);
    return bm !== am ? bm - am : bn - an;
  });

  const canSave =
    engineMode === "bundled" ||
    (Boolean(draft.svnBinaryPath?.trim()) && Boolean(probed) && !probeError && !probing);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-dialog wide" onClick={(e) => e.stopPropagation()}>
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
            <label className="form-label">{dict.modals.settings.svnEngineTitle}</label>
            <div className="segmented" style={{ alignSelf: "flex-start" }}>
              <button
                className={`seg-btn ${engineMode === "bundled" ? "active" : ""}`}
                onClick={() => switchMode("bundled")}
              >
                {dict.modals.settings.modeBundled}
              </button>
              <button
                className={`seg-btn ${engineMode === "custom" ? "active" : ""}`}
                onClick={() => switchMode("custom")}
              >
                {dict.modals.settings.modeCustom}
              </button>
            </div>
          </div>

          {engineMode === "custom" && (
            <div className="form-field">
              <label className="form-label">{dict.modals.settings.svnPath}</label>
              <div className="form-row">
                <input
                  className="input mono"
                  style={{ flex: 1 }}
                  placeholder="/opt/homebrew/bin/svn"
                  value={draft.svnBinaryPath ?? ""}
                  onChange={(e) => {
                    const val = e.target.value || null;
                    setDraft({ ...draft, svnBinaryPath: val });
                    setProbeError(null);
                  }}
                />
                <button className="btn" onClick={() => void pickBinaryFile()}>
                  <FolderOpen size={13} />
                  {dict.modals.settings.pickBinary}
                </button>
                <button
                  className="btn"
                  disabled={probing || saving}
                  onClick={() => void probe("custom", draft.svnBinaryPath ?? null)}
                >
                  {probing && <Spinner size={12} />}
                  <span>{probing ? dict.loading.probingSvn : dict.modals.settings.testProbe}</span>
                </button>
                <button
                  className="btn ghost"
                  disabled={probing || saving}
                  onClick={() => switchMode("bundled")}
                  title={dict.modals.settings.resetBundled}
                >
                  <RotateCcw size={13} />
                </button>
              </div>
              <span className="form-hint">{dict.modals.settings.svnPathHint}</span>

              {detected.length > 0 && (
                <div style={{ display: "flex", flexDirection: "column", gap: 5, marginTop: 4 }}>
                  <span className="form-hint">{dict.modals.settings.detectedList}</span>
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    {detected.map((item) => (
                      <button
                        key={item.binaryPath}
                        className={`chip ${draft.svnBinaryPath === item.binaryPath ? "active" : ""}`}
                        onClick={() => {
                          if (item.source === "bundled") {
                            switchMode("bundled");
                          } else {
                            setDraft((prev) => ({ ...prev, svnBinaryPath: item.binaryPath }));
                            void probe("custom", item.binaryPath);
                          }
                        }}
                        title={item.binaryPath}
                      >
                        <span className="mono">SVN {item.version}</span>
                        <span style={{ opacity: 0.72 }}>· {sourceLabel(item.source)}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          <div className="svn115-box">
            <div className="svn115-box-title">{dict.modals.settings.diagnostics}</div>
            {probing ? (
              <div className="form-hint" style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                <Spinner size={12} />
                <span>{dict.loading.probingSvn}</span>
              </div>
            ) : probed ? (
              <div style={{ fontSize: 12, display: "flex", flexDirection: "column", gap: 6 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap" }}>
                  <CheckCircle2 size={14} color="var(--status-added)" />
                  <strong className="mono" style={{ color: "var(--status-added)" }}>
                    SVN {probed.version}
                  </strong>
                  <span className="st-badge st-incoming">{sourceLabel(probed.source)}</span>
                  {probed.svnadminPath && (
                    <span className="st-badge st-added">{dict.modals.settings.svnadminLabel}: OK</span>
                  )}
                </div>

                <div className="mono" style={{ color: "var(--text-secondary)", fontSize: 11.3, wordBreak: "break-all" }}>
                  {probed.binaryPath}
                </div>

                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  <span className={`st-badge ${probed.supports115 ? "st-added" : "st-modified"}`}>
                    1.15+: {probed.supports115 ? "OK" : "NO"}
                  </span>
                  <span className={`st-badge ${probed.supportsStorePristine ? "st-added" : "st-unversioned"}`}>
                    --store-pristine
                  </span>
                  <span className={`st-badge ${probed.supportsCompatibleVersion ? "st-added" : "st-unversioned"}`}>
                    --compatible-version
                  </span>
                </div>

                {probed.supportedWcFormats.length > 0 && (
                  <div style={{ fontSize: 11.5, color: "var(--text-secondary)" }}>
                    <strong>{dict.modals.settings.wcFormatsLabel}:</strong>{" "}
                    <span className="mono">{probed.supportedWcFormats.join(" · ")}</span>
                  </div>
                )}

                {probed.raModules.length > 0 && (
                  <div style={{ fontSize: 11.5, color: "var(--text-secondary)" }}>
                    <strong>{dict.modals.settings.raModulesLabel}:</strong>{" "}
                    <span className="mono">{probed.raModules.join(" · ")}</span>
                  </div>
                )}
              </div>
            ) : (
              <div style={{ display: "flex", alignItems: "center", gap: 6, color: "var(--status-deleted)", fontSize: 12 }}>
                <AlertCircle size={14} />
                <span>{probeError || dict.modals.settings.invalidCustomPath}</span>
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
              {compatChoices.map((v) => (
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

          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={Boolean(draft.diffShowFullFile)}
              onChange={(e) => setDraft({ ...draft, diffShowFullFile: e.target.checked })}
            />
            {dict.modals.settings.diffShowFullFile}
          </label>

          <div className="form-field">
            <label className="form-label">{dict.modals.settings.remoteCheck}</label>
            <select
              className="select"
              value={draft.remoteCheckMinutes ?? 0}
              onChange={(e) => setDraft({ ...draft, remoteCheckMinutes: Number(e.target.value) })}
            >
              <option value={0}>{dict.modals.settings.remoteCheckOff}</option>
              {[5, 15, 30, 60].map((n) => (
                <option key={n} value={n}>
                  {fmt(dict.modals.settings.remoteCheckEvery, { count: n })}
                </option>
              ))}
            </select>
          </div>

          <div className="form-field">
            <label className="form-label">{dict.modals.settings.savedLogins}</label>
            <div className="form-hint">{dict.modals.settings.savedLoginsHint}</div>
            {savedLogins.length === 0 ? (
              <div className="form-hint">{dict.modals.settings.savedLoginsEmpty}</div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                {savedLogins.map((item) => (
                  <div key={item.scope} style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <span className="mono" style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}>
                      {item.label} · {item.username}
                    </span>
                    <button
                      className="btn sm"
                      onClick={async () => {
                        await api.forgetSavedLogin(item.scope);
                        setSavedLogins(await api.listSavedLogins());
                      }}
                    >
                      {dict.modals.settings.forgetLogin}
                    </button>
                  </div>
                ))}
                <button
                  className="btn sm"
                  onClick={async () => {
                    await api.forgetAllSavedLogins();
                    setSavedLogins([]);
                  }}
                >
                  {dict.modals.settings.forgetAllLogins}
                </button>
              </div>
            )}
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
          <button className="btn" disabled={saving} onClick={onClose}>{dict.common.cancel}</button>
          <button
            className="btn primary"
            disabled={!canSave || saving}
            onClick={async () => {
              if (saving) return;
              setSaving(true);
              try {
                const payload: AppSettings = {
                  ...draft,
                  svnBinaryPath: engineMode === "custom" ? draft.svnBinaryPath?.trim() || null : null,
                };
                await onSave(payload);
                onClose();
              } finally {
                setSaving(false);
              }
            }}
          >
            {saving && <Spinner size={13} />}
            <span>{saving ? dict.loading.saving : dict.common.save}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
