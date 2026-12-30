import { useState } from "react";
import { X } from "lucide-react";
import type { I18nDict } from "../../i18n/zh";
import { ModalProgressStrip, Spinner } from "../LoadingUI";
import { fmt } from "../../i18n";
import { BranchPicker } from "../BranchPicker";
import { RevisionPicker } from "../RevisionPicker";

interface SwitchRelocateModalProps {
  dict: I18nDict;
  mode: "switch" | "relocate";
  currentUrl: string;
  repoRoot: string;
  modifiedCount: number;
  liveDetail?: string | null;
  onCancelTask?: () => void;
  onSwitch: (url: string, revision: string | null, ignoreAncestry: boolean) => Promise<void>;
  onRelocate: (fromUrl: string, toUrl: string) => Promise<void>;
  onClose: () => void;
}

export function SwitchRelocateModal({
  dict,
  mode,
  currentUrl,
  repoRoot,
  modifiedCount,
  liveDetail,
  onCancelTask,
  onSwitch,
  onRelocate,
  onClose,
}: SwitchRelocateModalProps) {
  const [toUrl, setToUrl] = useState(mode === "switch" ? currentUrl : repoRoot);
  const [fromUrl, setFromUrl] = useState(repoRoot);
  const [revision, setRevision] = useState("HEAD");
  const [ignoreAncestry, setIgnoreAncestry] = useState(false);
  const [busy, setBusy] = useState(false);

  const loadingLabel = mode === "switch" ? dict.loading.switching : dict.loading.relocating;

  const handleSubmit = async () => {
    if (busy || !toUrl.trim()) return;
    setBusy(true);
    try {
      if (mode === "switch") {
        await onSwitch(toUrl.trim(), revision.trim() || null, ignoreAncestry);
      } else {
        await onRelocate(fromUrl.trim(), toUrl.trim());
      }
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
          <h2>
            {mode === "switch"
              ? dict.modals.switchRelocate.switchTitle
              : dict.modals.switchRelocate.relocateTitle}
          </h2>
          <button className="mini-icon-btn" disabled={busy} onClick={onClose}><X size={16} /></button>
        </div>

        {busy && (
          <ModalProgressStrip
            label={loadingLabel}
            detail={liveDetail}
            cancelLabel={dict.activity.cancel}
            onCancel={mode === "switch" ? onCancelTask : undefined}
          />
        )}

        <div className="modal-body">
          {mode === "relocate" && (
            <div className="form-field">
              <label className="form-label">{dict.modals.switchRelocate.fromUrl}</label>
              <input className="input mono" value={fromUrl} disabled={busy} onChange={(e) => setFromUrl(e.target.value)} />
            </div>
          )}

          <div className="form-field">
            <label className="form-label">{dict.modals.switchRelocate.toUrl}</label>
            {mode === "switch" && (
              <BranchPicker
                dict={dict}
                value={toUrl}
                onChange={setToUrl}
                currentUrl={currentUrl}
                repoRoot={repoRoot}
                disabled={busy}
                ariaLabel={dict.modals.switchRelocate.toUrl}
              />
            )}
            <input className="input mono" value={toUrl} disabled={busy} onChange={(e) => setToUrl(e.target.value)} autoFocus />
          </div>

          {mode === "switch" && modifiedCount > 0 && (
            <div className="alert-box">
              {fmt(dict.modals.switchRelocate.modified, { count: modifiedCount })}
            </div>
          )}

          {mode === "switch" && (
            <>
              <div className="form-field">
                <label className="form-label">{dict.common.revision}</label>
                <RevisionPicker
                  dict={dict}
                  value={revision}
                  onChange={setRevision}
                  target={toUrl.trim() || currentUrl}
                  presets={["HEAD"]}
                  format="numeric"
                  placeholder="HEAD"
                  disabled={busy}
                />
              </div>
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={ignoreAncestry}
                  disabled={busy}
                  onChange={(e) => setIgnoreAncestry(e.target.checked)}
                />
                {dict.modals.switchRelocate.ignoreAncestry}
              </label>
            </>
          )}
        </div>

        <div className="modal-footer">
          <button className="btn" disabled={busy} onClick={onClose}>{dict.common.cancel}</button>
          <button className="btn primary" disabled={busy || !toUrl.trim()} onClick={() => void handleSubmit()}>
            {busy && <Spinner size={13} />}
            <span>
              {busy
                ? loadingLabel
                : mode === "switch"
                ? dict.modals.switchRelocate.submitSwitch
                : dict.modals.switchRelocate.submitRelocate}
            </span>
          </button>
        </div>
      </div>
    </div>
  );
}
