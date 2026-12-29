import { useState } from "react";
import { X } from "lucide-react";
import type { I18nDict } from "../../i18n/zh";
import type { CommandOutputResult, MergeOptions } from "../../types/svn";
import { ModalProgressStrip, Spinner } from "../LoadingUI";
import { RevisionPicker } from "../RevisionPicker";

interface MergeModalProps {
  dict: I18nDict;
  wcPath: string;
  currentUrl: string;
  initialRevRange?: string;
  liveDetail?: string | null;
  onCancelTask?: () => void;
  onRun: (opts: MergeOptions) => Promise<CommandOutputResult>;
  onClose: () => void;
}

export function MergeModal({
  dict,
  wcPath,
  currentUrl,
  initialRevRange = "",
  liveDetail,
  onCancelTask,
  onRun,
  onClose,
}: MergeModalProps) {
  const [mode, setMode] = useState<"range" | "reintegrate" | "two-tree">(
    initialRevRange ? "range" : "reintegrate"
  );
  const [sourceUrl, setSourceUrl] = useState(currentUrl);
  const [revRange, setRevRange] = useState(initialRevRange);
  const [url1, setUrl1] = useState(currentUrl);
  const [rev1, setRev1] = useState("HEAD");
  const [url2, setUrl2] = useState(currentUrl);
  const [rev2, setRev2] = useState("HEAD");
  const [ignoreAncestry, setIgnoreAncestry] = useState(false);
  const [accept, setAccept] = useState("postpone");
  const [dryRunOutput, setDryRunOutput] = useState<string | null>(null);
  const [runningKind, setRunningKind] = useState<"dry" | "exec" | null>(null);
  const busy = runningKind !== null;

  const buildOpts = (dryRun: boolean): MergeOptions => ({
    wcPath,
    mode,
    sourceUrl: sourceUrl.trim(),
    sourceRevRange: revRange.trim() || null,
    url1: url1.trim() || null,
    rev1: rev1.trim() || null,
    url2: url2.trim() || null,
    rev2: rev2.trim() || null,
    dryRun,
    ignoreAncestry,
    accept,
  });

  const runMerge = async (dryRun: boolean) => {
    if (busy) return;
    setRunningKind(dryRun ? "dry" : "exec");
    try {
      const res = await onRun(buildOpts(dryRun));
      if (dryRun) {
        setDryRunOutput(res.stdout || res.stderr || "(no changes predicted)");
      } else {
        onClose();
      }
    } catch {
      // Handled by caller
    } finally {
      setRunningKind(null);
    }
  };

  return (
    <div className="modal-backdrop" onClick={() => !busy && onClose()}>
      <div className="modal-dialog wide" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2>{dict.modals.merge.title}</h2>
          <button className="mini-icon-btn" disabled={busy} onClick={onClose}><X size={16} /></button>
        </div>

        {busy && (
          <ModalProgressStrip
            label={runningKind === "dry" ? dict.loading.dryRunningMerge : dict.loading.merging}
            detail={liveDetail}
            cancelLabel={dict.activity.cancel}
            onCancel={onCancelTask}
          />
        )}

        <div className="modal-body">
          <div className="segmented" style={{ alignSelf: "flex-start" }}>
            <button className={`seg-btn ${mode === "reintegrate" ? "active" : ""}`} disabled={busy} onClick={() => setMode("reintegrate")}>
              {dict.modals.merge.modeReintegrate}
            </button>
            <button className={`seg-btn ${mode === "range" ? "active" : ""}`} disabled={busy} onClick={() => setMode("range")}>
              {dict.modals.merge.modeRange}
            </button>
            <button className={`seg-btn ${mode === "two-tree" ? "active" : ""}`} disabled={busy} onClick={() => setMode("two-tree")}>
              {dict.modals.merge.modeTwoTree}
            </button>
          </div>

          {mode !== "two-tree" ? (
            <>
              <div className="form-field">
                <label className="form-label">{dict.modals.merge.sourceUrl}</label>
                <input className="input mono" value={sourceUrl} disabled={busy} onChange={(e) => setSourceUrl(e.target.value)} />
              </div>
              {mode === "range" && (
                <div className="form-field">
                  <label className="form-label">{dict.modals.merge.revRange}</label>
                  <RevisionPicker
                    dict={dict}
                    mode="range"
                    value={revRange}
                    onChange={setRevRange}
                    target={sourceUrl.trim() || currentUrl}
                    presets={[]}
                    format="numeric"
                    placeholder="e.g. 12 or -12 or 10-15"
                    disabled={busy}
                  />
                </div>
              )}
            </>
          ) : (
            <>
              <div className="form-grid-2">
                <div className="form-field">
                  <label className="form-label">{dict.modals.merge.url1}</label>
                  <input className="input mono" value={url1} disabled={busy} onChange={(e) => setUrl1(e.target.value)} />
                </div>
                <div className="form-field">
                  <label className="form-label">{dict.modals.merge.rev1}</label>
                  <RevisionPicker
                    dict={dict}
                    value={rev1}
                    onChange={setRev1}
                    target={url1.trim() || currentUrl}
                    presets={["HEAD"]}
                    format="numeric"
                    placeholder="HEAD"
                    disabled={busy}
                  />
                </div>
              </div>
              <div className="form-grid-2">
                <div className="form-field">
                  <label className="form-label">{dict.modals.merge.url2}</label>
                  <input className="input mono" value={url2} disabled={busy} onChange={(e) => setUrl2(e.target.value)} />
                </div>
                <div className="form-field">
                  <label className="form-label">{dict.modals.merge.rev2}</label>
                  <RevisionPicker
                    dict={dict}
                    value={rev2}
                    onChange={setRev2}
                    target={url2.trim() || currentUrl}
                    presets={["HEAD"]}
                    format="numeric"
                    placeholder="HEAD"
                    disabled={busy}
                  />
                </div>
              </div>
            </>
          )}

          <div className="form-grid-2" style={{ alignItems: "center" }}>
            <label className="checkbox-row">
              <input type="checkbox" checked={ignoreAncestry} disabled={busy} onChange={(e) => setIgnoreAncestry(e.target.checked)} />
              {dict.modals.merge.ignoreAncestry}
            </label>
            <div className="form-field">
              <label className="form-label">{dict.modals.merge.accept}</label>
              <select className="select sm" value={accept} disabled={busy} onChange={(e) => setAccept(e.target.value)}>
                <option value="postpone">postpone</option>
                <option value="mine-conflict">mine-conflict</option>
                <option value="theirs-conflict">theirs-conflict</option>
                <option value="mine-full">mine-full</option>
                <option value="theirs-full">theirs-full</option>
              </select>
            </div>
          </div>

          {dryRunOutput !== null && (
            <div className="form-field">
              <label className="form-label">{dict.modals.merge.dryRunResult}</label>
              <div className="preview-output">{dryRunOutput}</div>
            </div>
          )}
        </div>

        <div className="modal-footer">
          <button className="btn" disabled={busy} onClick={onClose}>{dict.common.cancel}</button>
          <button className="btn" disabled={busy} onClick={() => void runMerge(true)}>
            {runningKind === "dry" && <Spinner size={13} />}
            <span>{runningKind === "dry" ? dict.loading.dryRunningMerge : dict.modals.merge.dryRunBtn}</span>
          </button>
          <button className="btn primary" disabled={busy} onClick={() => void runMerge(false)}>
            {runningKind === "exec" && <Spinner size={13} />}
            <span>{runningKind === "exec" ? dict.loading.merging : dict.modals.merge.executeBtn}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
