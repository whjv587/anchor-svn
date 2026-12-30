import { useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { Database, FolderOpen, X } from "lucide-react";
import type { I18nDict } from "../../i18n/zh";
import type { CheckoutOptions, SvnVersionInfo } from "../../types/svn";
import { fmt } from "../../i18n";
import { confirmDialog } from "../../lib/dialog";
import { joinPath, projectName } from "../../lib/format";
import { api } from "../../lib/tauri";
import { ModalProgressStrip, Spinner } from "../LoadingUI";
import { RevisionPicker } from "../RevisionPicker";

interface CheckoutModalProps {
  dict: I18nDict;
  svnVersion: SvnVersionInfo | null;
  initialUrl?: string;
  defaultStorePristine?: boolean | null;
  defaultCompat?: string | null;
  liveDetail?: string | null;
  onCancelTask?: () => void;
  onSubmit: (opts: CheckoutOptions) => Promise<void>;
  onClose: () => void;
}

export function CheckoutModal({
  dict,
  svnVersion,
  initialUrl = "",
  defaultStorePristine,
  defaultCompat,
  liveDetail,
  onCancelTask,
  onSubmit,
  onClose,
}: CheckoutModalProps) {
  const [url, setUrl] = useState(initialUrl);
  const [targetDir, setTargetDir] = useState("");
  const [revision, setRevision] = useState("HEAD");
  const [depth, setDepth] = useState("infinity");
  const [ignoreExternals, setIgnoreExternals] = useState(false);
  const [pristinesOnDemand, setPristinesOnDemand] = useState(defaultStorePristine === false);
  const [compatVersion, setCompatVersion] = useState(defaultCompat ?? "");
  const [submitting, setSubmitting] = useState(false);

  const pickDir = async () => {
    const selected = await open({ directory: true, multiple: false });
    if (typeof selected !== "string") return;
    // A folder that already holds files is most likely the parent for the new project.
    const name = projectName(url);
    setTargetDir(name && (await api.dirHasFiles(selected)) ? joinPath(selected, name) : selected);
  };

  const handleSubmit = async () => {
    if (submitting || !url.trim() || !targetDir.trim()) return;
    if (await api.dirHasFiles(targetDir.trim())) {
      const ok = await confirmDialog({
        title: dict.modals.checkout.notEmptyTitle,
        message: fmt(dict.modals.checkout.notEmpty, { path: targetDir.trim() }),
        confirmLabel: dict.modals.checkout.notEmptyConfirm,
        danger: true,
      });
      if (!ok) return;
    }
    setSubmitting(true);
    try {
      await onSubmit({
        url: url.trim(),
        targetDir: targetDir.trim(),
        revision: revision.trim() || "HEAD",
        depth,
        ignoreExternals,
        storePristine: pristinesOnDemand ? false : true,
        compatibleVersion: pristinesOnDemand ? "1.15" : compatVersion || null,
      });
      onClose();
    } catch {
      // Handled by caller
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={() => !submitting && onClose()}>
      <div className="modal-dialog" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2>{dict.modals.checkout.title}</h2>
          <button className="mini-icon-btn" disabled={submitting} onClick={onClose}><X size={16} /></button>
        </div>

        {submitting && (
          <ModalProgressStrip
            label={dict.loading.checkingOut}
            detail={liveDetail}
            cancelLabel={dict.activity.cancel}
            onCancel={onCancelTask}
          />
        )}

        <div className="modal-body">
          <div className="form-field">
            <label className="form-label">{dict.common.url}</label>
            <input
              className="input mono"
              placeholder="https://svn.example.com/repo/trunk or file:///..."
              value={url}
              disabled={submitting}
              onChange={(e) => setUrl(e.target.value)}
              autoFocus
            />
          </div>

          <div className="form-field">
            <label className="form-label">{dict.modals.checkout.targetDir}</label>
            <div className="form-row">
              <input
                className="input mono"
                style={{ flex: 1 }}
                placeholder="/Users/.../project"
                value={targetDir}
                disabled={submitting}
                onChange={(e) => setTargetDir(e.target.value)}
              />
              <button className="btn" disabled={submitting} onClick={() => void pickDir()}>
                <FolderOpen size={14} />
                {dict.common.browse}
              </button>
            </div>
          </div>

          <div className="form-grid-2">
            <div className="form-field">
              <label className="form-label">{dict.common.revision}</label>
              <RevisionPicker
                dict={dict}
                value={revision}
                onChange={setRevision}
                target={url}
                presets={["HEAD"]}
                format="numeric"
                placeholder="HEAD"
                disabled={submitting}
              />
            </div>
            <div className="form-field">
              <label className="form-label">{dict.modals.checkout.depth}</label>
              <select className="select" value={depth} disabled={submitting} onChange={(e) => setDepth(e.target.value)}>
                <option value="infinity">infinity (完整递归)</option>
                <option value="immediates">immediates (仅直接子项)</option>
                <option value="files">files (仅文件)</option>
                <option value="empty">empty (仅根目录)</option>
              </select>
            </div>
          </div>

          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={ignoreExternals}
              disabled={submitting}
              onChange={(e) => setIgnoreExternals(e.target.checked)}
            />
            {dict.modals.checkout.ignoreExternals}
          </label>

          {/* SVN 1.15 Feature Box */}
          <div className="svn115-box">
            <div className="svn115-box-title">
              <Database size={14} />
              <span>{dict.modals.checkout.svn115Section}</span>
              {svnVersion && !svnVersion.supports115 && (
                <span className="st-badge st-modified">SVN {svnVersion.version}</span>
              )}
            </div>

            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={pristinesOnDemand}
                disabled={submitting || (svnVersion ? !svnVersion.supportsStorePristine : false)}
                onChange={(e) => {
                  setPristinesOnDemand(e.target.checked);
                  if (e.target.checked) setCompatVersion("1.15");
                }}
              />
              <strong>{dict.modals.checkout.storePristineLabel}</strong>
            </label>
            <span className="form-hint">{dict.modals.checkout.storePristineHint}</span>

            <div className="form-field">
              <label className="form-label">{dict.modals.checkout.compatLabel}</label>
              <select
                className="select"
                value={pristinesOnDemand ? (svnVersion?.supportedCompatibleVersions?.[0] || "1.15") : compatVersion}
                disabled={submitting || pristinesOnDemand || (svnVersion ? !svnVersion.supportsCompatibleVersion : false)}
                onChange={(e) => setCompatVersion(e.target.value)}
              >
                <option value="">{dict.modals.checkout.compatDefault}</option>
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
        </div>

        <div className="modal-footer">
          <button className="btn" disabled={submitting} onClick={onClose}>{dict.common.cancel}</button>
          <button
            className="btn primary"
            disabled={submitting || !url.trim() || !targetDir.trim()}
            onClick={() => void handleSubmit()}
          >
            {submitting && <Spinner size={13} />}
            <span>{submitting ? dict.loading.checkingOut : dict.modals.checkout.submit}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
