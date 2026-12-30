import { useState } from "react";
import { X } from "lucide-react";
import type { I18nDict } from "../../i18n/zh";
import { makeBranchUrl } from "../../lib/format";
import { ModalProgressStrip, Spinner } from "../LoadingUI";
import { RevisionPicker } from "../RevisionPicker";

interface BranchTagModalProps {
  dict: I18nDict;
  sourceUrl: string;
  revision?: string;
  liveDetail?: string | null;
  canSwitch: boolean;
  onSubmit: (src: string, dst: string, message: string, revision: string | null, parents: boolean, switchAfter: boolean) => Promise<void>;
  onClose: () => void;
}

export function BranchTagModal({ dict, sourceUrl, revision = "", liveDetail, canSwitch, onSubmit, onClose }: BranchTagModalProps) {
  const [src, setSrc] = useState(sourceUrl);
  const [kind, setKind] = useState<"branches" | "tags">("branches");
  const [name, setName] = useState("");
  const [customDst, setCustomDst] = useState<string | null>(null);
  const [switchAfter, setSwitchAfter] = useState(false);
  const dst = customDst ?? (name.trim() ? makeBranchUrl(src, kind, name) : "");
  const [rev, setRev] = useState(revision);
  const [message, setMessage] = useState<string | null>(null);
  const defaultMessage = name.trim()
    ? `${kind === "tags" ? "Tag" : "Create branch"} ${name.trim()}`
    : "";
  const effectiveMessage = message ?? defaultMessage;
  const [parents, setParents] = useState(true);
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async () => {
    if (submitting || !src.trim() || !dst.trim()) return;
    setSubmitting(true);
    try {
      await onSubmit(src.trim(), dst.trim(), effectiveMessage.trim() || "Copy", rev.trim() || null, parents, canSwitch && switchAfter);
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
          <h2>{dict.modals.branchTag.title}</h2>
          <button className="mini-icon-btn" disabled={submitting} onClick={onClose}><X size={16} /></button>
        </div>

        {submitting && <ModalProgressStrip label={dict.loading.branching} detail={liveDetail} />}

        <div className="modal-body">
          <div className="form-field">
            <label className="form-label">{dict.modals.branchTag.source}</label>
            <input className="input mono" value={src} disabled={submitting} onChange={(e) => setSrc(e.target.value)} />
          </div>

          <div className="form-row">
            {(["branches", "tags"] as const).map((k) => (
              <label key={k} className="checkbox-row">
                <input
                  type="radio"
                  name="copy-kind"
                  checked={kind === k}
                  disabled={submitting}
                  onChange={() => {
                    setKind(k);
                    setCustomDst(null);
                  }}
                />
                {k === "tags" ? dict.modals.branchTag.kindTag : dict.modals.branchTag.kindBranch}
              </label>
            ))}
          </div>

          <div className="form-field">
            <label className="form-label">{dict.common.name}</label>
            <input
              className="input"
              value={name}
              placeholder={kind === "tags" ? "v1.0.0" : "feature-x"}
              disabled={submitting}
              onChange={(e) => {
                setName(e.target.value);
                setCustomDst(null);
              }}
              autoFocus
            />
          </div>

          <div className="form-field">
            <label className="form-label">{dict.modals.branchTag.dest}</label>
            <input className="input mono" value={dst} disabled={submitting} onChange={(e) => setCustomDst(e.target.value)} />
          </div>

          <div className="form-field">
            <label className="form-label">{dict.common.revision} ({dict.common.optional})</label>
            <RevisionPicker
              dict={dict}
              value={rev}
              onChange={setRev}
              target={src.trim() || sourceUrl}
              presets={["HEAD"]}
              format="numeric"
              placeholder="HEAD"
              disabled={submitting}
            />
          </div>

          <div className="form-field">
            <label className="form-label">{dict.common.message}</label>
            <textarea className="textarea" rows={2} value={effectiveMessage} disabled={submitting} onChange={(e) => setMessage(e.target.value)} />
          </div>

          <label className="checkbox-row">
            <input type="checkbox" checked={parents} disabled={submitting} onChange={(e) => setParents(e.target.checked)} />
            {dict.modals.branchTag.parents}
          </label>
          {canSwitch && (
            <label className="checkbox-row">
              <input type="checkbox" checked={switchAfter} disabled={submitting} onChange={(e) => setSwitchAfter(e.target.checked)} />
              {dict.modals.branchTag.switchAfter}
            </label>
          )}
          {canSwitch && switchAfter && kind === "tags" && (
            <div className="alert-box">{dict.modals.branchTag.switchTagHint}</div>
          )}
        </div>
        <div className="modal-footer">
          <button className="btn" disabled={submitting} onClick={onClose}>{dict.common.cancel}</button>
          <button className="btn primary" disabled={submitting || !dst.trim()} onClick={() => void handleSubmit()}>
            {submitting && <Spinner size={13} />}
            <span>{submitting ? dict.loading.branching : dict.modals.branchTag.submit}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
