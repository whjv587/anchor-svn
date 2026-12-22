import { useEffect, useState } from "react";
import { Plus, SlidersHorizontal, Trash2 } from "lucide-react";
import type { I18nDict } from "../i18n/zh";
import type { PropertyItem } from "../types/svn";
import { joinPath } from "../lib/format";
import { api } from "../lib/tauri";

interface PropertiesViewProps {
  dict: I18nDict;
  wcPath: string;
  initialRelPath?: string;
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
  onNotify,
  onError,
}: PropertiesViewProps) {
  const [relPath, setRelPath] = useState(initialRelPath);
  const [recursive, setRecursive] = useState(false);
  const [items, setItems] = useState<PropertyItem[]>([]);
  const [propName, setPropName] = useState("svn:ignore");
  const [propValue, setPropValue] = useState("");
  const [loading, setLoading] = useState(false);

  const fullTarget = () => (relPath.trim() ? joinPath(wcPath, relPath.trim()) : wcPath);

  const load = async () => {
    setLoading(true);
    try {
      const list = await api.proplist(fullTarget(), recursive);
      setItems(list);
    } catch (err) {
      onError(err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    setRelPath(initialRelPath);
  }, [initialRelPath]);

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wcPath, relPath, recursive]);

  const handleSave = async () => {
    if (!propName.trim()) return;
    try {
      await api.propset(fullTarget(), propName.trim(), propValue);
      onNotify(`${propName.trim()} saved`, "success");
      await load();
    } catch (err) {
      onError(err);
    }
  };

  const handleDelete = async (target: string, name: string) => {
    try {
      await api.propdel(target, name);
      onNotify(`${name} deleted`, "info");
      await load();
    } catch (err) {
      onError(err);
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
            <input type="checkbox" checked={recursive} onChange={(e) => setRecursive(e.target.checked)} />
            {dict.props.recursive}
          </label>
          <button className="btn sm" onClick={() => void load()} disabled={loading}>
            {dict.common.refresh}
          </button>
        </div>
      </div>

      <div className="split-h">
        <div className="list-scroll" style={{ flex: 1, borderRight: "1px solid var(--border-subtle)" }}>
          {items.length === 0 ? (
            <div className="empty-state">
              <SlidersHorizontal size={22} />
              <span>{dict.props.noProps}</span>
            </div>
          ) : (
            <table className="data-table">
              <thead>
                <tr>
                  <th style={{ width: 180 }}>{dict.props.propName}</th>
                  <th>{dict.props.propValue}</th>
                  <th style={{ width: 150 }}>{dict.common.path}</th>
                  <th style={{ width: 60 }} />
                </tr>
              </thead>
              <tbody>
                {items.map((it, idx) => (
                  <tr
                    key={`${it.target}-${it.name}-${idx}`}
                    className="row-item"
                    onClick={() => {
                      setPropName(it.name);
                      setPropValue(it.value);
                    }}
                  >
                    <td className="mono" style={{ fontWeight: 600, color: "var(--accent-text)" }}>
                      {it.name}
                    </td>
                    <td className="mono" style={{ whiteSpace: "pre-wrap", fontSize: 11.5 }}>
                      {it.value}
                    </td>
                    <td className="mono" style={{ fontSize: 11, color: "var(--text-tertiary)" }}>
                      {it.target === wcPath ? "." : it.target.replace(wcPath, "").replace(/^[\\/]/, "")}
                    </td>
                    <td>
                      <button
                        className="mini-icon-btn"
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleDelete(it.target, it.name);
                        }}
                        title={dict.common.delete}
                      >
                        <Trash2 size={13} />
                      </button>
                    </td>
                  </tr>
                ))}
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

          <button className="btn primary" onClick={() => void handleSave()} disabled={!propName.trim()}>
            <Plus size={13} />
            {dict.common.save}
          </button>
        </div>
      </div>
    </div>
  );
}
