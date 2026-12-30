import { useEffect, useRef, useState } from "react";
import { Archive, ArchiveRestore, Play, Trash2 } from "lucide-react";
import type { I18nDict } from "../i18n/zh";
import type { DiffResult, ShelfItem } from "../types/svn";
import { fmt } from "../i18n";
import { formatShortDate } from "../lib/format";
import { describeShelfApply } from "../lib/results";
import { api } from "../lib/tauri";
import { confirmDialog } from "../lib/dialog";
import { DiffViewer } from "./DiffViewer";
import { IndeterminateBar, Spinner, ViewSkeleton } from "./LoadingUI";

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
  const [loading, setLoading] = useState(false);
  const [diffLoading, setDiffLoading] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [message, setMessage] = useState("");
  const [revertAfter, setRevertAfter] = useState(true);
  const [showForm, setShowForm] = useState(false);
  const diffReqIdRef = useRef(0);

  const load = async () => {
    setLoading(true);
    try {
      const list = await api.shelfList(wcPath);
      setShelves(list);
      if (selected && !list.find((s) => s.id === selected.id)) {
        setSelected(null);
        setDiff(null);
      }
    } catch (err) {
      onError(err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wcPath]);

  const selectShelf = async (item: ShelfItem) => {
    diffReqIdRef.current += 1;
    const reqId = diffReqIdRef.current;
    setSelected(item);
    setDiffLoading(true);
    try {
      const d = await api.shelfDiff(item.id);
      if (reqId !== diffReqIdRef.current) return;
      setDiff(d);
    } catch (err) {
      if (reqId === diffReqIdRef.current) {
        onError(err);
      }
    } finally {
      if (reqId === diffReqIdRef.current) {
        setDiffLoading(false);
      }
    }
  };

  const handleCreate = async () => {
    if (busyAction) return;
    const shelfName = name.trim() || `Shelf ${new Date().toLocaleTimeString()}`;
    setBusyAction("create");
    try {
      const created = await api.shelfCreate(wcPath, [], shelfName, message.trim(), revertAfter);
      setName("");
      setMessage("");
      setShowForm(false);
      onNotify(dict.toast.shelved, "success");
      await load();
      await selectShelf(created);
      onChanged();
    } catch (err) {
      onError(err);
    } finally {
      setBusyAction(null);
    }
  };

  const handleApply = async (item: ShelfItem) => {
    if (busyAction) return;
    setBusyAction(`apply:${item.id}`);
    try {
      const { message, kind } = describeShelfApply(dict, await api.shelfApply(item.id));
      onNotify(message, kind);
      onChanged();
    } catch (err) {
      onError(err);
    } finally {
      setBusyAction(null);
    }
  };

  const handlePop = async (item: ShelfItem) => {
    if (busyAction) return;
    setBusyAction(`pop:${item.id}`);
    try {
      const { message, kind } = describeShelfApply(dict, await api.shelfPop(item.id));
      onNotify(message, kind);
      await load();
      onChanged();
    } catch (err) {
      onError(err);
    } finally {
      setBusyAction(null);
    }
  };

  const handleDrop = async (item: ShelfItem) => {
    if (busyAction) return;
    const ok = await confirmDialog({
      title: dict.shelves.dropBtn,
      message: fmt(dict.shelves.confirmDrop, { name: item.auto ? dict.shelves.autoBackup : item.name }),
      confirmLabel: dict.common.delete,
      danger: true,
    });
    if (!ok) return;
    setBusyAction(`drop:${item.id}`);
    try {
      await api.shelfDrop(item.id);
      if (selected?.id === item.id) {
        setSelected(null);
        setDiff(null);
      }
      await load();
    } catch (err) {
      onError(err);
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <div className="view-body">
      <div className="subbar">
        <div className="subbar-group">
          <strong>{dict.shelves.title}</strong>
          <span style={{ color: "var(--text-tertiary)", fontSize: 12 }}>{dict.shelves.desc}</span>
        </div>
        <button className="btn sm primary" disabled={Boolean(busyAction)} onClick={() => setShowForm((v) => !v)}>
          <Archive size={13} />
          {dict.shelves.shelveBtn}
        </button>
        {(loading && shelves.length > 0) || busyAction ? <IndeterminateBar subtle className="overlay-bar" /> : null}
      </div>

      {showForm && (
        <div style={{ padding: 12, background: "var(--bg-surface-alt)", borderBottom: "1px solid var(--border-subtle)", display: "flex", gap: 10, flexWrap: "wrap", alignItems: "flex-end" }}>
          <div className="form-field" style={{ width: 210 }}>
            <label className="form-label">{dict.shelves.nameLabel}</label>
            <input className="input sm" value={name} disabled={busyAction === "create"} onChange={(e) => setName(e.target.value)} placeholder="WIP feature" />
          </div>
          <div className="form-field" style={{ flex: 1, minWidth: 200 }}>
            <label className="form-label">{dict.shelves.messageLabel}</label>
            <input className="input sm" value={message} disabled={busyAction === "create"} onChange={(e) => setMessage(e.target.value)} />
          </div>
          <label className="checkbox-row" style={{ height: 28 }}>
            <input type="checkbox" checked={revertAfter} disabled={busyAction === "create"} onChange={(e) => setRevertAfter(e.target.checked)} />
            {dict.shelves.revertAfter}
          </label>
          <button className="btn sm primary" disabled={Boolean(busyAction)} onClick={() => void handleCreate()}>
            {busyAction === "create" && <Spinner size={12} />}
            <span>{busyAction === "create" ? dict.loading.shelving : dict.common.save}</span>
          </button>
          <button className="btn sm" disabled={busyAction === "create"} onClick={() => setShowForm(false)}>
            {dict.common.cancel}
          </button>
        </div>
      )}

      <div className="split-h">
        <div className="list-scroll" style={{ width: 350, flexShrink: 0, borderRight: "1px solid var(--border-subtle)" }}>
          {loading && shelves.length === 0 ? (
            <ViewSkeleton variant="table" label={dict.loading.loadingShelves} rows={5} />
          ) : shelves.length === 0 ? (
            <div className="empty-state">
              <div className="empty-state-icon">
                <Archive size={22} />
              </div>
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
                  <strong style={{ fontSize: 12.8 }}>{s.auto ? dict.shelves.autoBackup : s.name}</strong>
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
                  <button className="btn sm" disabled={Boolean(busyAction)} onClick={() => void handleApply(s)}>
                    {busyAction === `apply:${s.id}` ? <Spinner size={11} /> : <Play size={11} />}
                    {busyAction === `apply:${s.id}` ? dict.loading.applyingShelf : dict.shelves.applyBtn}
                  </button>
                  <button className="btn sm primary" disabled={Boolean(busyAction)} onClick={() => void handlePop(s)}>
                    {busyAction === `pop:${s.id}` ? <Spinner size={11} /> : <ArchiveRestore size={11} />}
                    {busyAction === `pop:${s.id}` ? dict.loading.applyingShelf : dict.shelves.popBtn}
                  </button>
                  <button className="btn sm danger" disabled={Boolean(busyAction)} onClick={() => void handleDrop(s)}>
                    {busyAction === `drop:${s.id}` ? <Spinner size={11} /> : <Trash2 size={11} />}
                  </button>
                </div>
              </div>
            ))
          )}
        </div>

        <DiffViewer
          dict={dict}
          diff={diff}
          loading={diffLoading}
          ignoreWhitespace={false}
          emptyLabel={dict.shelves.previewHint}
        />
      </div>
    </div>
  );
}
