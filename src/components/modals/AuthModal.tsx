import { useRef, useState } from "react";
import { Lock, ShieldAlert, X } from "lucide-react";
import type { I18nDict } from "../../i18n/zh";
import type { AuthOptions } from "../../types/svn";
import { fmt } from "../../i18n";

interface AuthModalProps {
  dict: I18nDict;
  mode: "auth" | "ssl";
  realm?: string | null;
  sslFailures?: string[];
  initialUsername?: string;
  message: string;
  onRetry: (auth: AuthOptions) => void;
  onClose: () => void;
}

export function AuthModal({
  dict,
  mode,
  realm,
  sslFailures = [],
  initialUsername = "",
  message,
  onRetry,
  onClose,
}: AuthModalProps) {
  const [username, setUsername] = useState(initialUsername);
  const [password, setPassword] = useState("");
  const [savePassword, setSavePassword] = useState(true);
  const passwordInputRef = useRef<HTMLInputElement>(null);

  const handleSubmit = () => {
    if (mode === "ssl") {
      onRetry({
        trustServerCertFailures: sslFailures.length > 0 ? sslFailures.join(",") : "unknown-ca,cn-mismatch",
      });
    } else {
      onRetry({ username: username.trim(), password, noAuthCache: !savePassword });
    }
  };

  return (
    <div className="modal-backdrop topmost" style={{ zIndex: 1300 }} onClick={onClose}>
      <div className="modal-dialog" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2 style={{ display: "flex", alignItems: "center", gap: 7 }}>
            {mode === "ssl" ? (
              <ShieldAlert size={18} color="var(--status-modified)" />
            ) : (
              <Lock size={17} color="var(--accent)" />
            )}
            {mode === "ssl" ? dict.modals.auth.sslTitle : dict.modals.auth.authTitle}
          </h2>
          <button className="mini-icon-btn" onClick={onClose}><X size={16} /></button>
        </div>

        <div className="modal-body">
          {realm && (
            <div className="form-hint">
              <strong>{dict.modals.auth.realm}:</strong> <span className="mono">{realm}</span>
            </div>
          )}

          {mode === "ssl" ? (
            <div className="alert-box">
              {fmt(dict.modals.auth.sslHint, { failures: sslFailures.join(", ") || "unknown" })}
            </div>
          ) : (
            <>
              <div className="form-field">
                <label className="form-label">{dict.modals.auth.username}</label>
                <input
                  className="input"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  autoFocus={!initialUsername}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      passwordInputRef.current?.focus();
                    }
                  }}
                />
              </div>
              <div className="form-field">
                <label className="form-label">{dict.modals.auth.password}</label>
                <input
                  ref={passwordInputRef}
                  className="input"
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  autoFocus={Boolean(initialUsername)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      handleSubmit();
                    }
                  }}
                />
              </div>
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={savePassword}
                  onChange={(e) => setSavePassword(e.target.checked)}
                />
                {dict.modals.auth.savePassword}
              </label>
            </>
          )}

          <div className="preview-output" style={{ maxHeight: 110 }}>{message}</div>
        </div>

        <div className="modal-footer">
          <button className="btn" onClick={onClose}>{dict.common.cancel}</button>
          <button className="btn primary" onClick={handleSubmit}>
            {mode === "ssl" ? dict.modals.auth.trustOnce : dict.modals.auth.retry}
          </button>
        </div>
      </div>
    </div>
  );
}
