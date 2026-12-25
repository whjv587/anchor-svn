import { useState } from "react";
import { Columns3, X } from "lucide-react";
import type { I18nDict } from "../../i18n/zh";
import { ModalProgressStrip, Spinner } from "../LoadingUI";

interface ConflictModalProps {
  dict: I18nDict;
  paths: string[];
  onResolve: (accept: string) => Promise<void>;
  onOpenVisualResolver?: () => void;
  onClose: () => void;
}

export function ConflictModal({
  dict,
  paths,
  onResolve,
  onOpenVisualResolver,
  onClose,
}: ConflictModalProps) {
  const [accept, setAccept] = useState("working");
  const [busy, setBusy] = useState(false);

  const options = [
    { key: "working", label: dict.modals.conflict.working },
    { key: "mine-full", label: dict.modals.conflict.mineFull },
    { key: "theirs-full", label: dict.modals.conflict.theirsFull },
    { key: "base", label: dict.modals.conflict.base },
    { key: "mine-conflict", label: dict.modals.conflict.mineConflict },
    { key: "theirs-conflict", label: dict.modals.conflict.theirsConflict },
  ];

  const handleSubmit = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await onResolve(accept);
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
          <h2>{dict.modals.conflict.title}</h2>
          <button className="mini-icon-btn" disabled={busy} onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        {busy && <ModalProgressStrip label={dict.loading.resolving} />}

        <div className="modal-body">
          {onOpenVisualResolver && (
            <button
              type="button"
              className="conflict-visual-entry"
              disabled={busy}
              onClick={onOpenVisualResolver}
            >
              <div className="conflict-visual-entry-icon">
                <Columns3 size={18} />
              </div>
              <div className="conflict-visual-entry-text">
                <strong>{dict.modals.conflict.openVisualResolver}</strong>
                <span>{dict.modals.conflict.openVisualResolverHint}</span>
              </div>
            </button>
          )}

          <div className="form-hint">
            {dict.modals.conflict.desc} ({paths.join(", ")})
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {options.map((opt) => (
              <label
                key={opt.key}
                className="checkbox-row"
                style={{
                  padding: "7px 10px",
                  border: "1px solid var(--border-subtle)",
                  borderRadius: 7,
                }}
              >
                <input
                  type="radio"
                  name="resolve-accept"
                  checked={accept === opt.key}
                  disabled={busy}
                  onChange={() => setAccept(opt.key)}
                />
                <span>{opt.label}</span>
              </label>
            ))}
          </div>
        </div>
        <div className="modal-footer">
          <button className="btn" disabled={busy} onClick={onClose}>
            {dict.common.cancel}
          </button>
          <button
            className="btn primary"
            disabled={busy}
            onClick={() => void handleSubmit()}
          >
            {busy && <Spinner size={13} />}
            <span>{busy ? dict.loading.resolving : dict.common.apply}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
