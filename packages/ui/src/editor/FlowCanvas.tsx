import { useEffect, useMemo, useRef } from "react";
import {
  ReactFlow, Background, Controls, Handle, Position, useNodesState, useReactFlow, ReactFlowProvider,
  type Node, type Edge, type NodeProps, type Connection,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { autoLayout, NODE_ORIGIN } from "../components/Graph";
import { HARNESS_LABEL } from "../components/ui";
import { Icon } from "../icons";
import { wouldCycle, type Def, type Pos } from "./model";

export type Selection = { kind: "step"; id: string } | { kind: "workflow" } | null;
export type CanvasContext = {
  point: Pos;
  target: { kind: "canvas"; position: Pos } | { kind: "step" | "edge"; id: string };
};

export const STEP_WIDTH = 230;

type StepData = { id: string; name: string; harness: string; preview: string; ask: boolean; problem: boolean; selected: boolean };

function StepNode({ data }: NodeProps<Node<StepData>>) {
  return (
    <div className={`node ${data.selected ? "selected" : ""} ${data.problem ? "has-problem" : ""}`} style={{ width: STEP_WIDTH }} data-step={data.id}>
      <Handle type="target" position={Position.Left} />
      <div className="n-top">
        <span className="n-name" title={data.name}>{data.name}</span>
        {data.problem && <span className="n-flag" title="This step needs attention"><Icon name="alert" size={13} /></span>}
      </div>
      <div className={`n-desc ${data.preview ? "" : "no-prompt"}`}>{data.preview || "No prompt yet"}</div>
      <div className="n-meta"><span>{data.harness}</span>{data.ask && <><span>·</span><span>Asks first</span></>}</div>
      <Handle type="source" position={Position.Right} />
    </div>
  );
}

const nodeTypes = { step: StepNode };

export interface CanvasProps {
  def: Def;
  selection: Selection;
  selectedEdge: string | null;
  problemSteps: Set<string>;
  defaultHarness: string;
  onSelect: (s: Selection) => void;
  onSelectEdge: (id: string | null) => void;
  onConnect: (source: string, target: string) => void;
  onLayout: (layout: Record<string, Pos>) => void;
  onAddFirst: () => void;
  onContextMenu: (context: CanvasContext) => void;
  fitSignal: number;
}

export function positions(def: Def): Record<string, Pos> {
  const ids = Object.keys(def.steps);
  const auto = autoLayout(ids.map((id) => ({ id, name: id, dependsOn: def.steps[id].dependsOn ?? [] })));
  const saved = def["x-oridag-layout"] ?? {};
  return Object.fromEntries(ids.map(id => [id, saved[id] ?? auto[id]]));
}

// React Flow snaps the top-left corner. Our connectors and saved rows use the vertical center.
const GRID = 10;
function snapStep(id: string, { x, y }: Pos, layout: Record<string, Pos>): Pos {
  const snapped = { x: Math.round(x / GRID) * GRID, y: Math.round(y / GRID) * GRID };
  // Prefer the nearest existing row within one grid interval, including off-grid auto-layout rows.
  let nearest = GRID;
  for (const [other, row] of Object.entries(layout)) {
    const distance = Math.abs(row.y - y);
    if (other !== id && distance < nearest) {
      nearest = distance;
      snapped.y = row.y;
    }
  }
  return snapped;
}

function Inner(p: CanvasProps) {
  const { def, selection } = p;
  const pos = useMemo(() => positions(def), [def]);
  const ids = Object.keys(def.steps);
  const build = (): Node[] => {
    const nodes: Node[] = [];
    for (const id of ids) {
      const s = def.steps[id];
      nodes.push({
        id, type: "step", position: pos[id], draggable: true, selectable: false,
        data: {
          id, name: s.name?.trim() || id,
          harness: HARNESS_LABEL[s.harness ?? def.defaults?.harness ?? p.defaultHarness] ?? s.harness ?? "",
          preview: (s.prompt ?? "").trim().split("\n")[0].slice(0, 90),
          ask: (s.trust ?? def.defaults?.trust) === "ask",
          problem: p.problemSteps.has(id), selected: selection?.kind === "step" && selection.id === id,
        } satisfies StepData,
      });
    }
    return nodes;
  };
  const [nodes, setNodes, onNodesChange] = useNodesState<Node>(build());
  useEffect(() => { setNodes(build()); }, [def, selection, p.problemSteps, p.defaultHarness]); // eslint-disable-line react-hooks/exhaustive-deps

  const edges: Edge[] = useMemo(() => {
    const out: Edge[] = [];
    for (const id of ids) {
      const deps = (def.steps[id].dependsOn ?? []).filter((d) => def.steps[d]);
      for (const d of deps) {
        const eid = `${d}->${id}`;
        out.push({ id: eid, source: d, target: id, type: "smoothstep", selected: p.selectedEdge === eid, className: p.selectedEdge === eid ? "sel" : "", interactionWidth: 18 });
      }
    }
    return out;
  }, [def, p.selectedEdge]); // eslint-disable-line react-hooks/exhaustive-deps

  const rf = useReactFlow();
  const openMenu = (event: React.MouseEvent | MouseEvent, target?: CanvasContext["target"]) => {
    event.preventDefault();
    event.stopPropagation();
    const point = { x: event.clientX, y: event.clientY };
    if (!target) {
      // Saved positions refer to the left midpoint. Center the new card on the click.
      const { x, y } = rf.screenToFlowPosition(point);
      target = { kind: "canvas", position: { x: Math.round(x - STEP_WIDTH / 2), y: Math.round(y) } };
    }
    p.onContextMenu({ point, target });
  };
  const fitOnMount = useRef(ids.length > 0);
  const first = useRef(true);
  useEffect(() => {
    // An empty fit stays queued until the first card and would move it away from the click.
    if (!ids.length) return;
    const duration = first.current ? 0 : 200;
    first.current = false;
    const t = setTimeout(() => rf.fitView({ padding: 0.25, maxZoom: 1.15, duration }), 30);
    return () => clearTimeout(t);
  }, [p.fitSignal]); // eslint-disable-line react-hooks/exhaustive-deps

  // When the side pane opens over a step, pan just enough to keep the selected node in view.
  const wrap = useRef<HTMLDivElement>(null);
  const selId = selection?.kind === "step" ? selection.id : null;
  useEffect(() => {
    if (!selId) return;
    const t = setTimeout(() => {
      const box = wrap.current?.getBoundingClientRect();
      const el = wrap.current?.querySelector(`.react-flow__node[data-id="${CSS.escape(selId)}"]`)?.getBoundingClientRect();
      if (!box || !el) return;
      const pad = 24;
      const dx = el.right > box.right - pad ? box.right - pad - el.right : el.left < box.left + pad ? box.left + pad - el.left : 0;
      const dy = el.bottom > box.bottom - pad ? box.bottom - pad - el.bottom : el.top < box.top + 70 ? box.top + 70 - el.top : 0;
      if (dx || dy) { const v = rf.getViewport(); void rf.setViewport({ x: v.x + dx, y: v.y + dy, zoom: v.zoom }, { duration: 200 }); }
    }, 320); // after any fit-to-view animation has settled
    return () => clearTimeout(t);
  }, [selId]); // eslint-disable-line react-hooks/exhaustive-deps

  const valid = (c: Connection | Edge) => !!c.source && !!c.target && c.source !== c.target
    && !!def.steps[c.source] && !!def.steps[c.target] && !wouldCycle(def.steps, c.source, c.target);

  return (
    <div ref={wrap} style={{ position: "absolute", inset: 0 }}>
    <ReactFlow
      nodes={nodes} edges={edges} nodeTypes={nodeTypes}
      onNodesChange={(changes) => onNodesChange(changes.map(change => {
        if (change.type !== "position" || !change.position) return change;
        const position = snapStep(change.id, change.position, pos);
        if (change.dragging === false) p.onLayout({ ...pos, [change.id]: position });
        return { ...change, position };
      }))}
      onNodeClick={(_, n) => p.onSelect({ kind: "step", id: n.id })}
      onEdgeClick={(_, e) => p.onSelectEdge(e.id)}
      onPaneClick={() => { p.onSelect(null); p.onSelectEdge(null); }}
      onPaneContextMenu={event => openMenu(event)}
      onNodeContextMenu={(event, node) => openMenu(event, { kind: "step", id: node.id })}
      onEdgeContextMenu={(event, edge) => openMenu(event, { kind: "edge", id: edge.id })}
      onConnect={(c) => { if (valid(c)) p.onConnect(c.source!, c.target!); }}
      isValidConnection={valid}
      nodeOrigin={NODE_ORIGIN} fitView={fitOnMount.current} fitViewOptions={{ padding: 0.25, maxZoom: 1.15 }} minZoom={0.3} maxZoom={1.6} proOptions={{ hideAttribution: true }}
      nodesConnectable elementsSelectable={false} deleteKeyCode={null}
      connectionLineStyle={{ stroke: "var(--accent)", strokeWidth: 1.5 }}
    >
      <Background gap={20} size={1} color="var(--line)" />
      <Controls showInteractive={false} position="bottom-left" />
    </ReactFlow>
    {!ids.length && (
      <button className="node add-node" data-testid="add-first-step" onClick={p.onAddFirst} onContextMenu={event => openMenu(event)}>
        <Icon name="plus" size={14} /> Add a step
      </button>
    )}
    </div>
  );
}

export function FlowCanvas(p: CanvasProps) {
  return <ReactFlowProvider><Inner {...p} /></ReactFlowProvider>;
}
