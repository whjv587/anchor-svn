import { useEffect, useMemo, useRef, useState } from "react";
import { GitCompare, History, PanelLeftClose, PanelLeftOpen, RefreshCw, X } from "lucide-react";
import type { I18nDict } from "../../i18n/zh";
import type { CompareRevisionResult, LogEntry } from "../../types/svn";
import { formatShortDate, joinPath, splitForMiddleEllipsis } from "../../lib/format";
import { api } from "../../lib/tauri";
import { openDiffSideInExternalApp } from "../../lib/openDiffFile";
import { DiffViewer, type DiffCompareContext, type DiffSideOpenConfig } from "../DiffViewer";
import { IndeterminateBar, Spinner, ViewSkeleton } from "../LoadingUI";

interface CompareRevisionModalProps {
  dict: I18nDict;
  wcPath: string;
  relPath: string;
  repoTargetUrl?: string | null;
  initialRevision?: string | null;
  showFullFile: boolean;
  onToggleShowFullFile: () => void;
  platform: string;
  externalEditor?: string | null;
  onError: (err: unknown) => void;
  onClose: () => void;
}

const PRESET_REVS = ["BASE", "PREV", "HEAD"] as const;

function normalizeDisplayRev(raw: string): string {
  const t = raw.trim();
  if (/^\d+$/.test(t)) return `r${t}`;
  if (/^[rR]\d+$/.test(t)) return `r${t.slice(1)}`;
  return t.toUpperCase();
}

export function CompareRevisionModal({
  dict,
  wcPath,
  relPath,
  repoTargetUrl,
  initialRevision,
  showFullFile,
  onToggleShowFullFile,
  platform,
  externalEditor,
  onError,
  onClose,
}: CompareRevisionModalProps) {
  const [revInput, setRevInput] = useState(
    initialRevision ? normalizeDisplayRev(initialRevision) : "PREV"
  );
  const [activeRev, setActiveRev] = useState<string | null>(
    initialRevision ? normalizeDisplayRev(initialRevision) : null
  );
  const [ignoreWs, setIgnoreWs] = useState(false);
  const [comparing, setComparing] = useState(false);
  const [result, setResult] = useState<CompareRevisionResult | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [historyOpen, setHistoryOpen] = useState(true);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyLogs, setHistoryLogs] = useState<LogEntry[]>([]);
  const [historyError, setHistoryError] = useState<string | null>(null);

  const compareReqIdRef = useRef(0);
  const historyReqIdRef = useRef(0);
  const revInputRef = useRef<HTMLInputElement>(null);

  const [pathHead, pathTail] = useMemo(
    () => splitForMiddleEllipsis(relPath, "path"),
    [relPath]
  );

  const runCompare = async (rev: string, ws = ignoreWs, full = showFullFile) => {
    const trimmed = rev.trim();
    if (!trimmed) return;
    compareReqIdRef.current += 1;
    const reqId = compareReqIdRef.current;
    const display = normalizeDisplayRev(trimmed);
    setRevInput(display);
    setActiveRev(display);
    setComparing(true);
    setErrorMsg(null);
    try {
      const res = await api.compareFileRevision(
        wcPath,
        relPath,
        trimmed,
        repoTargetUrl ?? null,
        ws,
        full
      );
      if (reqId !== compareReqIdRef.current) return;
      setResult(res);
      setActiveRev(res.revision);
    } catch (err) {
      if (reqId !== compareReqIdRef.current) return;
      setResult(null);
      const msg =
        typeof err === "object" && err && "details" in err
          ? JSON.stringify((err as { details?: unknown }).details)
          : String(err);
      setErrorMsg(msg);
      onError(err);
    } finally {
      if (reqId === compareReqIdRef.current) {
        setComparing(false);
      }
    }
  };

  const loadHistory = async () => {
    historyReqIdRef.current += 1;
    const reqId = historyReqIdRef.current;
    setHistoryLoading(true);
    setHistoryError(null);
    const historyTarget = repoTargetUrl?.trim() || joinPath(wcPath, relPath);
    try {
      const logs = await api.log(historyTarget, 50, null, null, false, false, null);
      if (reqId !== historyReqIdRef.current) return;
      setHistoryLogs(logs);
    } catch (err) {
      if (reqId !== historyReqIdRef.current) return;
      setHistoryLogs([]);
      const msg =
        typeof err === "object" && err && "kind" in err && (err as { kind?: string }).kind === "Cancelled"
          ? null
          : dict.compare.historyEmpty;
      setHistoryError(msg);
    } finally {
      if (reqId === historyReqIdRef.current) {
        setHistoryLoading(false);
      }
    }
  };

  useEffect(() => {
    void loadHistory();
    if (initialRevision && initialRevision.trim()) {
      void runCompare(initialRevision, false, showFullFile);
    } else {
      setTimeout(() => {
        revInputRef.current?.focus();
        revInputRef.current?.select();
      }, 40);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wcPath, relPath, repoTargetUrl, initialRevision]);

  const compareContext: DiffCompareContext | null = useMemo(() => {
    if (!result) return null;
    return {
      leftLabel: result.leftLabel,
      rightLabel: result.rightLabel,
      revision: result.revision,
      status: result.status,
      oldBytes: result.oldBytes,
      newBytes: result.newBytes,
      note: result.note,
    };
  }, [result]);

  const openSideConfig: DiffSideOpenConfig | null = useMemo(() => {
    if (!result) return null;
    const leftAvailable =
      result.status !== "missing_in_revision" && result.status !== "unversioned";
    const rightAvailable = result.status !== "missing_in_wc";
    return {
      leftLabel: result.leftLabel,
      rightLabel: dict.diff.workingCopyLabel,
      leftAvailable,
      rightAvailable,
      leftReadOnly: true,
      rightReadOnly: false,
      externalEditor,
      onOpenSide: async (side, mode) => {
        try {
          if (side === "left") {
            await openDiffSideInExternalApp(
              {
                wcPath,
                target: repoTargetUrl?.trim() || joinPath(wcPath, relPath),
                relPath,
                revision: result.revision,
              },
              mode,
              { platform, pickerTitle: dict.diff.openWithPickerTitle }
            );
          } else {
            await openDiffSideInExternalApp(
              {
                wcPath,
                target: joinPath(wcPath, relPath),
                relPath,
                revision: null,
              },
              mode,
              { platform, pickerTitle: dict.diff.openWithPickerTitle }
            );
          }
        } catch (err) {
          onError(err);
        }
      },
    };
  }, [result, wcPath, relPath, repoTargetUrl, platform, externalEditor, dict.diff, onError]);

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal-dialog compare-modal-dialog">
        <div className="modal-header">
          <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0, flex: 1 }}>
            <GitCompare size={16} style={{ color: "var(--accent)", flexShrink: 0 }} />
            <h3 style={{ flexShrink: 0 }}>{dict.compare.title}</h3>
            <span className="compare-file-pill mono" title={relPath}>
              <span className="mid-ellipsis">
                <span className="mid-ellipsis-head">{pathHead}</span>
                {pathTail && <span className="mid-ellipsis-tail">{pathTail}</span>}
              </span>
            </span>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
            <button
              className={`btn sm ${historyOpen ? "active" : ""}`}
              onClick={() => setHistoryOpen((v) => !v)}
              title={dict.compare.historyTitle}
            >
              {historyOpen ? <PanelLeftClose size={13} /> : <PanelLeftOpen size={13} />}
              <span>{dict.compare.historyToggle}</span>
            </button>
            <button className="btn sm ghost" onClick={onClose} title={dict.common.close}>
              <X size={15} />
            </button>
          </div>
        </div>

        {/* Revision picker bar */}
        <div className="compare-bar">
          <div className="compare-bar-group">
            <span className="compare-bar-label">{dict.compare.revLabel}</span>
            <input
              ref={revInputRef}
              className="input sm mono"
              style={{ width: 220 }}
              placeholder={dict.compare.revPlaceholder}
              value={revInput}
              onChange={(e) => setRevInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !comparing && revInput.trim()) {
                  void runCompare(revInput, ignoreWs, showFullFile);
                }
              }}
            />
            <button
              className="btn sm primary"
              disabled={comparing || !revInput.trim()}
              onClick={() => void runCompare(revInput, ignoreWs, showFullFile)}
            >
              {comparing ? <Spinner size={12} /> : <GitCompare size={12} />}
              <span>{comparing ? dict.compare.comparing : dict.compare.runBtn}</span>
            </button>
          </div>

          <div className="compare-bar-presets">
            {PRESET_REVS.map((preset) => (
              <button
                key={preset}
                className={`chip mono ${activeRev === preset ? "active" : ""}`}
                disabled={comparing}
                onClick={() => void runCompare(preset, ignoreWs, showFullFile)}
              >
                {preset}
              </button>
            ))}
          </div>

          {comparing && <IndeterminateBar subtle className="overlay-bar" />}
        </div>

        {/* Main Split: History Sidebar + DiffViewer */}
        <div className="compare-modal-body">
          {historyOpen && (
            <aside className="compare-history-pane">
              <div className="compare-history-header">
                <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                  <History size={13} style={{ color: "var(--accent)" }} />
                  <strong>{dict.compare.historyTitle}</strong>
                </span>
                <button
                  className="btn sm ghost"
                  style={{ height: 22, padding: "0 6px" }}
                  disabled={historyLoading}
                  onClick={() => void loadHistory()}
                  title={dict.common.refresh}
                >
                  <RefreshCw size={11} className={historyLoading ? "spin" : ""} />
                </button>
              </div>
              <div className="compare-history-hint">{dict.compare.historyHint}</div>
              <div className="list-scroll compare-history-list">
                {historyLoading ? (
                  <ViewSkeleton variant="cards" label={dict.compare.historyLoading} rows={6} />
                ) : historyLogs.length === 0 ? (
                  <div className="empty-state" style={{ padding: 18, fontSize: 12 }}>
                    <span>{historyError || dict.compare.historyEmpty}</span>
                  </div>
                ) : (
                  historyLogs.map((entry) => {
                    const revTag = `r${entry.revision}`;
                    const isSelected = activeRev === revTag;
                    const firstLine = entry.message.split("\n")[0] || "(no message)";
                    return (
                      <button
                        key={entry.revision}
                        type="button"
                        className={`compare-history-item ${isSelected ? "active" : ""}`}
                        onClick={() =>
                          void runCompare(String(entry.revision), ignoreWs, showFullFile)
                        }
                        title={`${revTag} · ${entry.author} · ${formatShortDate(entry.date)}\n${entry.message}`}
                      >
                        <div className="compare-history-item-top">
                          <span className="mono compare-history-rev">{revTag}</span>
                          <span className="compare-history-date mono">
                            {formatShortDate(entry.date)}
                          </span>
                        </div>
                        <div className="compare-history-msg">{firstLine}</div>
                        {entry.author && (
                          <div className="compare-history-author">{entry.author}</div>
                        )}
                      </button>
                    );
                  })
                )}
              </div>
            </aside>
          )}

          <div className="compare-diff-pane">
            {errorMsg && !comparing && !result ? (
              <div className="compare-status-card warn">
                <strong>{dict.compare.title}</strong>
                <p>{errorMsg}</p>
              </div>
            ) : (
              <DiffViewer
                dict={dict}
                diff={result?.diff ?? null}
                imageDiff={result?.imageDiff ?? null}
                loading={comparing}
                ignoreWhitespace={ignoreWs}
                showFullFile={showFullFile}
                compareContext={compareContext}
                openSideConfig={openSideConfig}
                emptyLabel={dict.compare.selectPrompt}
                onToggleIgnoreWhitespace={() => {
                  const next = !ignoreWs;
                  setIgnoreWs(next);
                  if (activeRev) {
                    void runCompare(activeRev, next, showFullFile);
                  }
                }}
                onToggleShowFullFile={() => {
                  const next = !showFullFile;
                  onToggleShowFullFile();
                  if (activeRev) {
                    void runCompare(activeRev, ignoreWs, next);
                  }
                }}
              />
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
