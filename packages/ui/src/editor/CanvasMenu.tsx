import { useLayoutEffect, useRef, type ReactNode } from "react";
import type { Pos } from "./model";

export function CanvasMenu({ point, children, onClose }: { point: Pos; children: ReactNode; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const menu = ref.current!;
    const margin = 8;
    menu.style.left = `${Math.max(margin, Math.min(point.x, innerWidth - menu.offsetWidth - margin))}px`;
    menu.style.top = `${Math.max(margin, Math.min(point.y, innerHeight - menu.offsetHeight - margin))}px`;
    menu.querySelector("button")?.focus({ preventScroll: true });
  }, [point]);

  return (
    <div ref={ref} className="popover menu canvas-menu" role="menu" aria-label="Workflow actions"
      onClick={onClose}
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) onClose(); }}
      onContextMenu={event => event.preventDefault()}
      onKeyDown={event => {
        if (event.metaKey || event.ctrlKey || event.altKey || event.nativeEvent.isComposing) return;
        // A shortcut here must act on the right-clicked item, even if another step is selected.
        const key = event.key.toLowerCase() === "n" ? "N" : event.key;
        if (key === "Delete" || key === "Backspace" || key === "N") {
          event.preventDefault();
          if (!event.repeat) event.currentTarget.querySelector<HTMLButtonElement>(`[aria-keyshortcuts~="${key}"]`)?.click();
          return;
        }
        if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
        event.preventDefault();
        const items = Array.from(event.currentTarget.querySelectorAll("button"));
        const index = items.indexOf(event.target as HTMLButtonElement);
        items[(index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length].focus();
      }}>
      {children}
    </div>
  );
}
