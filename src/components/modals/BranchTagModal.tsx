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
  onSubmit: (src: string, dst: string, message: string, revision: string | null, parents: boolean) => Promise<void>;
  onClose: () => void;
}

export function BranchTagModal({ dict, sourceUrl, revision = "", liveDetail, onSubmit, onClose }: BranchTagModalProps) {
  const [src, setSrc] = useState(sourceUrl);
  const [dst, setDst] = useState(makeBranchUrl(sourceUrl, "branches", "feature-x"));
  const [rev, setRev] = useState(revision);
  const [message, setMessage] = useState("Create branch");
  const [parents, setParents] = useState(true);
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async () => {
    if (submitting || !src.trim() || !dst.trim()) return;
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
            <button
              className="btn sm"
              disabled={submitting}
              onClick={() => {
                setDst(makeBranchUrl(src, "branches", "feature-new"));
                setMessage("Create branch feature-new");
              }}
            >
              {dict.modals.branchTag.quickBranch}
            </button>
            <button
              className="btn sm"
              disabled={submitting}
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
            <input className="input mono" value={dst} disabled={submitting} onChange={(e) => setDst(e.target.value)} autoFocus />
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
            <textarea className="textarea" rows={2} value={message} disabled={submitting} onChange={(e) => setMessage(e.target.value)} />
          </div>

          <label className="checkbox-row">
            <input type="checkbox" checked={parents} disabled={submitting} onChange={(e) => setParents(e.target.checked)} />
            {dict.modals.branchTag.parents}
          </label>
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
