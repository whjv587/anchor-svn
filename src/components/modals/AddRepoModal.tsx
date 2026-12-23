import { useState } from "react";
import { Server, X } from "lucide-react";
import type { I18nDict } from "../../i18n/zh";
import { baseName } from "../../lib/format";
import { Spinner } from "../LoadingUI";

interface AddRepoModalProps {
  dict: I18nDict;
  onSubmit: (url: string, name: string) => Promise<void>;
  onClose: () => void;
}

export function AddRepoModal({ dict, onSubmit, onClose }: AddRepoModalProps) {
  const [url, setUrl] = useState("https://");
  const [name, setName] = useState("");
  const [nameTouched, setNameTouched] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const trimmedUrl = url.trim();
  const hasValidUrl = /^[a-z][a-z0-9+.-]*:\/\/.+/i.test(trimmedUrl);

  const handleUrlChange = (nextUrl: string) => {
    setUrl(nextUrl);
    if (!nameTouched) {
      const cleaned = nextUrl.trim().replace(/\/+$/, "");
      const derived = /^[a-z][a-z0-9+.-]*:\/\/.+/i.test(cleaned) ? baseName(cleaned) : "";
      setName(derived);
    }
  };

  const handleSubmit = async () => {
    if (submitting || !hasValidUrl) return;
    const finalName = name.trim() || baseName(trimmedUrl.replace(/\/+$/, "")) || trimmedUrl;
    setSubmitting(true);
    try {
      await onSubmit(trimmedUrl, finalName);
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
          <h2 style={{ display: "flex", alignItems: "center", gap: 7 }}>
            <Server size={17} color="var(--accent)" />
            {dict.modals.addRepo.title}
          </h2>
          <button className="mini-icon-btn" disabled={submitting} onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div className="modal-body">
          <div className="form-field">
            <label className="form-label">{dict.common.url}</label>
            <input
              className="input mono"
              placeholder={dict.modals.addRepo.urlPlaceholder}
              value={url}
              disabled={submitting}
              onChange={(e) => handleUrlChange(e.target.value)}
              autoFocus
              onFocus={(e) => {
                if (e.target.value === "https://") {
                  e.target.setSelectionRange(e.target.value.length, e.target.value.length);
                }
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && hasValidUrl && !submitting) {
                  e.preventDefault();
                  void handleSubmit();
                }
              }}
            />
            <span className="form-hint">{dict.modals.addRepo.urlHint}</span>
          </div>

          <div className="form-field">
            <label className="form-label">
              {dict.common.name} ({dict.common.optional})
            </label>
            <input
              className="input"
              placeholder={dict.modals.addRepo.namePlaceholder}
              value={name}
              disabled={submitting}
              onChange={(e) => {
                setNameTouched(true);
                setName(e.target.value);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && hasValidUrl && !submitting) {
                  e.preventDefault();
                  void handleSubmit();
                }
              }}
            />
          </div>
        </div>

        <div className="modal-footer">
          <button className="btn" disabled={submitting} onClick={onClose}>
            {dict.common.cancel}
          </button>
          <button
            className="btn primary"
            disabled={submitting || !hasValidUrl}
            onClick={() => void handleSubmit()}
          >
            {submitting && <Spinner size={13} />}
            <span>{submitting ? dict.loading.saving : dict.modals.addRepo.submit}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
