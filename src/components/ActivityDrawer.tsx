import { useEffect, useRef } from "react";
import { Ban, Trash2, X } from "lucide-react";
import type { I18nDict } from "../i18n/zh";
import type { ActivityEvent } from "../types/svn";

interface ActivityDrawerProps {
  dict: I18nDict;
  height: number;
  events: ActivityEvent[];
  activeTaskIds: string[];
  onClear: () => void;
  onCancelTask: (taskId: string) => void;
  onClose: () => void;
}

export function ActivityDrawer({
  dict,
  height,
  events,
  activeTaskIds,
  onClear,
  onCancelTask,
  onClose,
}: ActivityDrawerProps) {
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [events.length]);

  return (
    <div className="activity-drawer" style={{ height }}>
      <div className="activity-header">
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <strong>{dict.activity.title}</strong>
          {activeTaskIds.length > 0 && (
            <span className="st-badge st-incoming">
              {dict.activity.running} ({activeTaskIds.length})
            </span>
          )}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          {activeTaskIds.length > 0 && (
            <button
              className="btn sm danger"
              onClick={() => activeTaskIds.forEach((id) => onCancelTask(id))}
            >
              <Ban size={12} />
              {dict.activity.cancel}
            </button>
          )}
          <button
            className="mini-icon-btn"
            style={{ color: "#94a3b8" }}
            onClick={onClear}
            title={dict.common.clear}
          >
            <Trash2 size={13} />
          </button>
          <button
            className="mini-icon-btn"
            style={{ color: "#94a3b8" }}
            onClick={onClose}
            title={dict.common.close}
          >
            <X size={14} />
          </button>
        </div>
      </div>

      <div className="activity-body" ref={scrollRef}>
        {events.length === 0 ? (
          <div style={{ color: "#64748b" }}>{dict.activity.empty}</div>
        ) : (
          events.map((ev, idx) => {
            let cls = "act-stdout";
            if (ev.stream === "meta") cls = "act-meta";
            else if (ev.stream === "stderr") cls = "act-stderr";
            else if (ev.stream === "done") cls = ev.exitCode === 0 ? "act-done-ok" : "act-done-err";
            const time = ev.timestamp.includes("T") ? ev.timestamp.split("T")[1].slice(0, 8) : ev.timestamp;
            return (
              <div key={idx} className="act-line">
                <span className="act-time">{time}</span>
                <span className={cls}>{ev.line}</span>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
