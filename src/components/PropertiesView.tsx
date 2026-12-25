import { useEffect, useRef, useState } from "react";
import { Plus, RefreshCw, SlidersHorizontal, Trash2 } from "lucide-react";
import type { I18nDict } from "../i18n/zh";
import type { PropertyItem } from "../types/svn";
import { joinPath, splitForMiddleEllipsis } from "../lib/format";
import { api } from "../lib/tauri";
import { wcCache } from "../lib/wcCache";
import { IndeterminateBar, Spinner, ViewSkeleton } from "./LoadingUI";

interface PropertiesViewProps {
  dict: I18nDict;
  wcPath: string;
  initialRelPath?: string;
  onPropsChanged?: () => void;
  onNotify: (msg: string, kind?: "success" | "info" | "warn" | "error") => void;
  onError: (err: unknown) => void;
}

const PRESETS = [
  { name: "svn:ignore", value: "node_modules\ntarget\ndist\n.DS_Store\n" },
  { name: "svn:global-ignores", value: "*.log\n*.tmp\n.DS_Store\n" },
  { name: "svn:eol-style", value: "native" },
  { name: "svn:needs-lock", value: "*" },
  { name: "svn:executable", value: "*" },
  { name: "svn:keywords", value: "Id Rev Author Date" },
  { name: "svn:externals", value: "" },
];

export function PropertiesView({
  dict,
  wcPath,
  initialRelPath = "",
  onPropsChanged,
  onNotify,
  onError,
}: PropertiesViewProps) {
  const [relPath, setRelPath] = useState(initialRelPath);
  const [recursive, setRecursive] = useState(false);
  const [items, setItems] = useState<PropertyItem[]>([]);
  const [propName, setPropName] = useState("svn:ignore");
  const [propValue, setPropValue] = useState("");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deletingKey, setDeletingKey] = useState<string | null>(null);
  const reqIdRef = useRef(0);

  const fullTarget = () => (relPath.trim() ? joinPath(wcPath, relPath.trim()) : wcPath);

  const load = async (force = false) => {
    const cached = wcCache.getPropsCache(wcPath, relPath, recursive);
    if (cached) {
      setItems(cached.items);
      if (!force && !cached.dirty && Date.now() - cached.updatedAt < 15_000) {
        setLoading(false);
        return;
      }
    }
    reqIdRef.current += 1;
    const reqId = reqIdRef.current;
    setLoading(true);
    try {
      const list = await api.proplist(fullTarget(), recursive);
      if (reqId !== reqIdRef.current) return;
      wcCache.setPropsCache(wcPath, relPath, recursive, list);
      setItems(list);
    } catch (err) {
      if (reqId === reqIdRef.current) {
        onError(err);
      }
    } finally {
      if (reqId === reqIdRef.current) {
        setLoading(false);
      }
    }
  };

  useEffect(() => {
    setRelPath(initialRelPath);
  }, [initialRelPath]);

  useEffect(() => {
    void load(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wcPath, relPath, recursive]);

  const handleSave = async () => {
    if (saving || !propName.trim()) return;
    setSaving(true);
    try {
      await api.propset(fullTarget(), propName.trim(), propValue);
      wcCache.markWcDirty(wcPath, { includeProps: true });
      onNotify(`${propName.trim()} saved`, "success");
      onPropsChanged?.();
      await load(true);
    } catch (err) {
      onError(err);
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (target: string, name: string) => {
    const key = `${target}::${name}`;
    if (deletingKey) return;
    setDeletingKey(key);
    try {
      await api.propdel(target, name);
      wcCache.markWcDirty(wcPath, { includeProps: true });
      onNotify(`${name} deleted`, "info");
      onPropsChanged?.();
      await load(true);
    } catch (err) {
      onError(err);
    } finally {
      setDeletingKey(null);
    }
  };

  return (
    <div className="view-body">
      <div className="subbar">
        <div className="subbar-group" style={{ flex: 1 }}>
          <input
            className="input sm mono"
            style={{ width: 320 }}
            placeholder={dict.props.targetPath}
            value={relPath}
            onChange={(e) => setRelPath(e.target.value)}
          />
          <label className="checkbox-row" style={{ fontSize: 11.8, color: "var(--text-secondary)" }}>
            <input type="checkbox" checked={recursive} disabled={loading} onChange={(e) => setRecursive(e.target.checked)} />
            {dict.props.recursive}
          </label>
          <button className="btn sm" onClick={() => void load(true)} disabled={loading}>
            <RefreshCw size={12} className={loading ? "spin" : ""} />
            <span>{dict.common.refresh}</span>
          </button>
        </div>
        {loading && items.length > 0 && <IndeterminateBar subtle className="overlay-bar" />}
      </div>

      <div className="split-h">
        <div className="list-scroll" style={{ flex: 1, borderRight: "1px solid var(--border-subtle)" }}>
          {loading && items.length === 0 ? (
            <ViewSkeleton variant="table" label={dict.loading.loadingProps} rows={6} />
          ) : items.length === 0 ? (
            <div className="empty-state">
              <div className="empty-state-icon">
                <SlidersHorizontal size={22} />
              </div>
              <span>{dict.props.noProps}</span>
            </div>
          ) : (
            <table className="data-table">
              <colgroup>
                <col style={{ width: 168 }} />
                <col />
                <col style={{ width: 150 }} />
                <col style={{ width: 42 }} />
              </colgroup>
              <thead>
                <tr>
                  <th className="col-meta">{dict.props.propName}</th>
                  <th>{dict.props.propValue}</th>
                  <th className="col-meta">{dict.common.path}</th>
                  <th className="col-meta" />
                </tr>
              </thead>
              <tbody>
                {items.map((it, idx) => {
                  const key = `${it.target}::${it.name}`;
                  const isDeleting = deletingKey === key;
                  const relTarget =
                    it.target === wcPath ? "." : it.target.replace(wcPath, "").replace(/^[\\/]/, "");
                  const [tHead, tTail] = splitForMiddleEllipsis(relTarget, "path");
                  return (
                    <tr
                      key={`${it.target}-${it.name}-${idx}`}
                      className="row-item"
                      onClick={() => {
                        setPropName(it.name);
                        setPropValue(it.value);
                      }}
                    >
                      <td className="col-meta mono" style={{ fontWeight: 600, color: "var(--accent-text)" }} title={it.name}>
                        {it.name}
                      </td>
                      <td className="mono" style={{ whiteSpace: "pre-wrap", wordBreak: "break-word", overflowWrap: "anywhere", fontSize: 11.5 }}>
                        {it.value}
                      </td>
                      <td className="col-meta mono" style={{ fontSize: 11, color: "var(--text-tertiary)" }} title={relTarget}>
                        <span className="mid-ellipsis">
                          <span className="mid-ellipsis-head">{tHead}</span>
                          {tTail && <span className="mid-ellipsis-tail">{tTail}</span>}
                        </span>
                      </td>
                      <td className="col-meta">
                        <button
                          className="mini-icon-btn"
                          disabled={Boolean(deletingKey)}
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleDelete(it.target, it.name);
                          }}
                          title={dict.common.delete}
                        >
                          {isDeleting ? <Spinner size={13} /> : <Trash2 size={13} />}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>

        <div style={{ width: 340, padding: 14, display: "flex", flexDirection: "column", gap: 12, overflowY: "auto", background: "var(--bg-surface-alt)" }}>
          <h3 style={{ margin: 0, fontSize: 13 }}>{dict.props.addProp}</h3>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 5 }}>
            {PRESETS.map((p) => (
              <button
                key={p.name}
                className="chip"
                onClick={() => {
                  setPropName(p.name);
                  setPropValue(p.value);
                }}
              >
                {p.name.replace("svn:", "")}
              </button>
            ))}
          </div>

          <div className="form-field">
            <label className="form-label">{dict.props.propName}</label>
            <input className="input mono" value={propName} onChange={(e) => setPropName(e.target.value)} />
          </div>

          <div className="form-field">
            <label className="form-label">{dict.props.propValue}</label>
            <textarea
              className="textarea mono"
              rows={6}
              value={propValue}
              onChange={(e) => setPropValue(e.target.value)}
            />
          </div>

          <button className="btn primary" onClick={() => void handleSave()} disabled={saving || !propName.trim()}>
            {saving ? <Spinner size={13} /> : <Plus size={13} />}
            <span>{saving ? dict.loading.savingProp : dict.common.save}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
