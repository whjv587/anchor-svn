import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowRight, ChevronDown, ChevronRight, X } from "lucide-react";
import type { I18nDict } from "../../i18n/zh";
import type { MergeAction, MergeOptions, MergePreflight, MergeResult } from "../../types/svn";
import { fmt } from "../../i18n";
import {
  branchLabel,
  buildMergeMessage,
  defaultMergeSource,
  formatSpans,
  isRepoUrl,
  parseRevisionText,
  rememberSource,
  sameUrl,
  spansContain,
} from "../../lib/merge";
import { api, formatErrorMessage } from "../../lib/tauri";
import { BranchPicker } from "../BranchPicker";
import { ModalProgressStrip, Spinner } from "../LoadingUI";
import { MergeRevisionList, knownRevisions, useSourceHistory } from "../MergeRevisionList";
import { RevisionPicker } from "../RevisionPicker";

type MergeMode = MergeOptions["mode"];

interface MergeForm {
  mode: MergeMode;
  sourceUrl: string;
  revText: string;
  reverse: boolean;
  url1: string;
  rev1: string;
  url2: string;
  rev2: string;
  accept: string;
  depth: string;
  whitespace: "" | "change" | "all";
  ignoreEol: boolean;
  recordOnly: boolean;
  force: boolean;
  ignoreAncestry: boolean;
  allowMixed: boolean;
}

/** Restores the form after a merge that stopped at a conflict, once the user comes back. */
const interruptedForms = new Map<string, MergeForm>();

interface MergeModalProps {
  dict: I18nDict;
  wcPath: string;
  currentUrl: string;
  repoRoot: string;
  initialSourceUrl?: string;
  initialRevRange?: string;
  initialReverse?: boolean;
  liveDetail?: string | null;
  onCancelTask?: () => void;
  onRun: (opts: MergeOptions) => Promise<MergeResult>;
  onUpdate: () => Promise<void>;
  /** Called after changes reached the working copy, with a log message for the commit */
  onMerged: (message: string) => void;
  onResolveConflicts: (paths: string[], returnToMerge: boolean) => void;
  onCommit: () => void;
  onClose: () => void;
}

const ACTION_CSS: Record<MergeAction, string> = {
  added: "st-added",
  deleted: "st-deleted",
  updated: "st-modified",
  merged: "st-incoming",
  replaced: "st-replaced",
  existed: "st-unversioned",
  props: "st-incoming",
  mergeinfo: "st-unversioned",
  skipped: "st-unversioned",
  conflicted: "st-conflicted",
};

function MergeResultList({ dict, result }: { dict: I18nDict; result: MergeResult }) {
  const t = dict.modals.merge.result;
  const [onlyConflicts, setOnlyConflicts] = useState(false);
  const [showRaw, setShowRaw] = useState(false);

  const counts = useMemo(() => {
    const map = new Map<MergeAction, number>();
    for (const c of result.changes) map.set(c.action, (map.get(c.action) ?? 0) + 1);
    return Array.from(map.entries());
  }, [result]);

  const hasConflicts = result.changes.some((c) => c.action === "conflicted");
  const rows = useMemo(() => {
    const list = onlyConflicts ? result.changes.filter((c) => c.action === "conflicted") : result.changes;
    return [...list].sort(
      (a, b) =>
        Number(b.action === "conflicted") - Number(a.action === "conflicted") ||
        a.path.localeCompare(b.path)
    );
  }, [onlyConflicts, result]);

  return (
    <div className="mg-result">
      <div className="mg-result-bar">
        {counts.map(([action, count]) => (
          <span key={action} className={`st-badge ${ACTION_CSS[action]}`}>
            {t.actions[action]} {count}
          </span>
        ))}
        {hasConflicts && (
          <label className="checkbox-row" style={{ fontSize: 11.8, marginLeft: "auto" }}>
            <input
              type="checkbox"
              checked={onlyConflicts}
              onChange={(e) => setOnlyConflicts(e.target.checked)}
            />
            {t.onlyConflicts}
          </label>
        )}
      </div>
      <div className="mg-result-list">
        <table className="data-table">
          <colgroup>
            <col style={{ width: 84 }} />
            <col />
            <col style={{ width: 190 }} />
          </colgroup>
          <tbody>
            {rows.map((c) => {
              const notes = [
                c.treeConflict && t.treeConflict,
                c.textConflict && t.textConflict,
                c.propConflict && t.propConflict,
              ].filter(Boolean);
              return (
                <tr key={c.path}>
                  <td className="col-meta">
                    <span className={`st-badge ${ACTION_CSS[c.action]}`}>{t.actions[c.action]}</span>
                  </td>
                  <td className="mono" style={{ fontSize: 11.8 }} title={c.path}>
                    {c.path === "." ? `. (${t.root})` : c.path}
                  </td>
                  <td className="col-meta" style={{ color: "var(--text-tertiary)", fontSize: 11.5 }}>
                    {notes.join(" · ")}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <button type="button" className="mg-disclosure" onClick={() => setShowRaw((v) => !v)}>
        {showRaw ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        {t.showRaw}
      </button>
      {showRaw && (
        <div className="preview-output">{[result.stdout, result.stderr].filter((s) => s.trim()).join("\n")}</div>
      )}
    </div>
  );
}

export function MergeModal({
  dict,
  wcPath,
  currentUrl,
  repoRoot,
  initialSourceUrl,
  initialRevRange = "",
  initialReverse = false,
  liveDetail,
  onCancelTask,
  onRun,
  onUpdate,
  onMerged,
  onResolveConflicts,
  onCommit,
  onClose,
}: MergeModalProps) {
  const t = dict.modals.merge;

  const [resuming] = useState(() => !initialSourceUrl && !initialRevRange && interruptedForms.has(wcPath));
  const [form, setForm] = useState<MergeForm>(() => {
    const requested = Boolean(initialSourceUrl || initialRevRange);
    const saved = requested ? undefined : interruptedForms.get(wcPath);
    if (saved) return saved;
    const source = initialSourceUrl ?? (initialReverse ? currentUrl : defaultMergeSource(currentUrl, repoRoot));
    return {
      mode: initialRevRange ? "range" : "reintegrate",
      sourceUrl: source,
      revText: initialRevRange,
      reverse: initialReverse,
      url1: currentUrl,
      rev1: "HEAD",
      url2: source,
      rev2: "HEAD",
      accept: "postpone",
      depth: "",
      whitespace: "",
      ignoreEol: false,
      recordOnly: false,
      force: false,
      ignoreAncestry: false,
      allowMixed: false,
    };
  });
  const [forwardSource, setForwardSource] = useState(initialReverse ? "" : form.sourceUrl);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [running, setRunning] = useState<"dry" | "exec" | "update" | null>(null);
  const [preview, setPreview] = useState<MergeResult | null>(null);
  const [done, setDone] = useState<MergeResult | null>(null);
  const [preflight, setPreflight] = useState<MergePreflight | null>(null);
  const [preflightError, setPreflightError] = useState<string | null>(null);
  const busy = running !== null;

  const patch = (next: Partial<MergeForm>) => {
    setPreview(null);
    setForm((prev) => ({ ...prev, ...next }));
  };

  const { mode, sourceUrl, revText, reverse } = form;
  const isRange = mode === "range";
  const undoing = isRange && reverse;
  const isTwoTree = mode === "two-tree";
  const ownBranch = !isTwoTree && sameUrl(sourceUrl, currentUrl);

  const history = useSourceHistory(sourceUrl, currentUrl, wcPath, !isTwoTree && (!ownBranch || isRange));
  const spans = useMemo(() => parseRevisionText(revText), [revText]);

  const checkWc = useCallback(async () => {
    setPreflight(null);
    setPreflightError(null);
    try {
      setPreflight(await api.mergePreflight(wcPath));
    } catch (err) {
      setPreflightError(formatErrorMessage(err));
    }
  }, [wcPath]);

  useEffect(() => {
    void checkWc();
  }, [checkWc]);

  const previewRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (preview) previewRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [preview]);

  const problem = ((): string | null => {
    const p = t.problem;
    if (isTwoTree) {
      if (!form.url1.trim() || !form.url2.trim()) return p.twoTree;
      if (!isRepoUrl(form.url1) || !isRepoUrl(form.url2)) return p.badUrl;
    } else {
      if (!sourceUrl.trim()) return p.noSource;
      if (!isRepoUrl(sourceUrl)) return p.badUrl;
      if (ownBranch && !undoing && !(isRange && form.ignoreAncestry)) return p.sameSource;
      if (isRange) {
        if (spans === null) return t.revs.invalid;
        if (spans.length === 0) return p.noRevs;
        if (spans.some((s) => s.undo) && spans.some((s) => !s.undo)) return t.revs.mixed;
      }
    }
    if (preflight?.mixedRevisions && !form.allowMixed) return p.mixed;
    return null;
  })();

  const buildOpts = (dryRun: boolean): MergeOptions => ({
    wcPath,
    mode,
    sourceUrl: isTwoTree ? null : sourceUrl.trim(),
    sourceRevRange: isRange ? revText : null,
    url1: isTwoTree ? form.url1.trim() : null,
    rev1: isTwoTree ? form.rev1.trim() : null,
    url2: isTwoTree ? form.url2.trim() : null,
    rev2: isTwoTree ? form.rev2.trim() : null,
    dryRun,
    reverse: undoing,
    recordOnly: form.recordOnly,
    force: form.force,
    allowMixedRevisions: form.allowMixed,
    ignoreAncestry: form.ignoreAncestry && mode !== "reintegrate",
    depth: form.depth || null,
    whitespace: form.whitespace || null,
    ignoreEol: form.ignoreEol,
    accept: form.accept,
  });

  const describeMerge = async (interrupted: boolean): Promise<string> => {
    const target = branchLabel(currentUrl, repoRoot);
    if (isTwoTree) {
      const side = (url: string, rev: string) => `${branchLabel(url, repoRoot)}@${rev.trim() || "HEAD"}`;
      return fmt(t.messageTwoTree, {
        from: side(form.url1, form.rev1),
        to: side(form.url2, form.rev2),
        target,
      });
    }
    const known = knownRevisions(history);
    const skipMerged = history.eligible !== null && !undoing && !form.ignoreAncestry;
    let revisions = isRange
      ? known.filter((r) => spansContain(spans, r) && (!skipMerged || history.eligible?.has(r)))
      : Array.from(history.eligible ?? []);
    if (interrupted && skipMerged) {
      // Only some of the planned revisions made it into the working copy.
      const left = await api.mergeinfo(sourceUrl.trim(), wcPath).catch(() => null);
      if (left) {
        const pending = new Set(left.eligible.map((r) => r.revision));
        revisions = revisions.filter((r) => !pending.has(r));
      }
    }
    return buildMergeMessage(dict, {
      source: branchLabel(sourceUrl, repoRoot),
      target,
      revisions,
      rangeText: isRange && spans ? formatSpans(spans) : undefined,
      known,
      logs: history.entries,
      reverse: undoing,
      recordOnly: form.recordOnly,
    });
  };

  const runMerge = async (dryRun: boolean) => {
    if (busy || problem) return;
    setRunning(dryRun ? "dry" : "exec");
    try {
      const res = await onRun(buildOpts(dryRun));
      if (dryRun) {
        setPreview(res);
        return;
      }
      if (!isTwoTree && !ownBranch) rememberSource(repoRoot, sourceUrl);
      if (res.interrupted) interruptedForms.set(wcPath, form);
      else interruptedForms.delete(wcPath);
      if (res.changes.length > 0) onMerged(await describeMerge(res.interrupted));
      setPreview(null);
      setDone(res);
    } catch {
      // Reported by the caller. The merge may have changed files before failing.
      if (!dryRun) void checkWc();
    } finally {
      setRunning(null);
    }
  };

  const runUpdate = async () => {
    if (busy) return;
    setRunning("update");
    try {
      await onUpdate();
      await checkWc();
      setPreview(null);
      history.reload();
    } finally {
      setRunning(null);
    }
  };

  const setReverse = (next: boolean) => {
    if (next) {
      setForwardSource(sourceUrl);
      patch({ reverse: true, sourceUrl: currentUrl, revText: "" });
    } else {
      patch({
        reverse: false,
        sourceUrl: forwardSource || defaultMergeSource(currentUrl, repoRoot),
        revText: "",
      });
    }
  };

  /** Turns `-12` or `15-10` into the undo switch plus plain numbers. */
  const normalizeRevText = () => {
    if (spans && spans.length > 0 && spans.every((s) => s.undo)) {
      patch({ reverse: true, revText: formatSpans(spans) });
    }
  };

  const continueMerge = () => {
    setDone(null);
    void checkWc();
    history.reload();
  };

  const nothingEligible = !isTwoTree && !undoing && history.eligible?.size === 0 && !history.loading;
  const sourceLabel = isTwoTree
    ? `${branchLabel(form.url1, repoRoot)} … ${branchLabel(form.url2, repoRoot)}`
    : branchLabel(sourceUrl, repoRoot);

  const direction = (
    <div className="mg-direction">
      <div className="mg-end">
        <span className="mg-end-label">{t.from}</span>
        <strong className="mono">{sourceLabel || t.noSource}</strong>
      </div>
      <ArrowRight size={16} className="mg-arrow" />
      <div className="mg-end">
        <span className="mg-end-label">
          {t.into} · {t.wcTarget}
        </span>
        <strong className="mono" title={wcPath}>{branchLabel(currentUrl, repoRoot)}</strong>
      </div>
    </div>
  );

  const doneView = done && (
    <>
      {direction}
      {done.changes.length === 0 ? (
        <div className="alert-box info">{t.result.nothing}</div>
      ) : done.interrupted ? (
        <div className="alert-box">
          <strong>{t.result.interruptedTitle}</strong>
          <div>{t.result.interruptedHint}</div>
        </div>
      ) : done.conflicts.length > 0 ? (
        <div className="alert-box">
          <strong>{fmt(t.result.conflictTitle, { count: done.conflicts.length })}</strong>
          <div>{t.result.conflictHint}</div>
        </div>
      ) : (
        <div className="alert-box success">
          <strong>{t.result.doneTitle}</strong>
          <div>{t.result.doneHint}</div>
        </div>
      )}
      {done.changes.length > 0 && <MergeResultList dict={dict} result={done} />}
    </>
  );

  const checks = (
    <div className="mg-checks">
      {preflightError ? (
        <div className="alert-box">{fmt(t.check.failed, { error: preflightError })}</div>
      ) : !preflight ? (
        <div className="mg-check-note">
          <Spinner size={12} />
          <span>{t.check.running}</span>
        </div>
      ) : (
        <>
          {(preflight.mixedRevisions || preflight.behindHead) && (
            <div className="alert-box mg-check-action">
              <span>
                {preflight.mixedRevisions
                  ? fmt(t.check.mixed, { min: preflight.minRevision, max: preflight.maxRevision })
                  : t.check.behind}
              </span>
              <button type="button" className="btn sm" disabled={busy} onClick={() => void runUpdate()}>
                {running === "update" && <Spinner size={12} />}
                <span>{running === "update" ? t.check.updating : t.check.updateNow}</span>
              </button>
            </div>
          )}
          {preflight.conflictedCount > 0 && (
            <div className="alert-box error">
              {fmt(t.check.conflicted, { count: preflight.conflictedCount })}
            </div>
          )}
          {preflight.modifiedCount > 0 && (
            <div className={resuming ? "alert-box info" : "alert-box"}>
              {fmt(resuming ? t.check.resuming : t.check.modified, { count: preflight.modifiedCount })}
            </div>
          )}
          {!preflight.mixedRevisions &&
            !preflight.behindHead &&
            preflight.conflictedCount === 0 &&
            preflight.modifiedCount === 0 && <div className="alert-box success">{t.check.ready}</div>}
        </>
      )}
    </div>
  );

  const modes: Array<{ key: MergeMode; label: string; hint: string }> = [
    { key: "reintegrate", label: t.modeWhole, hint: t.modeWholeHint },
    { key: "range", label: t.modeRange, hint: t.modeRangeHint },
    { key: "two-tree", label: t.modeTwoTree, hint: t.modeTwoTreeHint },
  ];

  const treeSide = (n: 1 | 2) => {
    const urlKey = n === 1 ? "url1" : "url2";
    const revKey = n === 1 ? "rev1" : "rev2";
    return (
      <div className="mg-tree-side">
        <div className="form-field">
          <label className="form-label">{n === 1 ? t.url1 : t.url2}</label>
          <BranchPicker
            dict={dict}
            value={form[urlKey]}
            onChange={(url) => patch({ [urlKey]: url })}
            currentUrl={currentUrl}
            repoRoot={repoRoot}
            allowCurrent
            disabled={busy}
            ariaLabel={n === 1 ? t.url1 : t.url2}
          />
        </div>
        <div className="form-field">
          <label className="form-label">{n === 1 ? t.rev1 : t.rev2}</label>
          <RevisionPicker
            dict={dict}
            value={form[revKey]}
            onChange={(rev) => patch({ [revKey]: rev })}
            target={form[urlKey].trim() || currentUrl}
            presets={["HEAD"]}
            format="numeric"
            placeholder="HEAD"
            disabled={busy}
          />
        </div>
      </div>
    );
  };

  const check = (key: "ignoreEol" | "recordOnly" | "force" | "ignoreAncestry" | "allowMixed", label: string) => (
    <label className="checkbox-row">
      <input
        type="checkbox"
        checked={form[key]}
        disabled={busy}
        onChange={(e) => patch({ [key]: e.target.checked })}
      />
      {label}
    </label>
  );

  const formView = (
    <>
      {direction}
      {checks}

      <div className="form-field">
        <div className="segmented" style={{ alignSelf: "flex-start" }}>
          {modes.map((m) => (
            <button
              key={m.key}
              type="button"
              className={`seg-btn ${mode === m.key ? "active" : ""}`}
              disabled={busy}
              onClick={() => patch({ mode: m.key })}
            >
              {m.label}
            </button>
          ))}
        </div>
        <div className="form-hint">{modes.find((m) => m.key === mode)?.hint}</div>
      </div>

      {isTwoTree ? (
        <>
          {treeSide(1)}
          {treeSide(2)}
        </>
      ) : (
        <>
          <div className="form-field">
            <label className="form-label">{t.sourceUrl}</label>
            <BranchPicker
              dict={dict}
              value={sourceUrl}
              onChange={(url) => patch({ sourceUrl: url, revText: "" })}
              currentUrl={currentUrl}
              repoRoot={repoRoot}
              allowCurrent={undoing}
              disabled={busy}
              ariaLabel={t.sourceUrl}
            />
          </div>

          {isRange && (
            <div className="form-field">
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={reverse}
                  disabled={busy}
                  onChange={(e) => setReverse(e.target.checked)}
                />
                {t.revs.reverse}
              </label>
              {reverse && <div className="form-hint">{t.revs.reverseHint}</div>}
              <input
                className="input mono"
                value={revText}
                disabled={busy}
                spellCheck={false}
                aria-label={t.revs.label}
                placeholder={t.revs.placeholder}
                onChange={(e) => patch({ revText: e.target.value })}
                onBlur={normalizeRevText}
              />
            </div>
          )}

          {!isRepoUrl(sourceUrl) || (ownBranch && !isRange) ? null : nothingEligible && !isRange ? (
            <div className="alert-box info">{t.revs.noneEligible}</div>
          ) : isRange ? (
            <MergeRevisionList
              dict={dict}
              history={history}
              reverse={reverse}
              disabled={busy}
              text={revText}
              onTextChange={(text) => patch({ revText: text })}
            />
          ) : (
            <MergeRevisionList dict={dict} history={history} reverse={false} disabled={busy} />
          )}
        </>
      )}

      <div className="form-field">
        <label className="form-label" htmlFor="mg-accept">{t.accept}</label>
        <select
          id="mg-accept"
          className="select"
          value={form.accept}
          disabled={busy}
          onChange={(e) => patch({ accept: e.target.value })}
        >
          <option value="postpone">{t.acceptPostpone}</option>
          <option value="mine-conflict">{t.acceptMineConflict}</option>
          <option value="theirs-conflict">{t.acceptTheirsConflict}</option>
          <option value="mine-full">{t.acceptMineFull}</option>
          <option value="theirs-full">{t.acceptTheirsFull}</option>
        </select>
      </div>

      <button type="button" className="mg-disclosure" onClick={() => setShowAdvanced((v) => !v)}>
        {showAdvanced ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        {t.advanced}
      </button>
      {showAdvanced && (
        <div className="mg-advanced">
          <div className="form-grid-2">
            <div className="form-field">
              <label className="form-label" htmlFor="mg-depth">{t.depth}</label>
              <select
                id="mg-depth"
                className="select"
                value={form.depth}
                disabled={busy}
                onChange={(e) => patch({ depth: e.target.value })}
              >
                <option value="">{t.depthDefault}</option>
                <option value="infinity">{t.depthInfinity}</option>
                <option value="immediates">{t.depthImmediates}</option>
                <option value="files">{t.depthFiles}</option>
                <option value="empty">{t.depthEmpty}</option>
              </select>
            </div>
            <div className="form-field">
              <label className="form-label" htmlFor="mg-ws">{t.whitespace}</label>
              <select
                id="mg-ws"
                className="select"
                value={form.whitespace}
                disabled={busy}
                onChange={(e) => patch({ whitespace: e.target.value as MergeForm["whitespace"] })}
              >
                <option value="">{t.whitespaceNone}</option>
                <option value="change">{t.whitespaceChange}</option>
                <option value="all">{t.whitespaceAll}</option>
              </select>
            </div>
          </div>
          {check("ignoreEol", t.ignoreEol)}
          {check("recordOnly", t.recordOnly)}
          {check("force", t.force)}
          {mode !== "reintegrate" && check("ignoreAncestry", t.ignoreAncestry)}
          {check("allowMixed", t.allowMixed)}
        </div>
      )}

      {preview && (
        <div className="form-field" ref={previewRef}>
          <label className="form-label">{t.result.previewTitle}</label>
          {preview.changes.length === 0 ? (
            <div className="alert-box info">{t.result.previewNothing}</div>
          ) : (
            <>
              {preview.interrupted && <div className="alert-box">{t.result.previewStops}</div>}
              <MergeResultList dict={dict} result={preview} />
            </>
          )}
        </div>
      )}
    </>
  );

  return (
    <div className="modal-backdrop" onClick={() => !busy && onClose()}>
      <div className="modal-dialog wide" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2>{t.title}</h2>
          <button className="mini-icon-btn" disabled={busy} onClick={onClose}><X size={16} /></button>
        </div>

        {busy && (
          <ModalProgressStrip
            label={
              running === "dry"
                ? dict.loading.dryRunningMerge
                : running === "update"
                ? dict.loading.updating
                : dict.loading.merging
            }
            detail={liveDetail}
            cancelLabel={dict.activity.cancel}
            onCancel={onCancelTask}
          />
        )}

        <div className="modal-body">{done ? doneView : formView}</div>

        {done ? (
          <div className="modal-footer">
            <button className="btn" onClick={onClose}>{dict.common.close}</button>
            {done.interrupted && done.conflicts.length === 0 && (
              <button className="btn primary" onClick={continueMerge}>{t.continueBtn}</button>
            )}
            {done.conflicts.length > 0 ? (
              <button className="btn primary" onClick={() => onResolveConflicts(done.conflicts, done.interrupted)}>
                {t.resolveBtn} ({done.conflicts.length})
              </button>
            ) : (
              done.changes.length > 0 &&
              !done.interrupted && (
                <button className="btn primary" onClick={onCommit}>{t.commitBtn}</button>
              )
            )}
          </div>
        ) : (
          <div className="modal-footer">
            {problem && <span className="mg-problem">{problem}</span>}
            <button className="btn" disabled={busy} onClick={onClose}>{dict.common.cancel}</button>
            <button className="btn" disabled={busy || Boolean(problem)} onClick={() => void runMerge(true)}>
              {running === "dry" && <Spinner size={13} />}
              <span>{t.dryRunBtn}</span>
            </button>
            <button
              className="btn primary"
              disabled={busy || Boolean(problem)}
              onClick={() => void runMerge(false)}
            >
              {running === "exec" && <Spinner size={13} />}
              <span>{undoing ? t.reverseBtn : t.executeBtn}</span>
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
