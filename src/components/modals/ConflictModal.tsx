import { useState } from "react";
import { X } from "lucide-react";
import type { I18nDict } from "../../i18n/zh";

interface ConflictModalProps {
  dict: I18nDict;
  paths: string[];
  onResolve: (accept: string) => Promise<void>;
  onClose: () => void;
}

export function ConflictModal({ dict, paths, onResolve, onClose }: ConflictModalProps) {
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
    setBusy(true);
    try {
      await onResolve(accept);
      onClose();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-dialog" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2>{dict.modals.conflict.title}</h2>
          <button className="mini-icon-btn" onClick={onClose}><X size={16} /></button>
        </div>
        <div className="modal-body">
          <div className="form-hint">
            {dict.modals.conflict.desc} ({paths.join(", ")})
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {options.map((opt) => (
              <label key={opt.key} className="checkbox-row" style={{ padding: "7px 10px", border: "1px solid var(--border-subtle)", borderRadius: 7 }}>
                <input
                  type="radio"
                  name="resolve-accept"
                  checked={accept === opt.key}
                  onChange={() => setAccept(opt.key)}
                />
                <span>{opt.label}</span>
              </label>
            ))}
          </div>
        </div>
        <div className="modal-footer">
          <button className="btn" onClick={onClose}>{dict.common.cancel}</button>
          <button className="btn primary" disabled={busy} onClick={() => void handleSubmit()}>
            {dict.common.apply}
          </button>
        </div>
      </div>
    </div>
  );
}
