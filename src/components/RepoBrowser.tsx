import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUp,
  Copy,
  Download,
  File,
  Folder,
  FolderPlus,
  GitBranch,
  GitCompare,
  GitMerge,
  History,
  Lock,
  Pencil,
  RefreshCw,
  Server,
  Trash2,
  Upload,
} from "lucide-react";
import { open } from "@tauri-apps/plugin-dialog";
import type { I18nDict } from "../i18n/zh";
import type { RepoEntry } from "../types/svn";
import { fmt } from "../i18n";
import { baseName, formatBytes, formatShortDate, splitForMiddleEllipsis } from "../lib/format";
import { api } from "../lib/tauri";
import { promptDialog } from "../lib/dialog";
import { IndeterminateBar, Spinner, ViewSkeleton } from "./LoadingUI";
import { RevisionPicker } from "./RevisionPicker";

interface RepoBrowserProps {
  dict: I18nDict;
  initialUrl: string;
  activeWcUrl?: string | null;
  onCompareWithWc?: (relPath: string, fullUrl: string, rev: string) => void;
  onCompareRevisions?: (opts: {
    target: string;
    isFile: boolean;
    relPath?: string;
    initialLeftRev?: string;
    initialRightRev?: string;
  }) => void;
  onCheckoutUrl: (url: string) => void;
  onExportUrl: (url: string) => void;
  onBranchUrl: (url: string) => void;
  onMergeUrl?: (url: string) => void;
  onViewLogUrl: (url: string) => void;
  onNotify: (msg: string, kind?: "success" | "info" | "warn" | "error") => void;
  onError: (err: unknown) => void;
}

export function RepoBrowser({
  dict,
  initialUrl,
  activeWcUrl,
  onCompareWithWc,
  onCompareRevisions,
  onCheckoutUrl,
  onExportUrl,
  onBranchUrl,
  onMergeUrl,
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
  const [previewLoading, setPreviewLoading] = useState(false);
  const [mutating, setMutating] = useState<"mkdir" | "delete" | "rename" | "import" | null>(null);
  const [filePreview, setFilePreview] = useState<{ name: string; content: string } | null>(null);
  const listReqIdRef = useRef(0);
  const previewReqIdRef = useRef(0);

  const selectedWcRelPath = useMemo(() => {
    if (!selected || selected.kind !== "file" || !activeWcUrl) return null;
    const base = activeWcUrl.trim().replace(/\/+$/, "");
    if (!base) return null;
    const targetUrl = selected.fullUrl.trim();
    if (!targetUrl.startsWith(`${base}/`)) return null;
    const rawRel = targetUrl.slice(base.length + 1);
    try {
      return decodeURIComponent(rawRel);
    } catch {
      return rawRel;
    }
  }, [selected, activeWcUrl]);

  const loadDir = async (url: string, rev = revInput) => {
    const clean = url.trim().replace(/\/+$/, "");
    if (!clean) return;
    listReqIdRef.current += 1;
    const reqId = listReqIdRef.current;
    setLoading(true);
    setFilePreview(null);
    setPreviewLoading(false);
    try {
      const list = await api.list(clean, rev && rev !== "HEAD" ? rev : null);
      if (reqId !== listReqIdRef.current) return;
      list.sort((a, b) => {
        if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
      setEntries(list);
      setCurrentUrl(clean);
      setUrlInput(clean);
      setSelected(null);
    } catch (err) {
      if (reqId === listReqIdRef.current) {
        onError(err);
      }
    } finally {
      if (reqId === listReqIdRef.current) {
        setLoading(false);
      }
    }
  };

  useEffect(() => {
    if (initialUrl) {
      setEntries([]);
      setSelected(null);
      setFilePreview(null);
      setPreviewLoading(false);
      setUrlInput(initialUrl);
      setCurrentUrl(initialUrl);
      void loadDir(initialUrl, "HEAD");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialUrl]);

  const goUp = () => {
    if (!currentUrl || loading) return;
    const match = currentUrl.match(/^([a-z+]+:\/\/[^/]*)(.*)$/i);
    if (!match) return;
    const origin = match[1];
    const path = match[2].replace(/\/+$/, "");
    if (!path) return;
    const parent = path.slice(0, path.lastIndexOf("/"));
    void loadDir(origin + parent);
  };

  const handleViewFile = async (entry: RepoEntry) => {
    previewReqIdRef.current += 1;
    const reqId = previewReqIdRef.current;
    setPreviewLoading(true);
    setFilePreview({ name: entry.name, content: "" });
    try {
      const content = await api.cat(entry.fullUrl, revInput !== "HEAD" ? revInput : null);
      if (reqId !== previewReqIdRef.current) return;
      setFilePreview({ name: entry.name, content: content.slice(0, 200_000) });
    } catch (err) {
      if (reqId === previewReqIdRef.current) {
        setFilePreview(null);
        onError(err);
      }
    } finally {
      if (reqId === previewReqIdRef.current) {
        setPreviewLoading(false);
      }
    }
  };

  const handleMkdir = async () => {
    if (mutating) return;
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
    setMutating("mkdir");
    try {
      const newUrl = `${currentUrl.replace(/\/+$/, "")}/${name}`;
      await api.remoteMkdir(newUrl, msg, true);
      onNotify(dict.toast.committed, "success");
      await loadDir(currentUrl);
    } catch (err) {
      onError(err);
    } finally {
      setMutating(null);
    }
  };

  const handleRename = async (entry: RepoEntry) => {
    if (mutating) return;
    const res = await promptDialog({
      title: dict.repo.rename,
      message: dict.repo.renameHint,
      fields: [
        { key: "url", label: dict.common.url, defaultValue: entry.fullUrl, required: true, monospace: true },
        { key: "message", label: dict.repo.commitMsgPrompt, placeholder: `Rename ${entry.name}` },
      ],
      confirmLabel: dict.common.confirm,
    });
    const dst = res?.url?.trim().replace(/\/+$/, "");
    if (!res || !dst || dst === entry.fullUrl) return;
    setMutating("rename");
    try {
      await api.remoteMove(entry.fullUrl, dst, res.message?.trim() || `Rename ${entry.name}`);
      onNotify(dict.toast.committed, "success");
      await loadDir(currentUrl);
    } catch (err) {
      onError(err);
    } finally {
      setMutating(null);
    }
  };

  const handleImport = async () => {
    if (mutating) return;
    const source = await open({ directory: true, multiple: false });
    if (typeof source !== "string") return;
    const res = await promptDialog({
      title: dict.repo.importFolder,
      message: fmt(dict.repo.importHint, { path: source }),
      fields: [
        { key: "name", label: dict.repo.folderNamePrompt, defaultValue: baseName(source), required: true, monospace: true },
        { key: "message", label: dict.repo.commitMsgPrompt, placeholder: `Import ${baseName(source)}` },
      ],
      confirmLabel: dict.repo.importFolder,
    });
    const name = res?.name?.trim();
    if (!res || !name) return;
    setMutating("import");
    try {
      const url = `${currentUrl.replace(/\/+$/, "")}/${name}`;
      await api.importFolder(source, url, res.message?.trim() || `Import ${name}`);
      onNotify(dict.toast.committed, "success");
      await loadDir(currentUrl);
    } catch (err) {
      onError(err);
    } finally {
      setMutating(null);
    }
  };

  const handleDelete = async (entry: RepoEntry) => {
    if (mutating) return;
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
    setMutating("delete");
    try {
      await api.remoteDelete(entry.fullUrl, msg);
      onNotify(dict.toast.committed, "success");
      await loadDir(currentUrl);
    } catch (err) {
      onError(err);
    } finally {
      setMutating(null);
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
        <div className="empty-state-icon">
          <Server size={24} />
        </div>
        <span>{dict.repo.noRepo}</span>
      </div>
    );
  }

  return (
    <div className="view-body">
      <div className="subbar">
        <div className="subbar-group" style={{ flex: "1 1 100%", flexWrap: "nowrap" }}>
          <button className="btn sm" onClick={goUp} disabled={loading} title={dict.repo.up}>
            <ArrowUp size={13} />
          </button>
          <input
            className="input sm mono"
            style={{ flex: 1, minWidth: 180 }}
            value={urlInput}
            onChange={(e) => setUrlInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !loading) void loadDir(urlInput);
            }}
          />
          <RevisionPicker
            dict={dict}
            size="sm"
            style={{ width: 118, flexShrink: 0 }}
            target={urlInput.trim() || currentUrl}
            presets={["HEAD"]}
            format="numeric"
            value={revInput}
            disabled={loading}
            placeholder="HEAD"
            onChange={setRevInput}
            onCommit={(val) => {
              if (!loading) void loadDir(urlInput, val);
            }}
            onError={onError}
          />
          <button className="btn sm primary" onClick={() => void loadDir(urlInput, revInput)} disabled={loading}>
            <span>{dict.repo.go}</span>
          </button>
          <button className="btn sm" onClick={() => void loadDir(currentUrl, revInput)} disabled={loading} title={dict.common.refresh}>
            <RefreshCw size={12} className={loading ? "spin" : ""} />
          </button>
        </div>

        <div className="subbar-group">
          <button className="btn sm" onClick={() => void handleImport()} disabled={loading || Boolean(mutating)} title={dict.repo.importFolder}>
            {mutating === "import" ? <Spinner size={12} /> : <Upload size={12} />}
          </button>
          <button className="btn sm" onClick={handleMkdir} disabled={loading || Boolean(mutating)} title={dict.repo.newFolder}>
            {mutating === "mkdir" ? <Spinner size={13} /> : <FolderPlus size={13} />}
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
          {onMergeUrl && (
            <button
              className="btn sm"
              disabled={selected?.kind === "file"}
              onClick={() => onMergeUrl(selected ? selected.fullUrl : currentUrl)}
            >
              <GitMerge size={13} />
              {dict.repo.mergeToWc}
            </button>
          )}
          <button
            className="btn sm"
            onClick={() => onViewLogUrl(selected ? selected.fullUrl : currentUrl)}
          >
            <History size={13} />
            {dict.repo.viewLog}
          </button>
          {onCompareRevisions && (
            <button
              className="btn sm"
              onClick={() => {
                const targetUrl = selected ? selected.fullUrl : currentUrl;
                const isFile = selected?.kind === "file";
                const rightRev = revInput.trim() || "HEAD";
                onCompareRevisions({
                  target: targetUrl,
                  isFile,
                  relPath: isFile ? (selectedWcRelPath ?? selected?.name) : undefined,
                  initialLeftRev: "PREV",
                  initialRightRev: rightRev,
                });
              }}
              title={dict.repo.compareRevs}
            >
              <GitCompare size={13} />
              <span>{dict.repo.compareRevs}</span>
            </button>
          )}
          <button
            className="btn sm"
            onClick={() => onExportUrl(selected ? selected.fullUrl : currentUrl)}
          >
            <Download size={13} style={{ transform: "rotate(180deg)" }} />
            {dict.repo.export}
          </button>
          {selected && (
            <>
              {selectedWcRelPath && onCompareWithWc && (
                <button
                  className="btn sm"
                  onClick={() =>
                    onCompareWithWc(
                      selectedWcRelPath,
                      selected.fullUrl,
                      revInput.trim() || "HEAD"
                    )
                  }
                  title={dict.repo.compareWithWc}
                >
                  <GitCompare size={13} />
                  <span>{dict.repo.compareWithWc}</span>
                </button>
              )}
              <button className="btn sm" onClick={() => void handleCopyUrl(selected.fullUrl)} title={dict.repo.copyUrl}>
                <Copy size={12} />
              </button>
              <button
                className="btn sm"
                disabled={loading || Boolean(mutating)}
                onClick={() => void handleRename(selected)}
                title={dict.repo.rename}
              >
                {mutating === "rename" ? <Spinner size={12} /> : <Pencil size={12} />}
              </button>
              <button
                className="btn sm danger"
                disabled={loading || Boolean(mutating)}
                onClick={() => void handleDelete(selected)}
                title={dict.repo.delete}
              >
                {mutating === "delete" ? <Spinner size={12} /> : <Trash2 size={12} />}
              </button>
            </>
          )}
        </div>
        {(loading && entries.length > 0) || mutating ? <IndeterminateBar subtle className="overlay-bar" /> : null}
      </div>

      <div className="split-h">
        <div className="list-scroll" style={{ flex: 1 }}>
          {loading && entries.length === 0 ? (
            <ViewSkeleton variant="table" label={dict.loading.loadingRepo} rows={8} />
          ) : entries.length === 0 ? (
            <div className="empty-state">{dict.repo.noEntries}</div>
          ) : (
            <table className="data-table">
              <colgroup>
                <col />
                <col style={{ width: 84 }} />
                <col style={{ width: 76 }} />
                <col style={{ width: 116 }} />
                <col style={{ width: 138 }} />
                <col style={{ width: 30 }} />
              </colgroup>
              <thead>
                <tr>
                  <th>{dict.common.name}</th>
                  <th className="col-meta">{dict.common.size}</th>
                  <th className="col-meta">{dict.common.revision}</th>
                  <th className="col-meta">{dict.common.author}</th>
                  <th className="col-meta">{dict.common.date}</th>
                  <th className="col-meta" />
                </tr>
              </thead>
              <tbody>
                {entries.map((e) => {
                  const [nHead, nTail] = splitForMiddleEllipsis(e.name, "filename");
                  return (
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
                        <div className="cell-path" title={e.name}>
                          {e.kind === "dir" ? (
                            <Folder size={14} style={{ color: "var(--accent)", flexShrink: 0 }} />
                          ) : (
                            <File size={13} style={{ color: "var(--text-tertiary)", flexShrink: 0 }} />
                          )}
                          <span className="cell-name" style={{ flex: 1 }}>
                            {nTail ? (
                              <span className="mid-ellipsis">
                                <span className="mid-ellipsis-head">{nHead}</span>
                                <span className="mid-ellipsis-tail">{nTail}</span>
                              </span>
                            ) : (
                              e.name
                            )}
                          </span>
                        </div>
                      </td>
                      <td className="col-meta mono" style={{ color: "var(--text-tertiary)", fontSize: 11.5 }}>
                        {e.kind === "file" && e.size != null ? formatBytes(e.size) : "—"}
                      </td>
                      <td className="col-meta mono" style={{ color: "var(--accent-text)", fontSize: 11.5 }}>
                        r{e.commitRev}
                      </td>
                      <td className="col-meta" style={{ color: "var(--text-secondary)" }} title={e.commitAuthor || ""}>
                        {e.commitAuthor || "—"}
                      </td>
                      <td className="col-meta mono" style={{ color: "var(--text-tertiary)", fontSize: 11.3 }}>
                        {formatShortDate(e.commitDate)}
                      </td>
                      <td className="col-meta">{e.lockOwner && <Lock size={12} style={{ color: "var(--status-locked)" }} />}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>

        {(filePreview || previewLoading) && (
          <div style={{ width: "44%", borderLeft: "1px solid var(--border-subtle)", display: "flex", flexDirection: "column", background: "var(--bg-code)" }}>
            <div className="diff-toolbar">
              <strong className="mono" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {dict.repo.filePreview}: {filePreview?.name || ""}
              </strong>
              <button
                className="btn sm ghost"
                onClick={() => {
                  previewReqIdRef.current += 1;
                  setPreviewLoading(false);
                  setFilePreview(null);
                }}
              >
                {dict.common.close}
              </button>
            </div>
            {previewLoading ? (
              <div className="diff-scroll">
                <ViewSkeleton variant="diff" label={dict.loading.loadingFile} rows={10} />
              </div>
            ) : (
              <pre className="diff-scroll" style={{ margin: 0, padding: 12 }}>
                {filePreview?.content}
              </pre>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
