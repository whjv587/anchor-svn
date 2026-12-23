import { useEffect, useState } from "react";
import {
  ArrowUp,
  Copy,
  Download,
  File,
  Folder,
  FolderPlus,
  GitBranch,
  History,
  Lock,
  RefreshCw,
  Server,
  Trash2,
} from "lucide-react";
import type { I18nDict } from "../i18n/zh";
import type { RepoEntry } from "../types/svn";
import { fmt } from "../i18n";
import { formatBytes, formatShortDate } from "../lib/format";
import { api } from "../lib/tauri";
import { promptDialog } from "../lib/dialog";

interface RepoBrowserProps {
  dict: I18nDict;
  initialUrl: string;
  onCheckoutUrl: (url: string) => void;
  onExportUrl: (url: string) => void;
  onBranchUrl: (url: string) => void;
  onViewLogUrl: (url: string) => void;
  onNotify: (msg: string, kind?: "success" | "info" | "warn" | "error") => void;
  onError: (err: unknown) => void;
}

export function RepoBrowser({
  dict,
  initialUrl,
  onCheckoutUrl,
  onExportUrl,
  onBranchUrl,
  onViewLogUrl,
  onNotify,
  onError,
}: RepoBrowserProps) {
  const [urlInput, setUrlInput] = useState(initialUrl);
  const [currentUrl, setCurrentUrl] = useState(initialUrl);
  const [revInput, setRevInput] = useState("HEAD");
  const [entries, setEntries] = useState<RepoEntry[]>([]);
  const [selected, setSelected] = useState<RepoEntry | null>(null);
  const [loading, setLoading] = useState(false);
  const [filePreview, setFilePreview] = useState<{ name: string; content: string } | null>(null);

  const loadDir = async (url: string, rev = revInput) => {
    const clean = url.trim().replace(/\/+$/, "");
    if (!clean) return;
    setLoading(true);
    setFilePreview(null);
    try {
      const list = await api.list(clean, rev && rev !== "HEAD" ? rev : null);
      list.sort((a, b) => {
        if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
      setEntries(list);
      setCurrentUrl(clean);
      setUrlInput(clean);
      setSelected(null);
    } catch (err) {
      onError(err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (initialUrl) {
      setEntries([]);
      setSelected(null);
      setFilePreview(null);
      setUrlInput(initialUrl);
      setCurrentUrl(initialUrl);
      void loadDir(initialUrl, "HEAD");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialUrl]);

  const goUp = () => {
    if (!currentUrl) return;
    const match = currentUrl.match(/^([a-z+]+:\/\/[^/]+)(.*)$/i);
    if (!match) return;
    const origin = match[1];
    const path = match[2].replace(/\/+$/, "");
    if (!path) return;
    const parent = path.slice(0, path.lastIndexOf("/"));
    void loadDir(origin + parent);
  };

  const handleViewFile = async (entry: RepoEntry) => {
    setLoading(true);
    try {
      const content = await api.cat(entry.fullUrl, revInput !== "HEAD" ? revInput : null);
      setFilePreview({ name: entry.name, content: content.slice(0, 200_000) });
    } catch (err) {
      onError(err);
    } finally {
      setLoading(false);
    }
  };

  const handleMkdir = async () => {
    const res = await promptDialog({
      title: dict.repo.newFolder,
      fields: [
        {
          key: "name",
          label: dict.repo.folderNamePrompt,
          required: true,
          monospace: true,
        },
        {
          key: "message",
          label: dict.repo.commitMsgPrompt,
          placeholder: "Create directory",
        },
      ],
      confirmLabel: dict.common.confirm,
    });
    if (!res) return;
    const name = (res.name ?? "").trim();
    if (!name) return;
    const msg = (res.message ?? "").trim() || `Create directory ${name}`;
    try {
      const newUrl = `${currentUrl.replace(/\/+$/, "")}/${name}`;
      await api.remoteMkdir(newUrl, msg, true);
      onNotify(dict.toast.committed, "success");
      await loadDir(currentUrl);
    } catch (err) {
      onError(err);
    }
  };

  const handleDelete = async (entry: RepoEntry) => {
    const res = await promptDialog({
      title: dict.repo.delete,
      message: fmt(dict.repo.confirmDelete, { url: entry.fullUrl }),
      fields: [
        {
          key: "message",
          label: dict.repo.commitMsgPrompt,
          defaultValue: `Delete ${entry.name}`,
          required: true,
        },
      ],
      confirmLabel: dict.common.delete,
      danger: true,
    });
    if (!res) return;
    const msg = (res.message ?? "").trim() || `Delete ${entry.name}`;
    try {
      await api.remoteDelete(entry.fullUrl, msg);
      onNotify(dict.toast.committed, "success");
      await loadDir(currentUrl);
    } catch (err) {
      onError(err);
    }
  };

  const handleCopyUrl = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      onNotify(dict.common.copied, "info");
    } catch (err) {
      onError(err);
    }
  };

  if (!initialUrl && !currentUrl) {
    return (
      <div className="empty-state">
        <Server size={28} />
        <span>{dict.repo.noRepo}</span>
      </div>
    );
  }

  return (
    <div className="view-body">
      <div className="subbar">
        <div className="subbar-group" style={{ flex: 1 }}>
          <button className="btn sm" onClick={goUp} title={dict.repo.up}>
            <ArrowUp size={13} />
          </button>
          <input
            className="input sm mono"
            style={{ flex: 1, minWidth: 220 }}
            value={urlInput}
            onChange={(e) => setUrlInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void loadDir(urlInput);
            }}
          />
          <input
            className="input sm mono"
            style={{ width: 82 }}
            value={revInput}
            onChange={(e) => setRevInput(e.target.value)}
            placeholder="HEAD"
            onKeyDown={(e) => {
              if (e.key === "Enter") void loadDir(urlInput, revInput);
            }}
          />
          <button className="btn sm primary" onClick={() => void loadDir(urlInput, revInput)} disabled={loading}>
            {dict.repo.go}
          </button>
          <button className="btn sm" onClick={() => void loadDir(currentUrl, revInput)} disabled={loading}>
            <RefreshCw size={12} className={loading ? "spin" : ""} />
          </button>
        </div>

        <div className="subbar-group">
          <button className="btn sm" onClick={handleMkdir} title={dict.repo.newFolder}>
            <FolderPlus size={13} />
            {dict.repo.newFolder}
          </button>
          <button
            className="btn sm"
            onClick={() => onCheckoutUrl(selected?.kind === "dir" ? selected.fullUrl : currentUrl)}
          >
            <Download size={13} />
            {dict.repo.checkout}
          </button>
          <button
            className="btn sm"
            onClick={() => onBranchUrl(selected ? selected.fullUrl : currentUrl)}
          >
            <GitBranch size={13} />
            {dict.repo.branchTag}
          </button>
          <button
            className="btn sm"
            onClick={() => onViewLogUrl(selected ? selected.fullUrl : currentUrl)}
          >
            <History size={13} />
            {dict.repo.viewLog}
          </button>
          <button
            className="btn sm"
            onClick={() => onExportUrl(selected ? selected.fullUrl : currentUrl)}
          >
            {dict.repo.export}
          </button>
          {selected && (
            <>
              <button className="btn sm" onClick={() => void handleCopyUrl(selected.fullUrl)} title={dict.repo.copyUrl}>
                <Copy size={12} />
              </button>
              <button className="btn sm danger" onClick={() => void handleDelete(selected)} title={dict.repo.delete}>
                <Trash2 size={12} />
              </button>
            </>
          )}
        </div>
      </div>

      <div className="split-h">
        <div className="list-scroll" style={{ flex: 1 }}>
          {loading && entries.length === 0 ? (
            <div className="empty-state">{dict.common.loading}</div>
          ) : entries.length === 0 ? (
            <div className="empty-state">{dict.repo.noEntries}</div>
          ) : (
            <table className="data-table">
              <thead>
                <tr>
                  <th>{dict.common.name}</th>
                  <th style={{ width: 90 }}>{dict.common.size}</th>
                  <th style={{ width: 80 }}>{dict.common.revision}</th>
                  <th style={{ width: 120 }}>{dict.common.author}</th>
                  <th style={{ width: 145 }}>{dict.common.date}</th>
                  <th style={{ width: 34 }} />
                </tr>
              </thead>
              <tbody>
                {entries.map((e) => (
                  <tr
                    key={e.fullUrl}
                    className={`row-item ${selected?.fullUrl === e.fullUrl ? "selected" : ""}`}
                    onClick={() => setSelected(e)}
                    onDoubleClick={() => {
                      if (e.kind === "dir") void loadDir(e.fullUrl);
                      else void handleViewFile(e);
                    }}
                  >
                    <td>
                      <div className="cell-path">
                        {e.kind === "dir" ? (
                          <Folder size={14} style={{ color: "var(--accent)", flexShrink: 0 }} />
                        ) : (
                          <File size={13} style={{ color: "var(--text-tertiary)", flexShrink: 0 }} />
                        )}
                        <span className="cell-name">{e.name}</span>
                      </div>
                    </td>
                    <td className="mono" style={{ color: "var(--text-tertiary)", fontSize: 11.5 }}>
                      {e.kind === "file" && e.size != null ? formatBytes(e.size) : "—"}
                    </td>
                    <td className="mono" style={{ color: "var(--accent-text)", fontSize: 11.5 }}>
                      r{e.commitRev}
                    </td>
                    <td style={{ color: "var(--text-secondary)" }}>{e.commitAuthor || "—"}</td>
                    <td className="mono" style={{ color: "var(--text-tertiary)", fontSize: 11.3 }}>
                      {formatShortDate(e.commitDate)}
                    </td>
                    <td>{e.lockOwner && <Lock size={12} style={{ color: "var(--status-locked)" }} />}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        {filePreview && (
          <div style={{ width: "44%", borderLeft: "1px solid var(--border-subtle)", display: "flex", flexDirection: "column", background: "var(--bg-code)" }}>
            <div className="diff-toolbar">
              <strong className="mono">{dict.repo.filePreview}: {filePreview.name}</strong>
              <button className="btn sm ghost" onClick={() => setFilePreview(null)}>
                {dict.common.close}
              </button>
            </div>
            <pre className="diff-scroll" style={{ margin: 0, padding: 12 }}>
              {filePreview.content}
            </pre>
          </div>
        )}
      </div>
    </div>
  );
}
