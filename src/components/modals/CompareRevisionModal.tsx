import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeftRight,
  GitCompare,
  History,
  PanelLeftClose,
  PanelLeftOpen,
  RefreshCw,
  X,
} from "lucide-react";
import type { I18nDict } from "../../i18n/zh";
import type { CompareRevisionResult, LogEntry } from "../../types/svn";
import { formatShortDate, joinPath, splitForMiddleEllipsis } from "../../lib/format";
import { api } from "../../lib/tauri";
import { openDiffSideInExternalApp } from "../../lib/openDiffFile";
import { DiffViewer, type DiffCompareContext, type DiffSideOpenConfig } from "../DiffViewer";
import { IndeterminateBar, Spinner, ViewSkeleton } from "../LoadingUI";
import { RevisionPicker } from "../RevisionPicker";

interface CompareRevisionModalProps {
  dict: I18nDict;
  /** Local working copy root; empty string when comparing a remote-only file from RepoBrowser. */
  wcPath: string;
  relPath: string;
  repoTargetUrl?: string | null;
  initialRevision?: string | null;
  initialRightRevision?: string | null;
  showFullFile: boolean;
  onToggleShowFullFile: () => void;
  platform: string;
  externalEditor?: string | null;
  onError: (err: unknown) => void;
  onClose: () => void;
}

const LEFT_PRESETS = ["BASE", "PREV", "HEAD"] as const;

function normalizeDisplayRev(raw: string): string {
  const t = raw.trim();
  if (!t) return "";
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
  initialRightRevision,
  showFullFile,
  onToggleShowFullFile,
  platform,
  externalEditor,
  onError,
  onClose,
}: CompareRevisionModalProps) {
  const hasWc = Boolean(wcPath && wcPath.trim());
  const defaultRight = initialRightRevision?.trim()
    ? normalizeDisplayRev(initialRightRevision)
    : hasWc
    ? "WORKING"
    : "HEAD";

  const [leftInput, setLeftInput] = useState(
    initialRevision ? normalizeDisplayRev(initialRevision) : "PREV"
  );
  const [rightInput, setRightInput] = useState(defaultRight);
  const [activeLeftRev, setActiveLeftRev] = useState<string | null>(
    initialRevision ? normalizeDisplayRev(initialRevision) : null
  );
  const [activeRightRev, setActiveRightRev] = useState<string>(defaultRight);
  const [pickSide, setPickSide] = useState<"left" | "right">("left");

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
  const leftInputRef = useRef<HTMLInputElement>(null);

  const [pathHead, pathTail] = useMemo(
    () => splitForMiddleEllipsis(relPath, "path"),
    [relPath]
  );

  const rightPresets = useMemo(
    () => (hasWc ? (["WORKING", "HEAD", "BASE"] as const) : (["HEAD", "PREV"] as const)),
    [hasWc]
  );

  const runCompare = async (
    leftRev: string,
    rightRev = rightInput,
    ws = ignoreWs,
    full = showFullFile
  ) => {
    const trimmedLeft = leftRev.trim();
    const trimmedRight = rightRev.trim() || (hasWc ? "WORKING" : "HEAD");
    if (!trimmedLeft) return;
    compareReqIdRef.current += 1;
    const reqId = compareReqIdRef.current;
    const displayLeft = normalizeDisplayRev(trimmedLeft);
    const displayRight = normalizeDisplayRev(trimmedRight);
    setLeftInput(displayLeft);
    setRightInput(displayRight);
    setActiveLeftRev(displayLeft);
    setActiveRightRev(displayRight);
    setComparing(true);
    setErrorMsg(null);
    try {
      const res = await api.compareFileRevision(
        wcPath,
        relPath,
        trimmedLeft,
        repoTargetUrl ?? null,
        ws,
        full,
        null,
        displayRight === "WORKING" ? null : trimmedRight
      );
      if (reqId !== compareReqIdRef.current) return;
      setResult(res);
      setActiveLeftRev(res.leftLabel);
      setActiveRightRev(res.rightLabel);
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
    const historyTarget = repoTargetUrl?.trim() || (hasWc ? joinPath(wcPath, relPath) : relPath);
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
      void runCompare(initialRevision, defaultRight, false, showFullFile);
    } else if (!hasWc) {
      void runCompare("PREV", defaultRight, false, showFullFile);
    } else {
      setTimeout(() => {
        leftInputRef.current?.focus();
        leftInputRef.current?.select();
      }, 40);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wcPath, relPath, repoTargetUrl, initialRevision, initialRightRevision]);

  const swapSides = () => {
    const nextLeft = rightInput.trim();
    const nextRight = leftInput.trim();
    if (!nextLeft || !nextRight) return;
    // Left side cannot be WORKING in SVN revision compare; only swap if both are SVN revisions
    if (nextLeft.toUpperCase() === "WORKING") {
      return;
    }
    setLeftInput(nextLeft);
    setRightInput(nextRight);
    void runCompare(nextLeft, nextRight, ignoreWs, showFullFile);
  };

  const applyHistoryRev = (revStr: string, side: "left" | "right") => {
    if (side === "left") {
      setLeftInput(normalizeDisplayRev(revStr));
      void runCompare(revStr, rightInput, ignoreWs, showFullFile);
    } else {
      setRightInput(normalizeDisplayRev(revStr));
      void runCompare(leftInput, revStr, ignoreWs, showFullFile);
    }
  };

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
    const rightIsWorking = result.rightLabel === "WORKING";
    const leftAvailable =
      result.status !== "missing_in_revision" &&
      result.status !== "missing_in_both" &&
      result.status !== "unversioned";
    const rightAvailable =
      result.status !== "missing_in_wc" &&
      result.status !== "missing_in_right" &&
      result.status !== "missing_in_both";
    const baseCatTarget = repoTargetUrl?.trim() || (hasWc ? joinPath(wcPath, relPath) : relPath);
    return {
      leftLabel: result.leftLabel,
      rightLabel: rightIsWorking ? dict.diff.workingCopyLabel : result.rightLabel,
      leftAvailable,
      rightAvailable,
      leftReadOnly: true,
      rightReadOnly: !rightIsWorking,
      externalEditor,
      onOpenSide: async (side, mode) => {
        try {
          if (side === "left") {
            await openDiffSideInExternalApp(
              {
                wcPath: hasWc ? wcPath : null,
                target: baseCatTarget,
                relPath,
                revision: result.leftLabel,
              },
              mode,
              { platform, pickerTitle: dict.diff.openWithPickerTitle }
            );
          } else {
            await openDiffSideInExternalApp(
              {
                wcPath: hasWc ? wcPath : null,
                target: rightIsWorking ? joinPath(wcPath, relPath) : baseCatTarget,
                relPath,
                revision: rightIsWorking ? null : result.rightLabel,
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
  }, [result, hasWc, wcPath, relPath, repoTargetUrl, platform, externalEditor, dict.diff, onError]);

  const canSwap = rightInput.trim().toUpperCase() !== "WORKING" && Boolean(leftInput.trim() && rightInput.trim());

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

        {/* Dual Revision Picker Bar (Left Rev vs Right Rev / WORKING) */}
        <div className="compare-bar">
          <div className="compare-bar-group">
            <span className="compare-bar-label">{dict.compare.leftRevLabel}</span>
            <RevisionPicker
              dict={dict}
              inputRef={leftInputRef}
              size="sm"
              style={{ width: 152 }}
              target={repoTargetUrl?.trim() || (hasWc ? joinPath(wcPath, relPath) : relPath)}
              presets={hasWc ? LEFT_PRESETS : (["PREV", "HEAD"] as const)}
              format="r-prefixed"
              placeholder={dict.compare.revPlaceholder}
              value={leftInput}
              disabled={comparing}
              onFocusInput={() => setPickSide("left")}
              onChange={setLeftInput}
              onCommit={(val) => {
                if (!comparing && val.trim()) {
                  void runCompare(val, rightInput, ignoreWs, showFullFile);
                }
              }}
              onError={onError}
            />
            <div className="compare-bar-presets">
              {LEFT_PRESETS.map((preset) => (
                <button
                  key={`l-${preset}`}
                  type="button"
                  className={`chip mono ${activeLeftRev === preset ? "active" : ""}`}
                  disabled={comparing}
                  onClick={() => void runCompare(preset, rightInput, ignoreWs, showFullFile)}
                >
                  {preset}
                </button>
              ))}
            </div>
          </div>

          <button
            type="button"
            className="btn sm ghost"
            disabled={comparing || !canSwap}
            onClick={swapSides}
            title={dict.compare.swapRevs}
            style={{ padding: "0 6px" }}
          >
            <ArrowLeftRight size={13} />
          </button>

          <div className="compare-bar-group">
            <span className="compare-bar-label">{dict.compare.rightRevLabel}</span>
            <RevisionPicker
              dict={dict}
              size="sm"
              style={{ width: 152 }}
              target={repoTargetUrl?.trim() || (hasWc ? joinPath(wcPath, relPath) : relPath)}
              presets={rightPresets}
              format="r-prefixed"
              placeholder={dict.compare.rightRevPlaceholder}
              value={rightInput}
              disabled={comparing}
              onFocusInput={() => setPickSide("right")}
              onChange={setRightInput}
              onCommit={(val) => {
                if (!comparing && leftInput.trim()) {
                  void runCompare(leftInput, val, ignoreWs, showFullFile);
                }
              }}
              onError={onError}
            />
            <div className="compare-bar-presets">
              {rightPresets.map((preset) => (
                <button
                  key={`r-${preset}`}
                  type="button"
                  className={`chip mono ${activeRightRev === preset ? "active" : ""}`}
                  disabled={comparing}
                  onClick={() => void runCompare(leftInput, preset, ignoreWs, showFullFile)}
                >
                  {preset === "WORKING" ? dict.diff.workingCopyLabel : preset}
                </button>
              ))}
            </div>
          </div>

          <button
            className="btn sm primary"
            disabled={comparing || !leftInput.trim() || !rightInput.trim()}
            onClick={() => void runCompare(leftInput, rightInput, ignoreWs, showFullFile)}
            style={{ marginLeft: "auto" }}
          >
            {comparing ? <Spinner size={12} /> : <GitCompare size={12} />}
            <span>{comparing ? dict.compare.comparing : dict.compare.runBtn}</span>
          </button>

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
              <div className="compare-history-pick-row">
                <div className="segmented" style={{ width: "100%" }}>
                  <button
                    type="button"
                    className={`seg-btn ${pickSide === "left" ? "active" : ""}`}
                    style={{ flex: 1, justifyContent: "center" }}
                    onClick={() => setPickSide("left")}
                  >
                    {dict.compare.pickForLeft}
                  </button>
                  <button
                    type="button"
                    className={`seg-btn ${pickSide === "right" ? "active" : ""}`}
                    style={{ flex: 1, justifyContent: "center" }}
                    onClick={() => setPickSide("right")}
                  >
                    {dict.compare.pickForRight}
                  </button>
                </div>
              </div>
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
                    const isLeft = activeLeftRev === revTag;
                    const isRight = activeRightRev === revTag;
                    const firstLine = entry.message.split("\n")[0] || "(no message)";
                    return (
                      <div
                        key={entry.revision}
                        role="button"
                        tabIndex={0}
                        className={`compare-history-item ${isLeft || isRight ? "active" : ""}`}
                        onClick={() => applyHistoryRev(String(entry.revision), pickSide)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            applyHistoryRev(String(entry.revision), pickSide);
                          }
                        }}
                        title={`${revTag} · ${entry.author} · ${formatShortDate(entry.date)}\n${entry.message}`}
                      >
                        <div className="compare-history-item-top">
                          <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                            <span className="mono compare-history-rev">{revTag}</span>
                            {isLeft && (
                              <span className="diff-side-badge left">{dict.diff.leftPrefix}</span>
                            )}
                            {isRight && (
                              <span className="diff-side-badge right">{dict.diff.rightPrefix}</span>
                            )}
                          </span>
                          <span className="compare-history-quick-btns">
                            <button
                              type="button"
                              className="compare-quick-pill"
                              onClick={(ev) => {
                                ev.stopPropagation();
                                applyHistoryRev(String(entry.revision), "left");
                              }}
                              title={dict.compare.pickForLeft}
                            >
                              {dict.compare.setLeft}
                            </button>
                            <button
                              type="button"
                              className="compare-quick-pill"
                              onClick={(ev) => {
                                ev.stopPropagation();
                                applyHistoryRev(String(entry.revision), "right");
                              }}
                              title={dict.compare.pickForRight}
                            >
                              {dict.compare.setRight}
                            </button>
                          </span>
                          <span className="compare-history-date mono">
                            {formatShortDate(entry.date)}
                          </span>
                        </div>
                        <div className="compare-history-msg">{firstLine}</div>
                        {entry.author && (
                          <div className="compare-history-author">{entry.author}</div>
                        )}
                      </div>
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
                  if (activeLeftRev) {
                    void runCompare(activeLeftRev, activeRightRev, next, showFullFile);
                  }
                }}
                onToggleShowFullFile={() => {
                  const next = !showFullFile;
                  onToggleShowFullFile();
                  if (activeLeftRev) {
                    void runCompare(activeLeftRev, activeRightRev, ignoreWs, next);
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
