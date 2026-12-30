import { useState } from "react";
import { AlertTriangle, X } from "lucide-react";
import type { I18nDict } from "../../i18n/zh";
import type { DialogRequest, DialogResult } from "../../lib/dialog";

interface DialogModalProps {
  dict: I18nDict;
  request: DialogRequest;
  onResolve: (result: DialogResult) => void;
}

export function DialogModal({ dict, request, onResolve }: DialogModalProps) {
  const [values, setValues] = useState<Record<string, string>>(() => {
    if (request.kind !== "prompt") return {};
    const initial: Record<string, string> = {};
    for (const field of request.fields) {
      initial[field.key] = field.defaultValue ?? "";
    }
    return initial;
  });

  const canSubmit =
    request.kind === "confirm" ||
    request.fields.every((field) => !field.required || Boolean((values[field.key] ?? "").trim()));

  const handleConfirm = () => {
    if (!canSubmit) return;
    if (request.kind === "confirm") {
      onResolve(true);
    } else {
      onResolve({ ...values });
    }
  };

  const handleCancel = () => {
    onResolve(request.kind === "confirm" ? false : null);
  };

  return (
    <div className="modal-backdrop topmost" style={{ zIndex: 1250 }} onClick={handleCancel}>
      <div className="modal-dialog" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2 style={{ display: "flex", alignItems: "center", gap: 7 }}>
            {request.danger && <AlertTriangle size={17} color="#ef4444" />}
            {request.title}
          </h2>
          <button className="mini-icon-btn" onClick={handleCancel}>
            <X size={16} />
          </button>
        </div>

        <div className="modal-body">
          {request.message && (
            <div style={{ fontSize: 12.8, lineHeight: 1.55, color: "var(--text-secondary)", wordBreak: "break-word", whiteSpace: "pre-line" }}>
              {request.message}
            </div>
          )}

          {request.kind === "prompt" &&
            request.fields.map((field, index) => (
              <div key={field.key} className="form-field">
                <label className="form-label">{field.label}</label>
                <input
                  className={`input ${field.monospace ? "mono" : ""}`}
                  value={values[field.key] ?? ""}
                  placeholder={field.placeholder}
                  autoFocus={index === 0}
                  onChange={(e) =>
                    setValues((prev) => ({ ...prev, [field.key]: e.target.value }))
                  }
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && canSubmit) {
                      e.preventDefault();
                      handleConfirm();
                    }
                  }}
                />
              </div>
            ))}
        </div>

        <div className="modal-footer">
          <button className="btn" onClick={handleCancel}>
            {dict.common.cancel}
          </button>
          <button
            className={`btn ${request.danger ? "danger" : "primary"}`}
            disabled={!canSubmit}
            onClick={handleConfirm}
          >
            {request.confirmLabel || dict.common.confirm}
          </button>
        </div>
      </div>
    </div>
  );
}
