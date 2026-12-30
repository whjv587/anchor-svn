import { useEffect, useMemo, useRef, useState } from "react";
import { FileCode2, GitCompare, History, Search } from "lucide-react";
import { fmt } from "../i18n";
import type { I18nDict } from "../i18n/zh";
import type { BlameLine } from "../types/svn";
import { formatCompactDate, joinPath } from "../lib/format";
import { api } from "../lib/tauri";
import { IndeterminateBar, Spinner, ViewSkeleton } from "./LoadingUI";

interface BlameViewProps {
  dict: I18nDict;
  wcPath: string | null;
  initialTarget: string;
  onJumpToRev: (rev: number) => void;
  onCompareWithRevision?: (relPath: string, rev?: string | null) => void;
  onError: (err: unknown) => void;
}

export function BlameView({
  dict,
  wcPath,
  initialTarget,
  onJumpToRev,
  onCompareWithRevision,
  onError,
}: BlameViewProps) {
  const [target, setTarget] = useState(initialTarget);
  const [lines, setLines] = useState<BlameLine[]>([]);
  const [loading, setLoading] = useState(false);
  const [useMergeHistory, setUseMergeHistory] = useState(false);
  const [atRev, setAtRev] = useState<number | null>(null);
  const reqIdRef = useRef(0);

  const resolveWcRelPath = (raw: string): string | null => {
    const trimmed = raw.trim();
    if (!wcPath || !trimmed || trimmed.includes("://")) return null;
    const normWc = wcPath.replace(/[\\/]+$/, "");
    if (trimmed.startsWith(`${normWc}/`) || trimmed.startsWith(`${normWc}\\`)) {
      return trimmed.slice(normWc.length + 1);
    }
    if (trimmed.startsWith("/") || /^[A-Za-z]:[\\/]/.test(trimmed)) {
      return null;
    }
    return trimmed;
  };

  const wcRelPath = useMemo(() => resolveWcRelPath(target), [target, wcPath]);

  const load = async (pathOrUrl: string, merge = useMergeHistory, rev: number | null = null) => {
    const trimmed = pathOrUrl.trim();
    if (!trimmed) return;
    reqIdRef.current += 1;
    const reqId = reqIdRef.current;
    const resolved =
      wcPath && !trimmed.includes("://") && !trimmed.startsWith("/")
        ? joinPath(wcPath, trimmed)
        : trimmed;
    setLoading(true);
    try {
      const data = await api.blame(resolved, rev == null ? null : String(rev), merge);
      if (reqId !== reqIdRef.current) return;
      setLines(data);
      setAtRev(rev);
    } catch (err) {
      if (reqId === reqIdRef.current) {
        if (rev == null) setLines([]);
        onError(err);
      }
    } finally {
      if (reqId === reqIdRef.current) {
        setLoading(false);
      }
    }
  };

  useEffect(() => {
    if (initialTarget) {
      setTarget(initialTarget);
      void load(initialTarget, useMergeHistory);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialTarget]);

  const revBounds = useMemo(() => {
    let min = Infinity;
    let max = -Infinity;
    for (const l of lines) {
      if (l.revision != null) {
        if (l.revision < min) min = l.revision;
        if (l.revision > max) max = l.revision;
      }
    }
    return { min: Number.isFinite(min) ? min : 0, max: Number.isFinite(max) ? max : 0 };
  }, [lines]);

  const revBg = (rev?: number | null) => {
    if (rev == null || revBounds.max <= revBounds.min) return "transparent";
    const ratio = (rev - revBounds.min) / (revBounds.max - revBounds.min);
    const alpha = 0.04 + ratio * 0.14;
    return `rgba(37, 99, 235, ${alpha.toFixed(3)})`;
  };

  return (
    <div className="view-body">
      <div className="subbar">
        <div className="subbar-group" style={{ flex: 1 }}>
          <div className="search-box" style={{ flex: 1, maxWidth: 460 }}>
            <Search size={13} />
            <input
              className="input sm mono"
              style={{ width: "100%" }}
              placeholder={dict.blame.pickFile}
              value={target}
              onChange={(e) => setTarget(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !loading) void load(target);
              }}
            />
          </div>
          {atRev != null && (
            <button className="btn sm" disabled={loading} onClick={() => void load(target, useMergeHistory)}>
              {fmt(dict.blame.backToLatest, { rev: atRev })}
            </button>
          )}
          <label className="checkbox-row" style={{ fontSize: 11.8, color: "var(--text-secondary)" }}>
            <input
              type="checkbox"
              checked={useMergeHistory}
              disabled={loading}
              onChange={(e) => {
                setUseMergeHistory(e.target.checked);
                if (target.trim()) void load(target, e.target.checked);
              }}
            />
            -g
          </label>
          <button className="btn sm primary" onClick={() => void load(target)} disabled={loading || !target.trim()}>
            {loading && <Spinner size={12} />}
            <span>{loading ? dict.loading.loadingBlame : dict.blame.loadBtn}</span>
          </button>
          {wcRelPath && onCompareWithRevision && (
            <button
              className="btn sm"
              onClick={() => onCompareWithRevision(wcRelPath, null)}
              title={dict.blame.compareBtn}
            >
              <GitCompare size={12} />
              <span>{dict.blame.compareBtn}</span>
            </button>
          )}
        </div>
        {loading && <IndeterminateBar subtle className="overlay-bar" />}
      </div>

      <div className="list-scroll" style={{ background: "var(--bg-code)" }}>
        {loading ? (
          <ViewSkeleton variant="blame" label={dict.loading.loadingBlame} rows={12} />
        ) : lines.length === 0 ? (
          <div className="empty-state">
            <div className="empty-state-icon">
              <FileCode2 size={22} />
            </div>
            <span>{dict.blame.noData}</span>
          </div>
        ) : (
          <table className="blame-table">
            <thead>
              <tr style={{ background: "var(--bg-surface-alt)", borderBottom: "1px solid var(--border-subtle)" }}>
                <th className="blame-rev" style={{ cursor: "default", padding: "5px 8px", fontSize: 11 }}>{dict.blame.colRev}</th>
                <th className="blame-author" style={{ padding: "5px 8px", fontSize: 11, textAlign: "left" }}>{dict.blame.colAuthor}</th>
                <th className="blame-date" style={{ padding: "5px 8px", fontSize: 11, textAlign: "left" }}>{dict.blame.colDate}</th>
                <th className="blame-ln" style={{ padding: "5px 8px", fontSize: 11 }}>{dict.blame.colLine}</th>
                <th style={{ padding: "5px 10px", fontSize: 11, textAlign: "left" }}>{dict.blame.colCode}</th>
              </tr>
            </thead>
            <tbody>
              {lines.map((line) => (
                <tr key={line.lineNumber}>
                  <td
                    className="blame-rev"
                    style={{ background: revBg(line.revision) }}
                    onClick={() => line.revision != null && onJumpToRev(line.revision)}
                    onContextMenu={(e) => {
                      if (line.revision != null && wcRelPath && onCompareWithRevision) {
                        e.preventDefault();
                        onCompareWithRevision(wcRelPath, String(line.revision));
                      }
                    }}
                    title={
                      line.revision != null
                        ? wcRelPath && onCompareWithRevision
                          ? `r${line.revision} — ${dict.blame.compareRevHint}`
                          : `r${line.revision}`
                        : ""
                    }
                  >
                    {line.revision != null ? `r${line.revision}` : "—"}
                    {line.revision != null && line.revision > 1 && (
                      <button
                        className="mini-icon-btn blame-prev"
                        disabled={loading}
                        title={fmt(dict.blame.beforeRev, { rev: line.revision })}
                        aria-label={fmt(dict.blame.beforeRev, { rev: line.revision })}
                        onClick={(e) => {
                          e.stopPropagation();
                          void load(target, useMergeHistory, line.revision! - 1);
                        }}
                      >
                        <History size={11} />
                      </button>
                    )}
                  </td>
                  <td className="blame-author" style={{ background: revBg(line.revision) }} title={line.author || ""}>
                    {line.author || "—"}
                  </td>
                  <td className="blame-date" style={{ background: revBg(line.revision) }}>
                    {formatCompactDate(line.date)}
                  </td>
                  <td className="blame-ln">{line.lineNumber}</td>
                  <td className="blame-code">{line.content}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
