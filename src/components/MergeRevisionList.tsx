import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronRight, Search } from "lucide-react";
import type { I18nDict } from "../i18n/zh";
import type { LogEntry } from "../types/svn";
import { fmt } from "../i18n";
import { formatShortDate, statusCssClass } from "../lib/format";
import {
  compressRevisions,
  formatSpans,
  isRepoUrl,
  parseRevisionText,
  sameUrl,
  spansContain,
} from "../lib/merge";
import { api, formatErrorMessage } from "../lib/tauri";
import { Spinner } from "./LoadingUI";

const PAGE_SIZE = 200;

export interface SourceHistory {
  /** Newest first */
  entries: LogEntry[];
  /** Null when merge history is unavailable, e.g. for the working copy's own branch */
  eligible: Set<number> | null;
  merged: Set<number>;
  partial: Set<number>;
  trackingError: string | null;
  error: string | null;
  loading: boolean;
  loadingMore: boolean;
  hasMore: boolean;
  loadMore: () => void;
  reload: () => void;
}

const EMPTY = {
  entries: [] as LogEntry[],
  eligible: null as Set<number> | null,
  merged: new Set<number>(),
  partial: new Set<number>(),
  trackingError: null as string | null,
  error: null as string | null,
  hasMore: false,
};

/** Loads the source's log and which of its revisions the working copy already has. */
export function useSourceHistory(
  sourceUrl: string,
  currentUrl: string,
  wcPath: string,
  enabled: boolean
): SourceHistory {
  const [data, setData] = useState(EMPTY);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [version, setVersion] = useState(0);
  const reqRef = useRef(0);
  const source = sourceUrl.trim();

  useEffect(() => {
    reqRef.current += 1;
    const req = reqRef.current;
    setData(EMPTY);
    setLoadingMore(false);
    if (!enabled || !isRepoUrl(source)) {
      setLoading(false);
      return;
    }
    setLoading(true);
    const timer = window.setTimeout(async () => {
      const [log, info] = await Promise.allSettled([
        api.log(source, PAGE_SIZE),
        sameUrl(source, currentUrl) ? Promise.resolve(null) : api.mergeinfo(source, wcPath),
      ]);
      if (req !== reqRef.current) return;
      const tracked = info.status === "fulfilled" ? info.value : null;
      setData({
        entries: log.status === "fulfilled" ? log.value : [],
        hasMore: log.status === "fulfilled" && log.value.length >= PAGE_SIZE,
        error: log.status === "rejected" ? formatErrorMessage(log.reason) : null,
        eligible: tracked ? new Set(tracked.eligible.map((r) => r.revision)) : null,
        merged: new Set(tracked?.merged.map((r) => r.revision)),
        partial: new Set(
          [...(tracked?.eligible ?? []), ...(tracked?.merged ?? [])]
            .filter((r) => r.partial)
            .map((r) => r.revision)
        ),
        trackingError: info.status === "rejected" ? formatErrorMessage(info.reason) : null,
      });
      setLoading(false);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [source, currentUrl, wcPath, enabled, version]);

  const loadMore = useCallback(() => {
    const oldest = data.entries[data.entries.length - 1]?.revision ?? 0;
    if (loadingMore || oldest <= 1) return;
    const req = reqRef.current;
    setLoadingMore(true);
    void api
      .log(source, PAGE_SIZE, String(oldest - 1), "1")
      .then((batch) => {
        if (req !== reqRef.current) return;
        setData((prev) => ({
          ...prev,
          entries: [...prev.entries, ...batch.filter((b) => b.revision < oldest)],
          hasMore: batch.length >= PAGE_SIZE,
        }));
      })
      .catch((err) => {
        if (req === reqRef.current) {
          setData((prev) => ({ ...prev, error: formatErrorMessage(err) }));
        }
      })
      .finally(() => {
        if (req === reqRef.current) setLoadingMore(false);
      });
  }, [data.entries, loadingMore, source]);

  const reload = useCallback(() => setVersion((v) => v + 1), []);

  return { ...data, loading, loadingMore, loadMore, reload };
}

/** Every revision number known to belong to the source. */
export function knownRevisions(history: SourceHistory): number[] {
  return Array.from(
    new Set([
      ...history.entries.map((e) => e.revision),
      ...(history.eligible ?? []),
      ...history.merged,
    ])
  );
}

interface MergeRevisionListProps {
  dict: I18nDict;
  history: SourceHistory;
  reverse: boolean;
  disabled?: boolean;
  /** Omit both to show the unmerged revisions without selection */
  text?: string;
  onTextChange?: (text: string) => void;
}

export function MergeRevisionList({
  dict,
  history,
  reverse,
  disabled,
  text = "",
  onTextChange,
}: MergeRevisionListProps) {
  const t = dict.modals.merge.revs;
  const selectable = Boolean(onTextChange);
  const { entries, eligible, merged, partial } = history;
  const [onlyRelevant, setOnlyRelevant] = useState(true);
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState<number | null>(null);
  const lastClicked = useRef<number | null>(null);

  const relevant = eligible === null ? null : reverse ? merged : eligible;
  const spans = useMemo(() => parseRevisionText(text), [text]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return entries.filter((e) => {
      if (relevant && (onlyRelevant || !selectable) && !relevant.has(e.revision)) return false;
      return (
        !q ||
        `r${e.revision}`.includes(q) ||
        e.message.toLowerCase().includes(q) ||
        (e.author || "").toLowerCase().includes(q)
      );
    });
  }, [entries, onlyRelevant, query, relevant, selectable]);

  const oldestLoaded = entries[entries.length - 1]?.revision ?? Infinity;
  const olderHidden =
    relevant && history.hasMore ? Array.from(relevant).filter((r) => r < oldestLoaded).length : 0;

  const known = useMemo(() => knownRevisions(history), [history]);
  const selected = useMemo(
    () => new Set(known.filter((r) => spansContain(spans, r))),
    [known, spans]
  );

  const write = (next: Set<number>) => {
    // Typed ranges can reach revisions that are not loaded yet; keep that part.
    const kept =
      history.hasMore && spans
        ? spans
            .filter((s) => s.lo < oldestLoaded && !known.some((r) => r < oldestLoaded && r >= s.lo && r <= s.hi))
            .map((s) => ({ lo: s.lo, hi: Math.min(s.hi, oldestLoaded - 1) }))
        : [];
    const picked = compressRevisions(next, known);
    onTextChange?.([formatSpans(kept), picked].filter(Boolean).join(", "));
  };

  const toggle = (rev: number, shift: boolean) => {
    if (disabled || !selectable) return;
    const turnOn = !selected.has(rev);
    const next = new Set(selected);
    const from = lastClicked.current;
    const i = visible.findIndex((e) => e.revision === rev);
    const j = shift && from !== null ? visible.findIndex((e) => e.revision === from) : -1;
    const range = j >= 0 ? visible.slice(Math.min(i, j), Math.max(i, j) + 1) : [visible[i]];
    for (const e of range) {
      if (turnOn) next.add(e.revision);
      else next.delete(e.revision);
    }
    lastClicked.current = rev;
    write(next);
  };

  const mark = (rev: number): { label: string; css: string } | null => {
    if (!eligible) return null;
    if (partial.has(rev)) return { label: t.partial, css: "st-modified" };
    if (eligible.has(rev)) return { label: t.eligible, css: "st-incoming" };
    if (merged.has(rev)) return { label: t.merged, css: "st-added" };
    return { label: t.included, css: "st-unversioned" };
  };

  return (
    <div className="mg-revs">
      <div className="mg-revs-bar">
        {selectable && relevant && (
          <label className="checkbox-row" style={{ fontSize: 11.8 }}>
            <input
              type="checkbox"
              checked={onlyRelevant}
              onChange={(e) => setOnlyRelevant(e.target.checked)}
            />
            {reverse ? t.onlyMerged : t.onlyEligible}
          </label>
        )}
        {!selectable && eligible && (
          <span className="mg-revs-count">{fmt(t.eligibleCount, { count: eligible.size })}</span>
        )}
        <div className="search-box" style={{ flex: 1, minWidth: 120 }}>
          <Search size={13} />
          <input
            className="input sm"
            style={{ width: "100%" }}
            value={query}
            placeholder={t.search}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        {selectable && (
          <>
            <span className="mg-revs-count" title={t.shiftHint}>
              {fmt(t.selectedCount, { count: selected.size })}
            </span>
            {eligible && !reverse && (
              <button
                type="button"
                className="btn sm ghost"
                disabled={disabled || eligible.size === 0}
                onClick={() => write(new Set(eligible))}
              >
                {t.selectAll}
              </button>
            )}
            <button
              type="button"
              className="btn sm ghost"
              disabled={disabled || !text.trim()}
              onClick={() => onTextChange?.("")}
            >
              {t.clear}
            </button>
          </>
        )}
      </div>

      <div className="mg-revs-list">
        {history.loading ? (
          <div className="mg-pick-note">
            <Spinner size={13} />
            <span>{t.loading}</span>
          </div>
        ) : visible.length === 0 ? (
          <div className="mg-pick-note">{history.error ?? t.empty}</div>
        ) : (
          <table className="data-table">
            <colgroup>
              {selectable && <col style={{ width: 30 }} />}
              <col style={{ width: 24 }} />
              <col style={{ width: 62 }} />
              <col />
              <col style={{ width: 92 }} />
              <col style={{ width: 122 }} />
              {eligible && <col style={{ width: 76 }} />}
            </colgroup>
            <tbody>
              {visible.map((e) => {
                const m = mark(e.revision);
                const isOpen = expanded === e.revision;
                return (
                  <Fragment key={e.revision}>
                    <tr
                      className={`row-item ${selected.has(e.revision) && selectable ? "selected" : ""}`}
                      onMouseDown={(ev) => ev.shiftKey && ev.preventDefault()}
                      onClick={(ev) => toggle(e.revision, ev.shiftKey)}
                    >
                      {selectable && (
                        <td className="col-check">
                          <input
                            type="checkbox"
                            checked={selected.has(e.revision)}
                            disabled={disabled}
                            aria-label={`r${e.revision}`}
                            onClick={(ev) => {
                              ev.stopPropagation();
                              toggle(e.revision, ev.shiftKey);
                            }}
                            readOnly
                          />
                        </td>
                      )}
                      <td className="mg-revs-toggle">
                        <button
                          type="button"
                          title={t.changedPaths}
                          aria-expanded={isOpen}
                          onClick={(ev) => {
                            ev.stopPropagation();
                            setExpanded(isOpen ? null : e.revision);
                          }}
                        >
                          {isOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                        </button>
                      </td>
                      <td className="mono mg-revs-rev">r{e.revision}</td>
                      <td className="mg-revs-msg" title={e.message}>
                        {e.message.split("\n")[0] || dict.revPicker.noMessage}
                      </td>
                      <td className="col-meta" title={e.author}>{e.author || "—"}</td>
                      <td className="col-meta mono" style={{ fontSize: 11 }}>{formatShortDate(e.date)}</td>
                      {eligible && (
                        <td className="col-meta">
                          {m && <span className={`st-badge ${m.css}`}>{m.label}</span>}
                        </td>
                      )}
                    </tr>
                    {isOpen && (
                      <tr>
                        <td colSpan={4 + (selectable ? 1 : 0) + (eligible ? 2 : 1)} className="mg-revs-paths">
                          {e.message.includes("\n") && <div className="mg-revs-full">{e.message}</div>}
                          {e.paths.map((p) => (
                            <div key={p.path} className="mono">
                              <span
                                className={`st-badge ${statusCssClass(
                                  { A: "added", D: "deleted", R: "replaced" }[p.action] ?? "modified"
                                )}`}
                              >
                                {p.action}
                              </span>
                              <span>{p.path}</span>
                            </div>
                          ))}
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        )}
        {!history.loading && history.hasMore && (
          <div className="mg-revs-more">
            {olderHidden > 0 && <span>{fmt(t.older, { count: olderHidden })}</span>}
            <button type="button" className="btn sm" disabled={history.loadingMore} onClick={history.loadMore}>
              {history.loadingMore && <Spinner size={12} />}
              <span>{t.loadMore}</span>
            </button>
          </div>
        )}
      </div>
      {history.trackingError && (
        <div className="form-hint">{fmt(t.noTracking, { error: history.trackingError })}</div>
      )}
    </div>
  );
}
