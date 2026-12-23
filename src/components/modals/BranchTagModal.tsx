import { useState } from "react";
import { X } from "lucide-react";
import type { I18nDict } from "../../i18n/zh";
import { makeBranchUrl } from "../../lib/format";

interface BranchTagModalProps {
  dict: I18nDict;
  sourceUrl: string;
  revision?: string;
  onSubmit: (src: string, dst: string, message: string, revision: string | null, parents: boolean) => Promise<void>;
  onClose: () => void;
}

export function BranchTagModal({ dict, sourceUrl, revision = "", onSubmit, onClose }: BranchTagModalProps) {
  const [src, setSrc] = useState(sourceUrl);
  const [dst, setDst] = useState(makeBranchUrl(sourceUrl, "branches", "feature-x"));
  const [rev, setRev] = useState(revision);
  const [message, setMessage] = useState("Create branch");
  const [parents, setParents] = useState(true);
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async () => {
    if (!src.trim() || !dst.trim()) return;
    setSubmitting(true);
    try {
      await onSubmit(src.trim(), dst.trim(), message.trim() || "Copy", rev.trim() || null, parents);
      onClose();
    } catch {
      // Handled by caller
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-dialog" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2>{dict.modals.branchTag.title}</h2>
          <button className="mini-icon-btn" onClick={onClose}><X size={16} /></button>
        </div>
        <div className="modal-body">
          <div className="form-field">
            <label className="form-label">{dict.modals.branchTag.source}</label>
            <input className="input mono" value={src} onChange={(e) => setSrc(e.target.value)} />
          </div>

          <div className="form-row">
            <button
              className="btn sm"
              onClick={() => {
                setDst(makeBranchUrl(src, "branches", "feature-new"));
                setMessage("Create branch feature-new");
              }}
            >
              {dict.modals.branchTag.quickBranch}
            </button>
            <button
              className="btn sm"
              onClick={() => {
                setDst(makeBranchUrl(src, "tags", "v1.0.0"));
                setMessage("Tag release v1.0.0");
              }}
            >
              {dict.modals.branchTag.quickTag}
            </button>
          </div>

          <div className="form-field">
            <label className="form-label">{dict.modals.branchTag.dest}</label>
            <input className="input mono" value={dst} onChange={(e) => setDst(e.target.value)} autoFocus />
          </div>

          <div className="form-field">
            <label className="form-label">{dict.common.revision} ({dict.common.optional})</label>
            <input className="input mono" value={rev} onChange={(e) => setRev(e.target.value)} placeholder="HEAD" />
          </div>

          <div className="form-field">
            <label className="form-label">{dict.common.message}</label>
            <textarea className="textarea" rows={2} value={message} onChange={(e) => setMessage(e.target.value)} />
          </div>

          <label className="checkbox-row">
            <input type="checkbox" checked={parents} onChange={(e) => setParents(e.target.checked)} />
            {dict.modals.branchTag.parents}
          </label>
        </div>
        <div className="modal-footer">
          <button className="btn" onClick={onClose}>{dict.common.cancel}</button>
          <button className="btn primary" disabled={submitting || !dst.trim()} onClick={() => void handleSubmit()}>
            {dict.modals.branchTag.submit}
          </button>
        </div>
      </div>
    </div>
  );
}
