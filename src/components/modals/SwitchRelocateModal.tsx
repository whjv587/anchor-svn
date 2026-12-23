import { useState } from "react";
import { X } from "lucide-react";
import type { I18nDict } from "../../i18n/zh";

interface SwitchRelocateModalProps {
  dict: I18nDict;
  mode: "switch" | "relocate";
  currentUrl: string;
  repoRoot: string;
  onSwitch: (url: string, revision: string | null, ignoreAncestry: boolean) => Promise<void>;
  onRelocate: (fromUrl: string, toUrl: string) => Promise<void>;
  onClose: () => void;
}

export function SwitchRelocateModal({
  dict,
  mode,
  currentUrl,
  repoRoot,
  onSwitch,
  onRelocate,
  onClose,
}: SwitchRelocateModalProps) {
  const [toUrl, setToUrl] = useState(mode === "switch" ? currentUrl : repoRoot);
  const [fromUrl, setFromUrl] = useState(repoRoot);
  const [revision, setRevision] = useState("HEAD");
  const [ignoreAncestry, setIgnoreAncestry] = useState(false);
  const [busy, setBusy] = useState(false);

  const handleSubmit = async () => {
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
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-dialog" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2>
            {mode === "switch"
              ? dict.modals.switchRelocate.switchTitle
              : dict.modals.switchRelocate.relocateTitle}
          </h2>
          <button className="mini-icon-btn" onClick={onClose}><X size={16} /></button>
        </div>

        <div className="modal-body">
          {mode === "relocate" && (
            <div className="form-field">
              <label className="form-label">{dict.modals.switchRelocate.fromUrl}</label>
              <input className="input mono" value={fromUrl} onChange={(e) => setFromUrl(e.target.value)} />
            </div>
          )}

          <div className="form-field">
            <label className="form-label">{dict.modals.switchRelocate.toUrl}</label>
            <input className="input mono" value={toUrl} onChange={(e) => setToUrl(e.target.value)} autoFocus />
          </div>

          {mode === "switch" && (
            <>
              <div className="form-field">
                <label className="form-label">{dict.common.revision}</label>
                <input className="input mono" value={revision} onChange={(e) => setRevision(e.target.value)} />
              </div>
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={ignoreAncestry}
                  onChange={(e) => setIgnoreAncestry(e.target.checked)}
                />
                {dict.modals.switchRelocate.ignoreAncestry}
              </label>
            </>
          )}
        </div>

        <div className="modal-footer">
          <button className="btn" onClick={onClose}>{dict.common.cancel}</button>
          <button className="btn primary" disabled={busy || !toUrl.trim()} onClick={() => void handleSubmit()}>
            {mode === "switch"
              ? dict.modals.switchRelocate.submitSwitch
              : dict.modals.switchRelocate.submitRelocate}
          </button>
        </div>
      </div>
    </div>
  );
}
