import { useEffect, useMemo, useState } from "react";
import { Eye, X } from "lucide-react";
import type { I18nDict } from "../../i18n/zh";
import type { DiffResult, StatusEntry } from "../../types/svn";
import { fmt } from "../../i18n";
import { isCommitableStatus, isTrackedCommitableStatus, shownStatus, splitForMiddleEllipsis, statusCssClass } from "../../lib/format";
import { formatErrorMessage, api } from "../../lib/tauri";
import { saveCommitDraft } from "../../lib/commitDraft";
import { DiffViewer } from "../DiffViewer";
import { ModalProgressStrip, Spinner } from "../LoadingUI";

interface CommitModalProps {
  dict: I18nDict;
  wcPath: string;
  entries: StatusEntry[];
  preselected: Set<string>;
  recentMessages: string[];
  initialMessage?: string;
  /** Resolves to true when the root folder carries an uncommitted merge record */
  onCheckRootMergeinfo?: () => Promise<boolean>;
  liveDetail?: string | null;
  onCancelTask?: () => void;
  onSubmit: (paths: string[], message: string, keepLocks: boolean) => Promise<void>;
  onClose: () => void;
}

export function CommitModal({
  dict,
  wcPath,
  entries,
  preselected,
  recentMessages,
  initialMessage = "",
  onCheckRootMergeinfo,
  liveDetail,
  onCancelTask,
  onSubmit,
  onClose,
}: CommitModalProps) {
  const commitable = useMemo(
    () => entries.filter((e) => isCommitableStatus(e.itemStatus, e.propsStatus)),
    [entries]
  );

  const [selected, setSelected] = useState<Set<string>>(() => {
    const initial = new Set<string>();
    for (const e of commitable) {
      if (preselected.size > 0) {
        if (preselected.has(e.relPath)) initial.add(e.relPath);
      } else if (isTrackedCommitableStatus(e.itemStatus, e.propsStatus)) {
        initial.add(e.relPath);
      }
    }
    return initial;
  });
  const [message, setMessage] = useState(initialMessage);
  useEffect(() => {
    if (message !== initialMessage) saveCommitDraft(wcPath, message);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [message]);

  const [previewPath, setPreviewPath] = useState<string | null>(null);
  const [preview, setPreview] = useState<{ diff: DiffResult | null; note?: string } | null>(null);
  useEffect(() => {
    if (!previewPath) return;
    let active = true;
    setPreview(null);
    const entry = entries.find((e) => e.relPath === previewPath);
    const request =
      entry?.itemStatus === "unversioned"
        ? api.previewUnversioned(wcPath, previewPath)
        : api.diffWorking(wcPath, [previewPath], false);
    request
      .then((diff) => active && setPreview({ diff }))
      .catch((err) => active && setPreview({ diff: null, note: formatErrorMessage(err) }));
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [previewPath, wcPath]);
  const [keepLocks, setKeepLocks] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const [rootHasMergeinfo, setRootHasMergeinfo] = useState(false);
  const rootListed = commitable.some((e) => e.relPath === ".");
  useEffect(() => {
    if (!rootListed || !onCheckRootMergeinfo) return;
    let active = true;
    onCheckRootMergeinfo()
      .then((changed) => active && setRootHasMergeinfo(changed))
      .catch(() => {});
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rootListed]);

  const conflictCount = useMemo(
    () =>
      entries.filter(
        (e) => e.itemStatus === "conflicted" || e.propsStatus === "conflicted" || e.treeConflicted
      ).length,
    [entries]
  );

  const toggle = (path: string) => {
    if (submitting) return;
    const next = new Set(selected);
    if (next.has(path)) next.delete(path);
    else next.add(path);
    setSelected(next);
  };

  const handleSubmit = async () => {
    if (submitting || selected.size === 0 || !message.trim()) return;
    setSubmitting(true);
    try {
      await onSubmit(Array.from(selected), message.trim(), keepLocks);
      onClose();
    } catch {
      // Handled by caller
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={() => !submitting && onClose()}>
      <div className="modal-dialog wide" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2>{dict.modals.commit.title}</h2>
          <button className="mini-icon-btn" disabled={submitting} onClick={onClose}><X size={16} /></button>
        </div>

        {submitting && (
          <ModalProgressStrip
            label={dict.loading.committing}
            detail={liveDetail}
            cancelLabel={dict.activity.cancel}
            onCancel={onCancelTask}
          />
        )}

        <div className="modal-body">
          <div className="form-field">
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <label className="form-label">{dict.common.message}</label>
              {recentMessages.length > 0 && (
                <select
                  className="select sm"
                  style={{ maxWidth: 260 }}
                  defaultValue=""
                  disabled={submitting}
                  onChange={(e) => {
                    if (e.target.value) setMessage(e.target.value);
                  }}
                >
                  <option value="" disabled>{dict.modals.commit.recentMessages}</option>
                  {recentMessages.map((m, i) => (
                    <option key={i} value={m}>
                      {m.split("\n")[0].slice(0, 56)}
                    </option>
                  ))}
                </select>
              )}
            </div>
            <textarea
              className="textarea"
              rows={initialMessage ? 7 : 4}
              value={message}
              disabled={submitting}
              onChange={(e) => setMessage(e.target.value)}
              placeholder={dict.modals.commit.msgRequired}
              autoFocus
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                  e.preventDefault();
                  void handleSubmit();
                }
              }}
            />
          </div>

          <div className="form-field">
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <label className="form-label">
                {fmt(dict.modals.commit.selectedFiles, { selected: selected.size, total: commitable.length })}
              </label>
              <div style={{ display: "flex", gap: 8 }}>
                <button
                  className="btn sm ghost"
                  disabled={submitting}
                  onClick={() => setSelected(new Set(commitable.map((e) => e.relPath)))}
                >
                  {dict.common.all}
                </button>
                <button className="btn sm ghost" disabled={submitting} onClick={() => setSelected(new Set())}>
                  {dict.common.clear}
                </button>
              </div>
            </div>

            <div
              style={{
                border: "1px solid var(--border-subtle)",
                borderRadius: "var(--radius-md)",
                maxHeight: 280,
                overflowY: "auto",
              }}
            >
              {commitable.length === 0 ? (
                <div className="empty-state" style={{ padding: 20 }}>{dict.modals.commit.noFiles}</div>
              ) : (
                <table className="data-table">
                  <colgroup>
                    <col style={{ width: 32 }} />
                    <col style={{ width: 72 }} />
                    <col />
                    <col style={{ width: 34 }} />
                  </colgroup>
                  <tbody>
                    {commitable.map((e) => {
                      const [pHead, pTail] = splitForMiddleEllipsis(e.relPath, "path");
                      return (
                        <tr key={e.relPath} className="row-item" onClick={() => toggle(e.relPath)}>
                          <td className="col-check" onClick={(ev) => ev.stopPropagation()}>
                            <input
                              type="checkbox"
                              checked={selected.has(e.relPath)}
                              disabled={submitting}
                              onChange={() => toggle(e.relPath)}
                            />
                          </td>
                          <td className="col-meta">
                            <span className={`st-badge ${statusCssClass(shownStatus(e.itemStatus, e.propsStatus))}`}>
                              {(dict.status.labels as Record<string, string>)[shownStatus(e.itemStatus, e.propsStatus)] || shownStatus(e.itemStatus, e.propsStatus)}
                            </span>
                          </td>
                          <td className="mono" style={{ fontSize: 12 }} title={e.relPath}>
                            <span className="mid-ellipsis">
                              <span className="mid-ellipsis-head">
                                {e.relPath === "." ? `. (${dict.modals.commit.rootLabel})` : pHead}
                              </span>
                              {pTail && <span className="mid-ellipsis-tail">{pTail}</span>}
                            </span>
                            {e.relPath === "." && rootHasMergeinfo && (
                              <span className="fmt-tag" style={{ marginLeft: 6 }}>
                                {dict.modals.commit.rootMergeinfo}
                              </span>
                            )}
                          </td>
                          <td onClick={(ev) => ev.stopPropagation()}>
                            {!e.isDir && e.itemStatus !== "missing" && (
                              <button
                                type="button"
                                className="mini-icon-btn"
                                title={dict.modals.commit.previewDiff}
                                aria-label={`${dict.modals.commit.previewDiff}: ${e.relPath}`}
                                aria-pressed={previewPath === e.relPath}
                                onClick={() =>
                                  setPreviewPath((cur) => (cur === e.relPath ? null : e.relPath))
                                }
                              >
                                <Eye size={13} />
                              </button>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>
          </div>

          {previewPath && (
            <div className="commit-preview">
              <DiffViewer
                dict={dict}
                diff={preview?.diff ?? null}
                loading={!preview}
                ignoreWhitespace={false}
                emptyLabel={preview?.note ?? dict.modals.commit.previewEmpty}
              />
            </div>
          )}

          {rootHasMergeinfo && selected.size > 0 && !selected.has(".") && (
            <div className="alert-box mg-check-action">
              <span>{dict.modals.commit.mergeinfoSkipped}</span>
              <button type="button" className="btn sm" disabled={submitting} onClick={() => toggle(".")}>
                {dict.modals.commit.includeRoot}
              </button>
            </div>
          )}
          {conflictCount > 0 && (
            <div className="alert-box error">
              {fmt(dict.modals.commit.hasConflicts, { count: conflictCount })}
            </div>
          )}

          <label className="checkbox-row">
            <input type="checkbox" checked={keepLocks} disabled={submitting} onChange={(e) => setKeepLocks(e.target.checked)} />
            {dict.modals.commit.keepLocks}
          </label>
        </div>

        <div className="modal-footer">
          <button className="btn" disabled={submitting} onClick={onClose}>{dict.common.cancel}</button>
          <button
            className="btn primary"
            disabled={submitting || selected.size === 0 || !message.trim()}
            onClick={() => void handleSubmit()}
          >
            {submitting && <Spinner size={13} />}
            <span>
              {submitting ? dict.loading.committing : fmt(dict.modals.commit.submit, { count: selected.size })}
            </span>
          </button>
        </div>
      </div>
    </div>
  );
}
