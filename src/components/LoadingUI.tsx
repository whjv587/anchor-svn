import { useEffect, useState } from "react";
import { Ban, Loader2, Terminal } from "lucide-react";
import type { I18nDict } from "../i18n/zh";

export function Spinner({ size = 14, className = "" }: { size?: number; className?: string }) {
  return <Loader2 size={size} className={`spin ${className}`.trim()} aria-hidden="true" />;
}

export function IndeterminateBar({
  className = "",
  subtle = false,
}: {
  className?: string;
  subtle?: boolean;
}) {
  return (
    <div
      className={`progress-track ${subtle ? "subtle" : ""} ${className}`.trim()}
      role="progressbar"
      aria-busy="true"
    >
      <div className="progress-indeterminate" />
    </div>
  );
}

interface ViewSkeletonProps {
  variant: "table" | "diff" | "blame" | "cards";
  label?: string;
  rows?: number;
}

export function ViewSkeleton({ variant, label, rows = 8 }: ViewSkeletonProps) {
  const rowList = Array.from({ length: rows });

  return (
    <div className="skeleton-container" role="status" aria-live="polite" aria-busy="true">
      {label && (
        <div className="skeleton-caption">
          <Spinner size={14} />
          <span>{label}</span>
        </div>
      )}

      {variant === "table" && (
        <div className="skeleton-table">
          {rowList.map((_, i) => (
            <div key={i} className="skeleton-row">
              <span className="skel-block" style={{ width: 16, height: 14, flexShrink: 0 }} />
              <span
                className="skel-block"
                style={{ width: `${38 + ((i * 19) % 34)}%`, height: 13 }}
              />
              <span className="skel-block" style={{ width: 52, height: 14, marginLeft: "auto" }} />
              <span className="skel-block" style={{ width: 64, height: 12 }} />
            </div>
          ))}
        </div>
      )}

      {variant === "diff" && (
        <div className="skeleton-code">
          <div className="skeleton-diff-header">
            <span className="skel-block" style={{ width: "42%", height: 14 }} />
            <span className="skel-block" style={{ width: 58, height: 12 }} />
          </div>
          {rowList.map((_, i) => (
            <div key={i} className="skeleton-code-row">
              <span className="skel-block" style={{ width: 32, height: 11, flexShrink: 0 }} />
              <span
                className="skel-block"
                style={{ width: `${28 + ((i * 23) % 58)}%`, height: 12 }}
              />
            </div>
          ))}
        </div>
      )}

      {variant === "blame" && (
        <div className="skeleton-code">
          {rowList.map((_, i) => (
            <div key={i} className="skeleton-code-row">
              <span className="skel-block" style={{ width: 48, height: 12, flexShrink: 0 }} />
              <span className="skel-block" style={{ width: 72, height: 12, flexShrink: 0 }} />
              <span className="skel-block" style={{ width: 64, height: 11, flexShrink: 0 }} />
              <span
                className="skel-block"
                style={{ width: `${32 + ((i * 17) % 52)}%`, height: 12 }}
              />
            </div>
          ))}
        </div>
      )}

      {variant === "cards" && (
        <div className="skeleton-cards">
          {rowList.slice(0, 3).map((_, i) => (
            <div key={i} className="skeleton-card-box">
              <span className="skel-block" style={{ width: "45%", height: 11 }} />
              <span className="skel-block" style={{ width: "70%", height: 20, marginTop: 8 }} />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function formatElapsed(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

export interface GlobalProgressOverlayProps {
  dict: I18nDict;
  label: string;
  wcName?: string | null;
  detail?: string | null;
  startedAt: number;
  cancellable?: boolean;
  scoped?: boolean;
  bottomOffset?: number;
  onCancel?: () => void;
  onShowConsole?: () => void;
}

export function GlobalProgressOverlay({
  dict,
  label,
  wcName,
  detail,
  startedAt,
  cancellable,
  scoped,
  bottomOffset,
  onCancel,
  onShowConsole,
}: GlobalProgressOverlayProps) {
  const [elapsed, setElapsed] = useState(() => Date.now() - startedAt);

  useEffect(() => {
    setElapsed(Date.now() - startedAt);
    const timer = window.setInterval(() => {
      setElapsed(Date.now() - startedAt);
    }, 500);
    return () => window.clearInterval(timer);
  }, [startedAt]);

  return (
    <div
      className={`global-op-backdrop ${scoped ? "scoped" : ""}`}
      role="dialog"
      aria-modal="true"
      aria-busy="true"
      style={bottomOffset ? { paddingBottom: bottomOffset + 24 } : undefined}
    >
      <div className="global-op-card">
        <div className="global-op-head">
          <div className="global-op-title">
            <Spinner size={18} className="global-op-spinner" />
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {wcName ? `${wcName} · ${label}` : label}
            </span>
          </div>
          <span className="global-op-elapsed mono">{formatElapsed(elapsed)}</span>
        </div>

        <IndeterminateBar />

        <div className="global-op-detail mono" title={detail || ""}>
          {detail || dict.loading.pleaseWait}
        </div>

        <div className="global-op-actions">
          {onShowConsole && (
            <button type="button" className="btn sm" onClick={onShowConsole}>
              <Terminal size={12} />
              {dict.loading.viewConsole}
            </button>
          )}
          {cancellable && onCancel && (
            <button type="button" className="btn sm danger" onClick={onCancel}>
              <Ban size={12} />
              {dict.activity.cancel}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

export function ModalProgressStrip({
  label,
  detail,
  cancelLabel,
  onCancel,
}: {
  label: string;
  detail?: string | null;
  cancelLabel?: string;
  onCancel?: () => void;
}) {
  return (
    <div className="modal-progress-strip" role="status" aria-live="polite" aria-busy="true">
      <IndeterminateBar />
      <div className="modal-progress-meta">
        <Spinner size={13} />
        <span className="modal-progress-label">{label}</span>
        {detail && (
          <span className="modal-progress-detail mono" title={detail}>
            {detail}
          </span>
        )}
        {onCancel && cancelLabel && (
          <button
            type="button"
            className="btn sm danger"
            style={{ marginLeft: "auto", height: 22, padding: "0 7px", fontSize: 11 }}
            onClick={onCancel}
          >
            <Ban size={11} />
            {cancelLabel}
          </button>
        )}
      </div>
    </div>
  );
}
