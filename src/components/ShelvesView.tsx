import { useEffect, useState } from "react";
import { Archive, ArchiveRestore, Play, Trash2 } from "lucide-react";
import type { I18nDict } from "../i18n/zh";
import type { DiffResult, ShelfItem } from "../types/svn";
import { fmt } from "../i18n";
import { formatShortDate } from "../lib/format";
import { api } from "../lib/tauri";
import { confirmDialog } from "../lib/dialog";
import { DiffViewer } from "./DiffViewer";

interface ShelvesViewProps {
  dict: I18nDict;
  wcPath: string;
  onChanged: () => void;
  onNotify: (msg: string, kind?: "success" | "info" | "warn" | "error") => void;
  onError: (err: unknown) => void;
}

export function ShelvesView({ dict, wcPath, onChanged, onNotify, onError }: ShelvesViewProps) {
  const [shelves, setShelves] = useState<ShelfItem[]>([]);
  const [selected, setSelected] = useState<ShelfItem | null>(null);
  const [diff, setDiff] = useState<DiffResult | null>(null);
  const [name, setName] = useState("");
  const [message, setMessage] = useState("");
  const [revertAfter, setRevertAfter] = useState(true);
  const [showForm, setShowForm] = useState(false);

  const load = async () => {
    try {
      const list = await api.shelfList(wcPath);
      setShelves(list);
      if (selected && !list.find((s) => s.id === selected.id)) {
        setSelected(null);
        setDiff(null);
      }
    } catch (err) {
      onError(err);
    }
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wcPath]);

  const selectShelf = async (item: ShelfItem) => {
    setSelected(item);
    try {
      const d = await api.shelfDiff(item.id);
      setDiff(d);
    } catch (err) {
      onError(err);
    }
  };

  const handleCreate = async () => {
    const shelfName = name.trim() || `Shelf ${new Date().toLocaleTimeString()}`;
    try {
      const created = await api.shelfCreate(wcPath, shelfName, message.trim(), revertAfter);
      setName("");
      setMessage("");
      setShowForm(false);
      onNotify(dict.toast.shelved, "success");
      await load();
      await selectShelf(created);
      onChanged();
    } catch (err) {
      onError(err);
    }
  };

  const handleApply = async (item: ShelfItem) => {
    try {
      await api.shelfApply(item.id);
      onNotify(dict.toast.shelfApplied, "success");
      onChanged();
    } catch (err) {
      onError(err);
    }
  };

  const handlePop = async (item: ShelfItem) => {
    try {
      await api.shelfPop(item.id);
      onNotify(dict.toast.shelfApplied, "success");
      setSelected(null);
      setDiff(null);
      await load();
      onChanged();
    } catch (err) {
      onError(err);
    }
  };

  const handleDrop = async (item: ShelfItem) => {
    const ok = await confirmDialog({
      title: dict.shelves.dropBtn,
      message: fmt(dict.shelves.confirmDrop, { name: item.name }),
      confirmLabel: dict.common.delete,
      danger: true,
    });
    if (!ok) return;
    try {
      await api.shelfDrop(item.id);
      if (selected?.id === item.id) {
        setSelected(null);
        setDiff(null);
      }
      await load();
    } catch (err) {
      onError(err);
    }
  };

  return (
    <div className="view-body">
      <div className="subbar">
        <div className="subbar-group">
          <strong>{dict.shelves.title}</strong>
          <span style={{ color: "var(--text-tertiary)", fontSize: 12 }}>{dict.shelves.desc}</span>
        </div>
        <button className="btn sm primary" onClick={() => setShowForm((v) => !v)}>
          <Archive size={13} />
          {dict.shelves.shelveBtn}
        </button>
      </div>

      {showForm && (
        <div style={{ padding: 12, background: "var(--bg-surface-alt)", borderBottom: "1px solid var(--border-subtle)", display: "flex", gap: 10, flexWrap: "wrap", alignItems: "flex-end" }}>
          <div className="form-field" style={{ width: 210 }}>
            <label className="form-label">{dict.shelves.nameLabel}</label>
            <input className="input sm" value={name} onChange={(e) => setName(e.target.value)} placeholder="WIP feature" />
          </div>
          <div className="form-field" style={{ flex: 1, minWidth: 200 }}>
            <label className="form-label">{dict.shelves.messageLabel}</label>
            <input className="input sm" value={message} onChange={(e) => setMessage(e.target.value)} />
          </div>
          <label className="checkbox-row" style={{ height: 28 }}>
            <input type="checkbox" checked={revertAfter} onChange={(e) => setRevertAfter(e.target.checked)} />
            {dict.shelves.revertAfter}
          </label>
          <button className="btn sm primary" onClick={() => void handleCreate()}>
            {dict.common.save}
          </button>
          <button className="btn sm" onClick={() => setShowForm(false)}>
            {dict.common.cancel}
          </button>
        </div>
      )}

      <div className="split-h">
        <div className="list-scroll" style={{ width: 350, flexShrink: 0, borderRight: "1px solid var(--border-subtle)" }}>
          {shelves.length === 0 ? (
            <div className="empty-state">
              <Archive size={22} />
              <span>{dict.shelves.empty}</span>
            </div>
          ) : (
            shelves.map((s) => (
              <div
                key={s.id}
                className={`sidebar-item ${selected?.id === s.id ? "active" : ""}`}
                style={{ borderRadius: 0, borderBottom: "1px solid var(--border-subtle)", padding: "10px 12px", cursor: "pointer", flexDirection: "column", alignItems: "stretch", gap: 6 }}
                onClick={() => void selectShelf(s)}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                  <strong style={{ fontSize: 12.8 }}>{s.name}</strong>
                  <span className="mono" style={{ fontSize: 11 }}>
                    <span style={{ color: "var(--status-added)" }}>+{s.lineAdditions}</span>{" "}
                    <span style={{ color: "var(--status-deleted)" }}>-{s.lineDeletions}</span>
                  </span>
                </div>
                {s.message && <div style={{ fontSize: 11.8, color: "var(--text-secondary)" }}>{s.message}</div>}
                <div style={{ fontSize: 11, color: "var(--text-tertiary)", display: "flex", justifyContent: "space-between" }}>
                  <span>{formatShortDate(s.createdAt)}</span>
                  <span>{s.files.length} files</span>
                </div>
                <div style={{ display: "flex", gap: 5, marginTop: 2 }} onClick={(e) => e.stopPropagation()}>
                  <button className="btn sm" onClick={() => void handleApply(s)}>
                    <Play size={11} />
                    {dict.shelves.applyBtn}
                  </button>
                  <button className="btn sm primary" onClick={() => void handlePop(s)}>
                    <ArchiveRestore size={11} />
                    {dict.shelves.popBtn}
                  </button>
                  <button className="btn sm danger" onClick={() => void handleDrop(s)}>
                    <Trash2 size={11} />
                  </button>
                </div>
              </div>
            ))
          )}
        </div>

        <DiffViewer
          dict={dict}
          diff={diff}
          ignoreWhitespace={false}
          emptyLabel={dict.shelves.previewHint}
        />
      </div>
    </div>
  );
}
