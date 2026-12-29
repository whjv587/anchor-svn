import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowUp, ChevronDown, Folder, GitBranch, History, Search, Tag } from "lucide-react";
import type { I18nDict } from "../i18n/zh";
import type { RepoEntry } from "../types/svn";
import { fmt } from "../i18n";
import { formatShortDate } from "../lib/format";
import { branchLabel, detectLayout, joinUrl, recentSources, safeDecode, sameUrl } from "../lib/merge";
import { api, formatErrorMessage } from "../lib/tauri";
import { Spinner } from "./LoadingUI";

type PickerTab = "branches" | "tags" | "browse";

interface BranchPickerProps {
  dict: I18nDict;
  value: string;
  onChange: (url: string) => void;
  currentUrl: string;
  repoRoot: string;
  /** Lets the working copy's own branch be chosen */
  allowCurrent?: boolean;
  disabled?: boolean;
  ariaLabel?: string;
}

interface Listing {
  url: string;
  dirs: RepoEntry[];
  error: string | null;
}

export function BranchPicker({
  dict,
  value,
  onChange,
  currentUrl,
  repoRoot,
  allowCurrent = false,
  disabled,
  ariaLabel,
}: BranchPickerProps) {
  const t = dict.modals.merge.pick;
  const layout = useMemo(() => detectLayout(currentUrl, repoRoot), [currentUrl, repoRoot]);
  const projectRoot = (layout?.projectRoot ?? repoRoot).replace(/\/+$/, "");
  const suffix = layout?.suffix ?? "";

  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<PickerTab>("branches");
  const [browseUrl, setBrowseUrl] = useState(projectRoot);
  const [query, setQuery] = useState("");
  const [listing, setListing] = useState<Listing | null>(null);
  const reqRef = useRef(0);

  const listUrl = tab === "browse" ? browseUrl : `${projectRoot}/${tab}`;

  useEffect(() => {
    if (!open) return;
    reqRef.current += 1;
    const req = reqRef.current;
    setListing(null);
    void api
      .list(listUrl)
      .then((entries) => {
        if (req !== reqRef.current) return;
        const dirs = entries.filter((e) => e.kind === "dir");
        if (tab === "browse") dirs.sort((a, b) => a.name.localeCompare(b.name));
        else dirs.sort((a, b) => b.commitRev - a.commitRev);
        setListing({ url: listUrl, dirs, error: null });
      })
      .catch((err) => {
        if (req !== reqRef.current) return;
        const message = formatErrorMessage(err);
        const missing = tab !== "browse" && /E160013|E200009|W160013|non-existent|not found/i.test(message);
        setListing({
          url: listUrl,
          dirs: [],
          error: missing ? fmt(t.noFolder, { name: tab }) : message,
        });
      });
  }, [open, listUrl, tab, t.noFolder]);

  const choose = (url: string) => {
    onChange(url);
    setOpen(false);
    setQuery("");
  };

  const q = query.trim().toLowerCase();
  const matches = (name: string) => !q || name.toLowerCase().includes(q);
  const recent = tab === "branches" && open ? recentSources(repoRoot) : [];
  const visibleRecent = recent.filter((u) => !sameUrl(u, currentUrl) && matches(branchLabel(u, repoRoot)));
  const visibleDirs = (listing?.dirs ?? []).filter((d) => matches(d.name));
  const trunkUrl = `${projectRoot}/trunk${suffix}`;
  const showTrunk = tab === "branches" && layout !== null && matches("trunk");
  const atRepoRoot = sameUrl(browseUrl, repoRoot);

  const row = (opts: {
    key: string;
    icon: React.ReactNode;
    name: string;
    url: string;
    entry?: RepoEntry;
    onClick?: () => void;
  }) => {
    const isCurrent = sameUrl(opts.url, currentUrl);
    return (
      <button
        key={opts.key}
        type="button"
        className={`mg-pick-row ${sameUrl(opts.url, value) ? "selected" : ""}`}
        disabled={isCurrent && !allowCurrent && !opts.onClick}
        title={safeDecode(opts.url)}
        onClick={opts.onClick ?? (() => choose(opts.url))}
      >
        {opts.icon}
        <span className="mg-pick-name">{opts.name}</span>
        {isCurrent && <span className="fmt-tag legacy">{t.current}</span>}
        {opts.entry && (
          <span className="mg-pick-meta">
            <span className="mono">r{opts.entry.commitRev}</span>
            <span>{opts.entry.commitAuthor || "—"}</span>
            <span className="mono">{formatShortDate(opts.entry.commitDate)}</span>
          </span>
        )}
      </button>
    );
  };

  return (
    <div className="mg-branch-picker">
      <div className="mg-branch-input">
        <input
          className="input mono"
          value={value}
          disabled={disabled}
          spellCheck={false}
          aria-label={ariaLabel}
          placeholder={dict.modals.merge.sourcePlaceholder}
          title={safeDecode(value)}
          onChange={(e) => onChange(e.target.value)}
        />
        <button
          type="button"
          className={`btn ${open ? "active" : ""}`}
          disabled={disabled}
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          <GitBranch size={13} />
          <span>{t.button}</span>
          <ChevronDown size={13} />
        </button>
      </div>

      {open && !disabled && (
        <div className="mg-pick-panel">
          <div className="mg-pick-bar">
            <div className="segmented">
              {(["branches", "tags", "browse"] as const).map((k) => (
                <button
                  key={k}
                  type="button"
                  className={`seg-btn ${tab === k ? "active" : ""}`}
                  onClick={() => {
                    setTab(k);
                    setQuery("");
                  }}
                >
                  {t[k]}
                </button>
              ))}
            </div>
            <div className="search-box" style={{ flex: 1 }}>
              <Search size={13} />
              <input
                className="input sm"
                style={{ width: "100%" }}
                autoFocus
                value={query}
                placeholder={t.filter}
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>
          </div>

          {tab === "browse" && (
            <div className="mg-pick-crumb">
              <button
                type="button"
                className="btn sm"
                disabled={atRepoRoot}
                onClick={() => setBrowseUrl(browseUrl.replace(/\/[^/]+$/, ""))}
              >
                <ArrowUp size={12} />
                <span>{t.up}</span>
              </button>
              <span className="mono mg-pick-path" title={safeDecode(browseUrl)}>
                /{safeDecode(browseUrl.slice(repoRoot.replace(/\/+$/, "").length + 1))}
              </span>
              <button
                type="button"
                className="btn sm primary"
                disabled={!allowCurrent && sameUrl(browseUrl, currentUrl)}
                onClick={() => choose(browseUrl)}
              >
                {t.useThis}
              </button>
            </div>
          )}

          <div className="mg-pick-list">
            {visibleRecent.length > 0 && (
              <>
                <div className="mg-pick-section">{t.recent}</div>
                {visibleRecent.map((u) =>
                  row({
                    key: `recent-${u}`,
                    icon: <History size={13} />,
                    name: branchLabel(u, repoRoot),
                    url: u,
                  })
                )}
                <div className="mg-pick-section">{t.branches}</div>
              </>
            )}
            {showTrunk && row({ key: "trunk", icon: <GitBranch size={13} />, name: "trunk", url: trunkUrl })}
            {listing === null ? (
              <div className="mg-pick-note">
                <Spinner size={13} />
              </div>
            ) : listing.error ? (
              <div className="mg-pick-note">{listing.error}</div>
            ) : (
              visibleDirs.map((d) => {
                const url = joinUrl(listing.url, d.name);
                return row({
                  key: d.name,
                  icon:
                    tab === "tags" ? (
                      <Tag size={13} />
                    ) : tab === "branches" ? (
                      <GitBranch size={13} />
                    ) : (
                      <Folder size={13} />
                    ),
                  name: d.name,
                  url: tab === "browse" ? url : `${url}${suffix}`,
                  entry: d,
                  onClick:
                    tab === "browse"
                      ? () => {
                          setBrowseUrl(url);
                          setQuery("");
                        }
                      : undefined,
                });
              })
            )}
            {listing && !listing.error && visibleDirs.length === 0 && !showTrunk && (
              <div className="mg-pick-note">{t.empty}</div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
