import { useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowDown,
  ArrowLeftRight,
  ArrowUp,
  CheckCircle2,
  Columns2,
  FileWarning,
  GitCompare,
  Info,
  Rows3,
} from "lucide-react";
import type { I18nDict } from "../i18n/zh";
import { fmt } from "../i18n";
import type {
  CompareRevisionStatus,
  DiffHunk,
  DiffLine,
  DiffResult,
  ImageDiffData,
} from "../types/svn";
import { formatBytes } from "../lib/format";
import { IndeterminateBar, ViewSkeleton } from "./LoadingUI";

export interface DiffCompareContext {
  leftLabel: string;
  rightLabel: string;
  revision: string;
  status: CompareRevisionStatus;
  oldBytes?: number | null;
  newBytes?: number | null;
  note?: string | null;
}

interface DiffViewerProps {
  dict: I18nDict;
  diff: DiffResult | null;
  imageDiff?: ImageDiffData | null;
  loading?: boolean;
  ignoreWhitespace: boolean;
  onToggleIgnoreWhitespace?: () => void;
  pristineOnDemand?: boolean;
  emptyLabel?: string;
  compareContext?: DiffCompareContext | null;
  onCompareWithRevision?: () => void;
}

interface SidePair {
  left: DiffLine | null;
  right: DiffLine | null;
}

function pairHunkLines(lines: DiffLine[]): SidePair[] {
  const pairs: SidePair[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.kind === "context" || line.kind === "meta") {
      pairs.push({ left: line, right: line });
      i += 1;
      continue;
    }
    if (line.kind === "delete") {
      const dels: DiffLine[] = [];
      while (i < lines.length && lines[i].kind === "delete") {
        dels.push(lines[i]);
        i += 1;
      }
      const adds: DiffLine[] = [];
      while (i < lines.length && lines[i].kind === "add") {
        adds.push(lines[i]);
        i += 1;
      }
      const count = Math.max(dels.length, adds.length);
      for (let k = 0; k < count; k += 1) {
        pairs.push({ left: dels[k] ?? null, right: adds[k] ?? null });
      }
      continue;
    }
    if (line.kind === "add") {
      pairs.push({ left: null, right: line });
      i += 1;
      continue;
    }
    i += 1;
  }
  return pairs;
}

function renderLineContent(line: DiffLine, mode: "del" | "add" | "ctx") {
  if (line.segments && line.segments.length > 0 && mode !== "ctx") {
    const segCls = mode === "del" ? "diff-seg-del" : "diff-seg-add";
    return line.segments.map((seg, i) =>
      seg.emphasized ? (
        <span key={i} className={segCls}>
          {seg.text}
        </span>
      ) : (
        <span key={i}>{seg.text}</span>
      )
    );
  }
  return line.content || " ";
}

export function DiffViewer({
  dict,
  diff,
  imageDiff,
  loading,
  ignoreWhitespace,
  onToggleIgnoreWhitespace,
  pristineOnDemand,
  emptyLabel,
  compareContext,
  onCompareWithRevision,
}: DiffViewerProps) {
  const [viewMode, setViewMode] = useState<"side" | "unified">("side");
  const scrollRef = useRef<HTMLDivElement>(null);
  const hunkIdxRef = useRef(0);

  const leftSideDisplay = compareContext ? compareContext.leftLabel : dict.diff.oldSide;
  const rightSideDisplay = compareContext
    ? compareContext.rightLabel === "WORKING"
      ? dict.diff.workingCopyLabel
      : compareContext.rightLabel
    : dict.diff.newSide;

  const totals = useMemo(() => {
    if (!diff) return { add: 0, del: 0, hunks: 0 };
    return diff.files.reduce(
      (acc, f) => ({
        add: acc.add + f.additions,
        del: acc.del + f.deletions,
        hunks: acc.hunks + f.hunks.length,
      }),
      { add: 0, del: 0, hunks: 0 }
    );
  }, [diff]);

  const jumpHunk = (delta: number) => {
    if (!scrollRef.current) return;
    const nodes = scrollRef.current.querySelectorAll<HTMLElement>("[data-diff-hunk]");
    if (nodes.length === 0) return;
    hunkIdxRef.current = (hunkIdxRef.current + delta + nodes.length) % nodes.length;
    nodes[hunkIdxRef.current].scrollIntoView({ behavior: "smooth", block: "center" });
  };

  const renderCompareStatusCard = () => {
    if (!compareContext) return null;
    const { status, revision, oldBytes, newBytes, note } = compareContext;
    if (status === "ok") return null;
    if ((status === "binary_diff" || status === "binary_identical") && imageDiff) {
      return null;
    }

    if (status === "identical") {
      return (
        <div className="compare-status-card ok">
          <div className="compare-status-icon">
            <CheckCircle2 size={22} />
          </div>
          <strong>{dict.compare.identicalTitle}</strong>
          <p>{fmt(dict.compare.identicalDesc, { rev: revision })}</p>
        </div>
      );
    }

    if (status === "missing_in_revision") {
      return (
        <div className="compare-status-card warn">
          <div className="compare-status-icon">
            <AlertTriangle size={22} />
          </div>
          <strong>{fmt(dict.compare.missingInRevTitle, { rev: revision })}</strong>
          <p>{fmt(dict.compare.missingInRevDesc, { rev: revision })}</p>
          {note && <code className="compare-status-note mono">{note}</code>}
        </div>
      );
    }

    if (status === "missing_in_wc") {
      return (
        <div className="compare-status-card warn">
          <div className="compare-status-icon">
            <FileWarning size={22} />
          </div>
          <strong>{dict.compare.missingInWcTitle}</strong>
          <p>{dict.compare.missingInWcDesc}</p>
        </div>
      );
    }

    if (status === "unversioned") {
      return (
        <div className="compare-status-card warn">
          <div className="compare-status-icon">
            <Info size={22} />
          </div>
          <strong>{dict.compare.unversionedTitle}</strong>
          <p>{dict.compare.unversionedDesc}</p>
          {note && <code className="compare-status-note mono">{note}</code>}
        </div>
      );
    }

    if (status === "binary_identical") {
      return (
        <div className="compare-status-card ok">
          <div className="compare-status-icon">
            <CheckCircle2 size={22} />
          </div>
          <strong>{dict.compare.binaryIdenticalTitle}</strong>
          <p>
            {fmt(dict.compare.binaryIdenticalDesc, {
              rev: revision,
              size: newBytes != null ? formatBytes(newBytes) : "—",
            })}
          </p>
        </div>
      );
    }

    return (
      <div className="compare-status-card info">
        <div className="compare-status-icon">
          <FileWarning size={22} />
        </div>
        <strong>{dict.compare.binaryDiffTitle}</strong>
        <p>
          {fmt(dict.compare.binaryDiffDesc, {
            rev: revision,
            oldSize: oldBytes != null ? formatBytes(oldBytes) : "—",
            newSize: newBytes != null ? formatBytes(newBytes) : "—",
          })}
        </p>
      </div>
    );
  };

  const compareStatusCard = !loading ? renderCompareStatusCard() : null;

  return (
    <div className="diff-container">
      <div className="diff-toolbar">
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <div className="segmented">
            <button
              className={`seg-btn ${viewMode === "side" ? "active" : ""}`}
              onClick={() => setViewMode("side")}
            >
              <Columns2 size={12} />
              {dict.diff.sideBySide}
            </button>
            <button
              className={`seg-btn ${viewMode === "unified" ? "active" : ""}`}
              onClick={() => setViewMode("unified")}
            >
              <Rows3 size={12} />
              {dict.diff.unified}
            </button>
          </div>

          {onToggleIgnoreWhitespace && (
            <button
              className={`chip ${ignoreWhitespace ? "active" : ""}`}
              onClick={onToggleIgnoreWhitespace}
            >
              {dict.diff.ignoreWs}
            </button>
          )}

          {onCompareWithRevision && (
            <button className="btn sm" onClick={onCompareWithRevision}>
              <GitCompare size={12} />
              <span>{dict.diff.compareWithRev}</span>
            </button>
          )}
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          {(totals.add > 0 || totals.del > 0) && (
            <span className="mono" style={{ fontSize: 11.5, display: "inline-flex", gap: 6 }}>
              <span style={{ color: "var(--status-added)" }}>+{totals.add}</span>
              <span style={{ color: "var(--status-deleted)" }}>-{totals.del}</span>
            </span>
          )}
          {totals.hunks > 1 && (
            <>
              <button className="btn sm ghost" onClick={() => jumpHunk(-1)} title={dict.diff.prevHunk}>
                <ArrowUp size={12} />
              </button>
              <button className="btn sm ghost" onClick={() => jumpHunk(1)} title={dict.diff.nextHunk}>
                <ArrowDown size={12} />
              </button>
            </>
          )}
        </div>
        {loading && <IndeterminateBar subtle className="overlay-bar" />}
      </div>

      {compareContext && (
        <div className="diff-compare-banner">
          <div className="diff-compare-side left">
            <span className="diff-compare-tag">{dict.diff.leftPrefix}</span>
            <strong className="mono">{leftSideDisplay}</strong>
            {compareContext.oldBytes != null && (
              <span className="diff-compare-size mono">{formatBytes(compareContext.oldBytes)}</span>
            )}
          </div>
          <ArrowLeftRight size={13} className="diff-compare-arrow" />
          <div className="diff-compare-side right">
            <span className="diff-compare-tag">{dict.diff.rightPrefix}</span>
            <strong>{rightSideDisplay}</strong>
            {compareContext.newBytes != null && (
              <span className="diff-compare-size mono">{formatBytes(compareContext.newBytes)}</span>
            )}
          </div>
        </div>
      )}

      {pristineOnDemand && (
        <div className="diff-banner">
          <Info size={13} />
          <span>{dict.diff.pristineHint}</span>
        </div>
      )}

      {diff?.truncated && (
        <div className="alert-box" style={{ borderRadius: 0 }}>
          {dict.diff.truncated}
        </div>
      )}

      <div className="diff-scroll" ref={scrollRef}>
        {loading ? (
          <ViewSkeleton variant="diff" label={dict.loading.computingDiff} rows={10} />
        ) : compareStatusCard ? (
          <div>
            {compareStatusCard}
            {imageDiff && (
              <div className="image-diff-grid">
                <div className="image-diff-card">
                  <header>
                    <strong>{compareContext ? leftSideDisplay : dict.diff.oldImage}</strong>
                    <span className="mono" style={{ color: "var(--text-tertiary)" }}>
                      {imageDiff.oldBytes != null ? formatBytes(imageDiff.oldBytes) : "—"}
                    </span>
                  </header>
                  <div className="image-diff-stage">
                    {imageDiff.tooLarge ? (
                      <span>{dict.diff.imageTooLarge}</span>
                    ) : imageDiff.oldDataUri ? (
                      <img src={imageDiff.oldDataUri} alt={leftSideDisplay} />
                    ) : (
                      <span style={{ color: "var(--text-tertiary)" }}>{dict.common.none}</span>
                    )}
                  </div>
                </div>
                <div className="image-diff-card">
                  <header>
                    <strong>{compareContext ? rightSideDisplay : dict.diff.newImage}</strong>
                    <span className="mono" style={{ color: "var(--text-tertiary)" }}>
                      {imageDiff.newBytes != null ? formatBytes(imageDiff.newBytes) : "—"}
                    </span>
                  </header>
                  <div className="image-diff-stage">
                    <span style={{ color: "var(--text-tertiary)" }}>{dict.common.none}</span>
                  </div>
                </div>
              </div>
            )}
          </div>
        ) : imageDiff ? (
          <div>
            {compareContext?.status === "binary_identical" && (
              <div className="diff-banner" style={{ background: "var(--status-added-bg)", color: "var(--status-added)" }}>
                <CheckCircle2 size={13} />
                <span>{dict.compare.binaryIdenticalTitle}</span>
              </div>
            )}
            <div className="image-diff-grid">
              <div className="image-diff-card">
                <header>
                  <strong>{compareContext ? `${dict.diff.leftPrefix}: ${leftSideDisplay}` : dict.diff.oldImage}</strong>
                  <span className="mono" style={{ color: "var(--text-tertiary)" }}>
                    {imageDiff.oldBytes != null ? formatBytes(imageDiff.oldBytes) : "—"}
                  </span>
                </header>
                <div className="image-diff-stage">
                  {imageDiff.tooLarge ? (
                    <span>{dict.diff.imageTooLarge}</span>
                  ) : imageDiff.oldDataUri ? (
                    <img src={imageDiff.oldDataUri} alt={leftSideDisplay} />
                  ) : (
                    <span style={{ color: "var(--text-tertiary)" }}>{dict.common.none}</span>
                  )}
                </div>
              </div>

              <div className="image-diff-card">
                <header>
                  <strong>{compareContext ? `${dict.diff.rightPrefix}: ${rightSideDisplay}` : dict.diff.newImage}</strong>
                  <span className="mono" style={{ color: "var(--text-tertiary)" }}>
                    {imageDiff.newBytes != null ? formatBytes(imageDiff.newBytes) : "—"}
                  </span>
                </header>
                <div className="image-diff-stage">
                  {imageDiff.tooLarge ? (
                    <span>{dict.diff.imageTooLarge}</span>
                  ) : imageDiff.newDataUri ? (
                    <img src={imageDiff.newDataUri} alt={rightSideDisplay} />
                  ) : (
                    <span style={{ color: "var(--text-tertiary)" }}>{dict.common.none}</span>
                  )}
                </div>
              </div>
            </div>
          </div>
        ) : !diff || diff.files.length === 0 ? (
          <div className="empty-state">{emptyLabel || dict.diff.noDiff}</div>
        ) : (
          diff.files.map((file, fIdx) => (
            <div key={`${file.path}-${fIdx}`} className="diff-file-card">
              <div className="diff-file-header">
                <span className="mono" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {file.path}
                </span>
                <span className="mono" style={{ fontSize: 11.2, display: "inline-flex", gap: 6, flexShrink: 0 }}>
                  {file.isBinary && <span className="st-badge st-unversioned">BIN</span>}
                  {file.isPropertyOnly && <span className="st-badge st-incoming">PROP</span>}
                  {file.additions > 0 && <span style={{ color: "var(--status-added)" }}>+{file.additions}</span>}
                  {file.deletions > 0 && <span style={{ color: "var(--status-deleted)" }}>-{file.deletions}</span>}
                </span>
              </div>

              {compareContext && viewMode === "side" && !file.isBinary && (
                <div className="diff-side-header">
                  <div className="diff-side-col">
                    <span className="diff-side-badge left">{dict.diff.leftPrefix}</span>
                    <span className="mono">{leftSideDisplay}</span>
                  </div>
                  <div className="diff-side-col">
                    <span className="diff-side-badge right">{dict.diff.rightPrefix}</span>
                    <span>{rightSideDisplay}</span>
                  </div>
                </div>
              )}

              {file.isBinary ? (
                <div style={{ padding: "12px 14px", fontFamily: "var(--font-sans)", color: "var(--text-secondary)" }}>
                  {dict.diff.binaryFile}
                </div>
              ) : (
                <>
                  {file.hunks.map((hunk: DiffHunk, hIdx: number) => (
                    <div key={hIdx}>
                      <div className="diff-hunk-header" data-diff-hunk={`${fIdx}-${hIdx}`}>
                        {hunk.header}
                      </div>
                      {viewMode === "unified" ? (
                        <table className="diff-table">
                          <tbody>
                            {hunk.lines.map((line, lIdx) => {
                              const rowCls =
                                line.kind === "add"
                                  ? "diff-row-add"
                                  : line.kind === "delete"
                                  ? "diff-row-del"
                                  : "";
                              const sign = line.kind === "add" ? "+" : line.kind === "delete" ? "-" : " ";
                              const mode = line.kind === "add" ? "add" : line.kind === "delete" ? "del" : "ctx";
                              return (
                                <tr key={lIdx} className={rowCls}>
                                  <td className="diff-ln">{line.oldLineNo ?? ""}</td>
                                  <td className="diff-ln">{line.newLineNo ?? ""}</td>
                                  <td className="diff-sign">{sign}</td>
                                  <td className="diff-code">{renderLineContent(line, mode)}</td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      ) : (
                        <table className="diff-table">
                          <colgroup>
                            <col style={{ width: 46 }} />
                            <col style={{ width: "calc(50% - 46px)" }} />
                            <col style={{ width: 46 }} />
                            <col style={{ width: "calc(50% - 46px)" }} />
                          </colgroup>
                          <tbody>
                            {pairHunkLines(hunk.lines).map((pair, pIdx) => {
                              const l = pair.left;
                              const r = pair.right;
                              const lCls = !l
                                ? "diff-cell-empty"
                                : l.kind === "delete"
                                ? "diff-cell-del"
                                : "";
                              const lLnCls = !l
                                ? "diff-cell-empty"
                                : l.kind === "delete"
                                ? "diff-cell-del-ln"
                                : "";
                              const rCls = !r
                                ? "diff-cell-empty"
                                : r.kind === "add"
                                ? "diff-cell-add"
                                : "";
                              const rLnCls = !r
                                ? "diff-cell-empty"
                                : r.kind === "add"
                                ? "diff-cell-add-ln"
                                : "";
                              return (
                                <tr key={pIdx}>
                                  <td className={`diff-ln ${lLnCls}`}>{l?.oldLineNo ?? ""}</td>
                                  <td className={`diff-code ${lCls}`} style={{ borderRight: "1px solid var(--border-subtle)" }}>
                                    {l ? renderLineContent(l, l.kind === "delete" ? "del" : "ctx") : ""}
                                  </td>
                                  <td className={`diff-ln ${rLnCls}`}>{r?.newLineNo ?? ""}</td>
                                  <td className={`diff-code ${rCls}`}>
                                    {r ? renderLineContent(r, r.kind === "add" ? "add" : "ctx") : ""}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      )}
                    </div>
                  ))}
                  {file.rawMeta.length > 0 && (
                    <div
                      style={{
                        padding: "8px 14px",
                        borderTop: "1px solid var(--border-subtle)",
                        background: "var(--bg-surface-alt)",
                        color: "var(--text-secondary)",
                        fontSize: 11.5,
                      }}
                    >
                      {file.rawMeta.map((m, mi) => (
                        <div key={mi}>{m}</div>
                      ))}
                    </div>
                  )}
                </>
              )}
            </div>
          ))
        )}
      </div>
    </div>
  );
}
