import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Icon } from "../icons";

export function InspectorToggle({ open, onClick }: { open: boolean; onClick: () => void }) {
  return (
    <button className="btn ghost icon" title={open ? "Hide inspector" : "Show inspector"} aria-expanded={open} onClick={onClick}>
      <Icon name="inspector" size={18} />
    </button>
  );
}

type Props = {
  view: "editor" | "run";
  collapsed: boolean;
  onCollapse: (collapsed: boolean) => void;
  children: ReactNode;
};

const MIN_WIDTH = 320;

function savedWidth(key: string) {
  try {
    const width = Number(localStorage.getItem(key));
    if (Number.isFinite(width) && width >= MIN_WIDTH) return width;
  } catch { /* Storage can be disabled in the browser. */ }
}

export function Inspector({ view, collapsed, onCollapse, children }: Props) {
  const key = `oridag.${view}.inspectorWidth`;
  const [width, setWidth] = useState(() => savedWidth(key));
  const [height, setHeight] = useState<number>();
  const divider = useRef<HTMLDivElement>(null);
  const [layout, setLayout] = useState({ stacked: false, space: window.innerWidth });

  // Narrow run views stack the inspector below the canvas.
  useLayoutEffect(() => {
    const container = divider.current!.parentElement!;
    const measure = () => {
      const stacked = getComputedStyle(container).flexDirection === "column";
      setLayout({ stacked, space: stacked ? container.clientHeight : container.clientWidth });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    return () => observer.disconnect();
  }, []);

  const { stacked, space } = layout;
  // Keep space for the tabs and a few lines of text below a stacked canvas.
  const min = stacked ? 180 : MIN_WIDTH;
  const max = Math.floor(space * 0.65);
  const clamp = (size: number) => Math.min(max, Math.max(min, Math.round(size)));
  const preferred = stacked ? (height ?? space * 0.55) : (width ?? (view === "editor" ? 420 : 440));
  const size = collapsed ? 0 : clamp(preferred);

  // Only commit on release so snapping shut retains the last expanded size.
  const [preview, setPreview] = useState<number>();
  const dragOrigin = useRef(0);
  const visibleSize = preview ?? size;
  function commit(next: number) {
    onCollapse(next === 0);
    if (!next) return;
    if (stacked) setHeight(next);
    else {
      setWidth(next);
      try { localStorage.setItem(key, String(next)); } catch { /* Keep the in-memory width. */ }
    }
  }

  return (
    <>
      <div ref={divider} className="splitter" role="separator" tabIndex={0}
        aria-label={view === "editor" ? "Editor inspector" : "Run inspector"} aria-controls="inspector"
        aria-orientation={stacked ? "horizontal" : "vertical"} aria-valuemin={0} aria-valuemax={max} aria-valuenow={visibleSize}
        onDoubleClick={() => onCollapse(!collapsed)}
        onPointerDown={e => {
          if (e.button !== 0 || !e.isPrimary) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          dragOrigin.current = size + (stacked ? e.clientY : e.clientX);
        }}
        onPointerMove={e => {
          if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
          const next = dragOrigin.current - (stacked ? e.clientY : e.clientX);
          // Leave room to reach the minimum without accidentally closing the panel.
          setPreview(next < min - 40 ? 0 : clamp(next));
        }}
        onPointerUp={e => { if (e.isPrimary && preview !== undefined) commit(preview); }}
        onLostPointerCapture={() => setPreview(undefined)}
        onKeyDown={e => {
          const grow = stacked ? "ArrowUp" : "ArrowLeft";
          const shrink = stacked ? "ArrowDown" : "ArrowRight";
          if (e.key !== "Enter" && e.key !== grow && e.key !== shrink) return;
          e.preventDefault();
          if (e.key === "Enter") onCollapse(!collapsed);
          else if (collapsed) onCollapse(e.key === shrink);
          else commit(clamp(size + (e.key === grow ? 16 : -16)));
        }}
      />
      <aside id="inspector" className="inspector" data-testid={view === "editor" ? "side-pane" : undefined}
        hidden={!visibleSize} style={{ flexBasis: visibleSize }}>
        {children}
      </aside>
    </>
  );
}
