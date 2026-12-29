import { useState } from "react";
import { open, save } from "@tauri-apps/plugin-dialog";
import { FolderOpen, X } from "lucide-react";
import type { I18nDict } from "../../i18n/zh";
import { ModalProgressStrip, Spinner } from "../LoadingUI";
import { RevisionPicker } from "../RevisionPicker";

interface PatchExportModalProps {
  dict: I18nDict;
  mode: "create-patch" | "apply-patch" | "export";
  defaultSource?: string;
  defaultRevision?: string;
  liveDetail?: string | null;
  onCancelTask?: () => void;
  onCreatePatch?: (outputFile: string) => Promise<void>;
  onApplyPatch?: (patchFile: string, dryRun: boolean) => Promise<void>;
  onExport?: (src: string, dst: string, rev: string | null, force: boolean) => Promise<void>;
  onClose: () => void;
}

export function PatchExportModal({
  dict,
  mode,
  defaultSource = "",
  defaultRevision = "HEAD",
  liveDetail,
  onCancelTask,
  onCreatePatch,
  onApplyPatch,
  onExport,
  onClose,
}: PatchExportModalProps) {
  const [src, setSrc] = useState(defaultSource);
  const [pathVal, setPathVal] = useState("");
  const [revision, setRevision] = useState(defaultRevision);
  const [dryRun, setDryRun] = useState(false);
  const [force, setForce] = useState(true);
  const [busy, setBusy] = useState(false);

  const loadingLabel =
    mode === "create-patch"
      ? dict.loading.creatingPatch
      : mode === "apply-patch"
      ? dict.loading.applyingPatch
      : dict.loading.exporting;

  const pick = async () => {
    if (busy) return;
    if (mode === "create-patch") {
      const p = await save({ defaultPath: "changes.patch", filters: [{ name: "Patch", extensions: ["patch", "diff"] }] });
      if (p) setPathVal(p);
    } else if (mode === "apply-patch") {
      const p = await open({ multiple: false, filters: [{ name: "Patch", extensions: ["patch", "diff"] }] });
      if (typeof p === "string") setPathVal(p);
    } else {
      const p = await open({ directory: true, multiple: false });
      if (typeof p === "string") setPathVal(p);
    }
  };

  const handleSubmit = async () => {
    if (busy || !pathVal.trim()) return;
    setBusy(true);
    try {
      if (mode === "create-patch" && onCreatePatch) {
        await onCreatePatch(pathVal.trim());
      } else if (mode === "apply-patch" && onApplyPatch) {
        await onApplyPatch(pathVal.trim(), dryRun);
      } else if (mode === "export" && onExport) {
        await onExport(src.trim(), pathVal.trim(), revision.trim() || null, force);
      }
      onClose();
    } catch {
      // Handled by caller
    } finally {
      setBusy(false);
    }
  };

  const title =
    mode === "create-patch"
      ? dict.modals.patchExport.createPatchTitle
      : mode === "apply-patch"
      ? dict.modals.patchExport.applyPatchTitle
      : dict.modals.patchExport.exportTitle;

  return (
    <div className="modal-backdrop" onClick={() => !busy && onClose()}>
      <div className="modal-dialog" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2>{title}</h2>
          <button className="mini-icon-btn" disabled={busy} onClick={onClose}><X size={16} /></button>
        </div>

        {busy && (
          <ModalProgressStrip
            label={loadingLabel}
            detail={liveDetail}
            cancelLabel={dict.activity.cancel}
            onCancel={mode === "export" ? onCancelTask : undefined}
          />
        )}

        <div className="modal-body">
          {mode === "export" && (
            <>
              <div className="form-field">
                <label className="form-label">{dict.modals.branchTag.source}</label>
                <input className="input mono" value={src} disabled={busy} onChange={(e) => setSrc(e.target.value)} />
              </div>
              <div className="form-field">
                <label className="form-label">{dict.common.revision}</label>
                <RevisionPicker
                  dict={dict}
                  value={revision}
                  onChange={setRevision}
                  target={src.trim()}
                  presets={src.includes("://") ? ["HEAD"] : ["HEAD", "BASE", "WORKING"]}
                  format="numeric"
                  placeholder="HEAD"
                  disabled={busy}
                />
              </div>
            </>
          )}

          <div className="form-field">
            <label className="form-label">
              {mode === "create-patch"
                ? dict.modals.patchExport.outputFile
                : mode === "apply-patch"
                ? dict.modals.patchExport.patchFile
                : dict.modals.patchExport.destDir}
            </label>
            <div className="form-row">
              <input className="input mono" style={{ flex: 1 }} value={pathVal} disabled={busy} onChange={(e) => setPathVal(e.target.value)} />
              <button className="btn" disabled={busy} onClick={() => void pick()}>
                <FolderOpen size={14} />
                {dict.common.browse}
              </button>
            </div>
          </div>

          {mode === "apply-patch" && (
            <label className="checkbox-row">
              <input type="checkbox" checked={dryRun} disabled={busy} onChange={(e) => setDryRun(e.target.checked)} />
              {dict.modals.patchExport.dryRun}
            </label>
          )}
          {mode === "export" && (
            <label className="checkbox-row">
              <input type="checkbox" checked={force} disabled={busy} onChange={(e) => setForce(e.target.checked)} />
              {dict.modals.patchExport.force}
            </label>
          )}
        </div>
        <div className="modal-footer">
          <button className="btn" disabled={busy} onClick={onClose}>{dict.common.cancel}</button>
          <button className="btn primary" disabled={busy || !pathVal.trim()} onClick={() => void handleSubmit()}>
            {busy && <Spinner size={13} />}
            <span>{busy ? loadingLabel : dict.common.execute}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
