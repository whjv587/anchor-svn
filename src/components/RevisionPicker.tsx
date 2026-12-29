import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, History, RefreshCw, Search, X } from "lucide-react";
import type { I18nDict } from "../i18n/zh";
import { fmt } from "../i18n";
import type { LogEntry } from "../types/svn";
import { formatShortDate } from "../lib/format";
import { api, parseStructuredError } from "../lib/tauri";
import { wcCache } from "../lib/wcCache";
import { Spinner } from "./LoadingUI";

const INITIAL_PAGE_SIZE = 25;
const LOAD_MORE_SIZE = 30;
const CACHE_TTL_MS = 45_000;

interface CachedLogPage {
  entries: LogEntry[];
  hasMore: boolean;
  fetchedAt: number;
  logEpoch: number;
}

const recentLogCache = new Map<string, CachedLogPage>();

export interface RevisionPickerProps {
  dict: I18nDict;
  value: string;
  onChange: (next: string) => void;
  /** Optional callback fired when the user explicitly selects a revision/preset or presses Enter. */
  onCommit?: (selected: string) => void;
  /** SVN target (WC path, file path, or remote URL) used to fetch commit history. */
  target?: string | null;
  /** Quick keyword presets (e.g. ["HEAD", "BASE", "PREV", "WORKING"]). */
  presets?: readonly string[];
  /** "single" replaces value; "range" allows replacing or appending comma/range for merge. */
  mode?: "single" | "range";
  /** "r-prefixed" formats picked revisions as "r123"; "numeric" formats as "123". */
  format?: "r-prefixed" | "numeric";
  placeholder?: string;
  disabled?: boolean;
  size?: "sm" | "md";
  className?: string;
  style?: React.CSSProperties;
  inputRef?: React.RefObject<HTMLInputElement | null>;
  ariaLabel?: string;
  onFocusInput?: () => void;
  onError?: (err: unknown) => void;
}

function normalizeRevCompare(raw: string): string {
  const t = raw.trim();
  if (!t) return "";
  if (/^[rR]\d+$/.test(t)) return t.slice(1);
  if (/^\d+$/.test(t)) return t;
  return t.toUpperCase();
}

function formatPickedRev(rev: number, format: "r-prefixed" | "numeric"): string {
  return format === "r-prefixed" ? `r${rev}` : String(rev);
}

function mergeLogsByRev(existing: LogEntry[], incoming: LogEntry[]): LogEntry[] {
  const map = new Map<number, LogEntry>();
  for (const e of existing) map.set(e.revision, e);
  for (const e of incoming) map.set(e.revision, e);
  return Array.from(map.values()).sort((a, b) => b.revision - a.revision);
}

export function RevisionPicker({
  dict,
  value,
  onChange,
  onCommit,
  target,
  presets = ["HEAD"],
  mode = "single",
  format = "numeric",
  placeholder,
  disabled = false,
  size = "md",
  className = "",
  style,
  inputRef: externalInputRef,
  ariaLabel,
  onFocusInput,
  onError,
}: RevisionPickerProps) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [entries, setEntries] = useState<LogEntry[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [remoteSearching, setRemoteSearching] = useState(false);
  const [remoteResults, setRemoteResults] = useState<LogEntry[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [activeIdx, setActiveIdx] = useState(-1);
  const [popoverPos, setPopoverPos] = useState<{
    top: number;
    left: number;
    width: number;
    maxHeight: number;
    placement: "bottom" | "top";
  } | null>(null);

  const wrapRef = useRef<HTMLDivElement>(null);
  const internalInputRef = useRef<HTMLInputElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const reqIdRef = useRef(0);
  const remoteSearchReqIdRef = useRef(0);
  const lastLoadedTargetRef = useRef<string>("");

  const cleanTarget = (target ?? "").trim();

  const updatePosition = useCallback(() => {
    const anchor = wrapRef.current;
    if (!anchor) return;
    const rect = anchor.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const desiredWidth = Math.min(440, Math.max(360, rect.width));
    let left = rect.left;
    if (left + desiredWidth > vw - 12) {
      left = Math.max(12, vw - desiredWidth - 12);
    }
    const spaceBelow = vh - rect.bottom - 14;
    const spaceAbove = rect.top - 14;
    const placement: "bottom" | "top" =
      spaceBelow >= 280 || spaceBelow >= spaceAbove ? "bottom" : "top";
    const maxHeight = Math.min(400, Math.max(200, placement === "bottom" ? spaceBelow : spaceAbove));
    const top = placement === "bottom" ? rect.bottom + 5 : rect.top - 5;
    setPopoverPos({ top, left, width: desiredWidth, maxHeight, placement });
  }, []);

  const loadInitialLogs = useCallback(
    async (force = false) => {
      if (!cleanTarget) {
        setEntries([]);
        setHasMore(false);
        setLoadError(null);
        return;
      }
      const currentEpoch = wcCache.getLogEpoch();
      const cached = recentLogCache.get(cleanTarget);
      if (
        !force &&
        cached &&
        cached.logEpoch === currentEpoch &&
        Date.now() - cached.fetchedAt < CACHE_TTL_MS
      ) {
        setEntries(cached.entries);
        setHasMore(cached.hasMore);
        setLoadError(null);
        lastLoadedTargetRef.current = cleanTarget;
        return;
      }
      reqIdRef.current += 1;
      const reqId = reqIdRef.current;
      setLoading(true);
      setLoadError(null);
      try {
        const list = await api.log(cleanTarget, INITIAL_PAGE_SIZE, null, null, false, false, null);
        if (reqId !== reqIdRef.current) return;
        const oldest = list.length > 0 ? list[list.length - 1].revision : 0;
        const more = list.length >= INITIAL_PAGE_SIZE && oldest > 1;
        recentLogCache.set(cleanTarget, {
          entries: list,
          hasMore: more,
          fetchedAt: Date.now(),
          logEpoch: wcCache.getLogEpoch(),
        });
        lastLoadedTargetRef.current = cleanTarget;
        setEntries(list);
        setHasMore(more);
      } catch (err) {
        if (reqId !== reqIdRef.current) return;
        if (parseStructuredError(err)?.kind !== "Cancelled") {
          setLoadError(dict.revPicker.empty);
          onError?.(err);
        }
      } finally {
        if (reqId === reqIdRef.current) {
          setLoading(false);
        }
      }
    },
    [cleanTarget, dict.revPicker.empty, onError]
  );

  const loadMoreLogs = useCallback(async () => {
    if (!cleanTarget || loading || loadingMore || !hasMore || entries.length === 0) return;
    const oldestRev = entries[entries.length - 1].revision;
    if (oldestRev <= 1) {
      setHasMore(false);
      return;
    }
    reqIdRef.current += 1;
    const reqId = reqIdRef.current;
    setLoadingMore(true);
    try {
      const nextStart = String(oldestRev - 1);
      const batch = await api.log(cleanTarget, LOAD_MORE_SIZE, nextStart, "1", false, false, null);
      if (reqId !== reqIdRef.current) return;
      const merged = mergeLogsByRev(entries, batch);
      const newOldest = merged.length > 0 ? merged[merged.length - 1].revision : 0;
      const more = batch.length >= LOAD_MORE_SIZE && newOldest > 1;
      recentLogCache.set(cleanTarget, {
        entries: merged,
        hasMore: more,
        fetchedAt: Date.now(),
        logEpoch: wcCache.getLogEpoch(),
      });
      setEntries(merged);
      setHasMore(more);
    } catch (err) {
      if (reqId !== reqIdRef.current) return;
      if (parseStructuredError(err)?.kind !== "Cancelled") {
        onError?.(err);
      }
    } finally {
      if (reqId === reqIdRef.current) {
        setLoadingMore(false);
      }
    }
  }, [cleanTarget, entries, hasMore, loading, loadingMore, onError]);

  const runRemoteSearch = useCallback(
    async (rawQuery: string) => {
      const q = rawQuery.trim();
      if (!cleanTarget || !q) {
        setRemoteResults(null);
        return;
      }
      remoteSearchReqIdRef.current += 1;
      const reqId = remoteSearchReqIdRef.current;
      setRemoteSearching(true);
      try {
        const numericMatch = q.match(/^r?(\d+)$/i);
        let list: LogEntry[] = [];
        if (numericMatch) {
          const revNum = numericMatch[1];
          try {
            list = await api.log(cleanTarget, 1, revNum, revNum, false, false, null);
          } catch {
            list = [];
          }
          // Also search commit messages containing that number if exact rev wasn't found
          if (list.length === 0) {
            list = await api.log(cleanTarget, 30, null, null, false, false, q);
          }
        } else {
          list = await api.log(cleanTarget, 40, null, null, false, false, q);
        }
        if (reqId !== remoteSearchReqIdRef.current) return;
        setRemoteResults(list);
      } catch (err) {
        if (reqId !== remoteSearchReqIdRef.current) return;
        if (parseStructuredError(err)?.kind !== "Cancelled") {
          setRemoteResults([]);
        }
      } finally {
        if (reqId === remoteSearchReqIdRef.current) {
          setRemoteSearching(false);
        }
      }
    },
    [cleanTarget]
  );

  // Load recent logs whenever popover opens, target changes, or log cache epoch advances
  useEffect(() => {
    if (!open) return;
    const cached = cleanTarget ? recentLogCache.get(cleanTarget) : undefined;
    const stale =
      !cached ||
      cached.logEpoch !== wcCache.getLogEpoch() ||
      Date.now() - cached.fetchedAt >= CACHE_TTL_MS;
    if (lastLoadedTargetRef.current !== cleanTarget || entries.length === 0 || stale) {
      setRemoteResults(null);
      void loadInitialLogs(false);
    }
  }, [open, cleanTarget, entries.length, loadInitialLogs]);

  // Clear remote results when search query is cleared
  useEffect(() => {
    if (!search.trim()) {
      setRemoteResults(null);
    }
  }, [search]);

  // Position & lifecycle listeners while open
  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
    const onResize = () => updatePosition();
    const onScroll = (e: Event) => {
      if (popoverRef.current && e.target instanceof Node && popoverRef.current.contains(e.target)) {
        return;
      }
      updatePosition();
    };
    window.addEventListener("resize", onResize);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("resize", onResize);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [open, updatePosition]);

  // Click outside & Escape handling (capture phase so Escape only closes the popover, not parent modal)
  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      const targetNode = e.target as Node;
      if (wrapRef.current?.contains(targetNode)) return;
      if (popoverRef.current?.contains(targetNode)) return;
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  const localFiltered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return entries;
    const qBare = q.replace(/^r/i, "");
    return entries.filter((entry) => {
      const revStr = String(entry.revision);
      if (revStr.includes(qBare) || `r${revStr}`.includes(q)) return true;
      if ((entry.message || "").toLowerCase().includes(q)) return true;
      if ((entry.author || "").toLowerCase().includes(q)) return true;
      return false;
    });
  }, [entries, search]);

  const visibleEntries = useMemo(() => {
    if (remoteResults !== null) {
      return mergeLogsByRev(localFiltered, remoteResults);
    }
    return localFiltered;
  }, [localFiltered, remoteResults]);

  // Auto-trigger remote lookup after a short debounce when user searches for a revision/keyword not in the loaded batch
  useEffect(() => {
    if (!open || !cleanTarget) return;
    const q = search.trim();
    if (!q || localFiltered.length > 0 || remoteResults !== null) return;
    const isRevNum = /^r?\d+$/i.test(q);
    if (!isRevNum && q.length < 2) return;
    const timer = window.setTimeout(() => {
      void runRemoteSearch(q);
    }, 380);
    return () => window.clearTimeout(timer);
  }, [open, cleanTarget, search, localFiltered.length, remoteResults, runRemoteSearch]);

  useEffect(() => {
    setActiveIdx(-1);
  }, [search, open]);

  const selectValue = (nextVal: string, closeAfter = true) => {
    onChange(nextVal);
    onCommit?.(nextVal);
    if (closeAfter) {
      setOpen(false);
    }
  };

  const handlePickCommit = (entry: LogEntry, append = false) => {
    const picked = formatPickedRev(entry.revision, format);
    if (mode === "range" && append && value.trim()) {
      const existing = value.trim();
      const singleNum = existing.match(/^r?(\d+)$/i);
      if (singleNum) {
        const a = Number(singleNum[1]);
        const b = entry.revision;
        const rangeVal = a === b ? String(a) : `${Math.min(a, b)}-${Math.max(a, b)}`;
        selectValue(rangeVal, true);
        return;
      }
      selectValue(`${existing},${picked}`, true);
      return;
    }
    selectValue(picked, true);
  };

  const handleListScroll = (e: React.UIEvent<HTMLDivElement>) => {
    if (search.trim()) return;
    const el = e.currentTarget;
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 48) {
      void loadMoreLogs();
    }
  };

  const handleKeyNav = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (!open) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setOpen(true);
      } else if (e.key === "Enter" && onCommit) {
        e.preventDefault();
        onCommit(value);
      }
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIdx((prev) => Math.min(visibleEntries.length - 1, prev + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIdx((prev) => Math.max(-1, prev - 1));
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (activeIdx >= 0 && activeIdx < visibleEntries.length) {
        handlePickCommit(visibleEntries[activeIdx]);
      } else if (e.currentTarget === searchInputRef.current && search.trim()) {
        void runRemoteSearch(search);
      } else {
        setOpen(false);
        onCommit?.(value);
      }
    }
  };

  const presetTooltip = (preset: string): string => {
    switch (preset.toUpperCase()) {
      case "HEAD":
        return dict.revPicker.presetHead;
      case "BASE":
        return dict.revPicker.presetBase;
      case "PREV":
        return dict.revPicker.presetPrev;
      case "WORKING":
        return dict.revPicker.presetWorking;
      default:
        return preset;
    }
  };

  const currentNorm = normalizeRevCompare(value);
  const assignInputRef = (el: HTMLInputElement | null) => {
    (internalInputRef as React.MutableRefObject<HTMLInputElement | null>).current = el;
    if (externalInputRef) {
      (externalInputRef as React.MutableRefObject<HTMLInputElement | null>).current = el;
    }
  };

  const popover =
    open && popoverPos
      ? createPortal(
          <div
            ref={popoverRef}
            className={`rev-picker-popover ${popoverPos.placement}`}
            style={{
              top: popoverPos.top,
              left: popoverPos.left,
              width: popoverPos.width,
              maxHeight: popoverPos.maxHeight,
              transform: popoverPos.placement === "top" ? "translateY(-100%)" : undefined,
            }}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
          >
            {/* Search & Refresh bar */}
            <div className="rev-picker-search-bar">
              <Search size={13} className="rev-picker-search-icon" />
              <input
                ref={searchInputRef}
                type="text"
                className="rev-picker-search-input"
                value={search}
                onChange={(e) => {
                  setSearch(e.target.value);
                  setRemoteResults(null);
                }}
                onKeyDown={handleKeyNav}
                placeholder={dict.revPicker.searchPlaceholder}
                spellCheck={false}
              />
              {search && (
                <button
                  type="button"
                  className="rev-picker-icon-btn"
                  onClick={() => {
                    setSearch("");
                    setRemoteResults(null);
                    searchInputRef.current?.focus();
                  }}
                  title={dict.common.clear}
                >
                  <X size={12} />
                </button>
              )}
              {search.trim() && cleanTarget && (
                <button
                  type="button"
                  className="rev-picker-remote-btn"
                  onClick={() => void runRemoteSearch(search)}
                  disabled={remoteSearching}
                  title={dict.revPicker.searchRemote}
                >
                  {remoteSearching ? <Spinner size={11} /> : dict.revPicker.searchRemote}
                </button>
              )}
              {cleanTarget && (
                <button
                  type="button"
                  className="rev-picker-icon-btn"
                  onClick={() => {
                    setRemoteResults(null);
                    void loadInitialLogs(true);
                  }}
                  disabled={loading}
                  title={dict.common.refresh}
                >
                  <RefreshCw size={12} className={loading ? "spin" : ""} />
                </button>
              )}
            </div>

            {/* Quick presets */}
            {presets.length > 0 && (
              <div className="rev-picker-presets">
                {presets.map((preset) => {
                  const isSelected = currentNorm === normalizeRevCompare(preset);
                  return (
                    <button
                      key={preset}
                      type="button"
                      className={`chip mono ${isSelected ? "active" : ""}`}
                      title={presetTooltip(preset)}
                      onClick={() => selectValue(preset, true)}
                    >
                      {preset}
                    </button>
                  );
                })}
              </div>
            )}

            {/* Section label */}
            <div className="rev-picker-section-head">
              <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                <History size={11} />
                {search.trim() ? dict.revPicker.searchResultsTitle : dict.revPicker.recentTitle}
              </span>
              {visibleEntries.length > 0 && (
                <span className="mono">{visibleEntries.length}</span>
              )}
            </div>

            {/* Scrollable recent commits list */}
            <div
              ref={listRef}
              className="rev-picker-list"
              onScroll={handleListScroll}
            >
              {!cleanTarget ? (
                <div className="rev-picker-empty">{dict.revPicker.noTarget}</div>
              ) : (loading && entries.length === 0) || (remoteSearching && visibleEntries.length === 0) ? (
                <div className="rev-picker-empty">
                  <Spinner size={13} />
                  <span>{dict.revPicker.loading}</span>
                </div>
              ) : visibleEntries.length === 0 ? (
                <div className="rev-picker-empty">
                  <span>{loadError || dict.revPicker.empty}</span>
                  {search.trim() && (
                    <div className="rev-picker-empty-actions">
                      {/^r?\d+$/i.test(search.trim()) && (
                        <button
                          type="button"
                          className="btn sm primary"
                          onClick={() => {
                            const num = Number(search.trim().replace(/^r/i, ""));
                            selectValue(formatPickedRev(num, format), true);
                          }}
                        >
                          {fmt(dict.revPicker.useTypedRev, {
                            rev: formatPickedRev(
                              Number(search.trim().replace(/^r/i, "")),
                              format
                            ),
                          })}
                        </button>
                      )}
                      {remoteResults === null && (
                        <button
                          type="button"
                          className="btn sm"
                          disabled={remoteSearching}
                          onClick={() => void runRemoteSearch(search)}
                        >
                          {remoteSearching ? <Spinner size={11} /> : <Search size={11} />}
                          <span>{dict.revPicker.searchRemote}</span>
                        </button>
                      )}
                    </div>
                  )}
                </div>
              ) : (
                <>
                  {visibleEntries.map((entry, idx) => {
                    const isSelected = currentNorm === String(entry.revision);
                    const isHighlighted = idx === activeIdx;
                    const firstLine =
                      (entry.message || "").split("\n")[0].trim() || dict.revPicker.noMessage;
                    return (
                      <div
                        key={entry.revision}
                        role="button"
                        tabIndex={-1}
                        className={`rev-picker-item ${isSelected ? "selected" : ""} ${
                          isHighlighted ? "highlighted" : ""
                        }`}
                        title={`r${entry.revision} · ${entry.author || "—"} · ${formatShortDate(
                          entry.date
                        )}\n${entry.message || dict.revPicker.noMessage}`}
                        onMouseEnter={() => setActiveIdx(idx)}
                        onClick={() => handlePickCommit(entry, false)}
                      >
                        <div className="rev-picker-item-top">
                          <span className="rev-picker-rev mono">r{entry.revision}</span>
                          <span className="rev-picker-msg">{firstLine}</span>
                          {mode === "range" && value.trim() && (
                            <button
                              type="button"
                              className="rev-picker-append-pill"
                              onClick={(e) => {
                                e.stopPropagation();
                                handlePickCommit(entry, true);
                              }}
                            >
                              {dict.revPicker.appendRange}
                            </button>
                          )}
                          {isSelected && <Check size={13} className="rev-picker-check" />}
                        </div>
                        <div className="rev-picker-item-meta">
                          <span>{entry.author || "—"}</span>
                          <span>·</span>
                          <span className="mono">{formatShortDate(entry.date)}</span>
                          {entry.paths.length > 0 && (
                            <>
                              <span>·</span>
                              <span>
                                {fmt(dict.revPicker.filesChanged, { count: entry.paths.length })}
                              </span>
                            </>
                          )}
                        </div>
                      </div>
                    );
                  })}

                  {!search.trim() && (
                    <div className="rev-picker-footer">
                      {loadingMore ? (
                        <span className="rev-picker-footer-status">
                          <Spinner size={11} />
                          <span>{dict.revPicker.loadingMore}</span>
                        </span>
                      ) : hasMore ? (
                        <button
                          type="button"
                          className="rev-picker-load-more"
                          onClick={() => void loadMoreLogs()}
                        >
                          {dict.revPicker.loadMore}
                        </button>
                      ) : (
                        <span className="rev-picker-footer-status">{dict.revPicker.noMore}</span>
                      )}
                    </div>
                  )}
                </>
              )}
            </div>
          </div>,
          document.body
        )
      : null;

  return (
    <div
      ref={wrapRef}
      className={`rev-picker-wrap ${size} ${open ? "open" : ""} ${disabled ? "disabled" : ""} ${className}`}
      style={style}
    >
      <input
        ref={assignInputRef}
        type="text"
        className={`input ${size === "sm" ? "sm" : ""} mono rev-picker-input`}
        value={value}
        disabled={disabled}
        placeholder={placeholder}
        spellCheck={false}
        aria-label={ariaLabel}
        onFocus={() => {
          onFocusInput?.();
          if (!disabled) setOpen(true);
        }}
        onClick={() => {
          if (!disabled) setOpen(true);
        }}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={handleKeyNav}
      />
      <button
        type="button"
        className="rev-picker-trigger"
        disabled={disabled}
        tabIndex={-1}
        title={dict.revPicker.openTooltip}
        onClick={() => {
          if (disabled) return;
          setOpen((v) => !v);
          if (!open) {
            setTimeout(() => searchInputRef.current?.focus(), 20);
          }
        }}
      >
        <ChevronDown size={13} className={open ? "rotated" : ""} />
      </button>
      {popover}
    </div>
  );
}
