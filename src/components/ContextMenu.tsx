import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Check } from "lucide-react";

export interface ContextMenuItem {
  id: string;
  label: string;
  icon?: React.ReactNode;
  danger?: boolean;
  disabled?: boolean;
  separator?: boolean;
  header?: boolean;
  checked?: boolean;
  onClick?: () => void;
}

interface ContextMenuProps {
  x: number;
  y: number;
  items: ContextMenuItem[];
  onClose: () => void;
}

export function ContextMenu({ x, y, items, onClose }: ContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: x, top: y });

  const normalizedItems = useMemo(() => {
    const result: ContextMenuItem[] = [];
    for (const item of items) {
      if (item.separator) {
        if (result.length === 0 || result[result.length - 1].separator) continue;
        result.push(item);
      } else {
        result.push(item);
      }
    }
    while (result.length > 0 && result[result.length - 1].separator) {
      result.pop();
    }
    return result;
  }, [items]);

  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const pad = 8;
    const left = Math.max(pad, Math.min(x, window.innerWidth - rect.width - pad));
    const top = Math.max(pad, Math.min(y, window.innerHeight - rect.height - pad));
    setPos({ left, top });
  }, [x, y, normalizedItems.length]);

  useEffect(() => {
    const onMouseDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    const onBlur = () => onClose();
    window.addEventListener("mousedown", onMouseDown, true);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("mousedown", onMouseDown, true);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("blur", onBlur);
    };
  }, [onClose]);

  if (normalizedItems.length === 0) return null;

  return (
    <div
      ref={menuRef}
      className="context-menu"
      style={{ left: pos.left, top: pos.top }}
      onClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      {normalizedItems.map((item) =>
        item.separator ? (
          <div key={item.id} className="ctx-sep" />
        ) : item.header ? (
          <div key={item.id} className="ctx-header">
            {item.label}
          </div>
        ) : (
          <button
            key={item.id}
            type="button"
            className={`ctx-item ${item.danger ? "danger" : ""} ${item.checked ? "checked" : ""}`}
            disabled={item.disabled}
            onClick={() => {
              onClose();
              item.onClick?.();
            }}
          >
            {item.icon}
            <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis" }}>{item.label}</span>
            {item.checked && <Check size={12} style={{ flexShrink: 0, opacity: 0.85 }} />}
          </button>
        )
      )}
    </div>
  );
}
