import { useEffect, useMemo, useRef } from "react";
import {
  ReactFlow, Background, Controls, Handle, Position, useNodesState, useReactFlow, ReactFlowProvider,
  type Node, type Edge, type NodeProps, type Connection,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { autoLayout, NODE_ORIGIN } from "../components/Graph";
import { HARNESS_LABEL } from "../components/ui";
import { Icon } from "../icons";
import { describeCron, manualTrigger, schedules, wouldCycle, type Def, type Pos } from "./model";

export const START = "__start";
export type Selection = { kind: "step"; id: string } | { kind: "trigger" } | { kind: "workflow" } | null;

type StepData = { kind: "step"; id: string; name: string; harness: string; preview: string; ask: boolean; problem: boolean; selected: boolean };
type StartData = { kind: "start"; title: string; sub: string; selected: boolean; problem: boolean };
type AddData = { kind: "add" };

function StepNode({ data }: NodeProps<Node<StepData>>) {
  return (
    <div className={`node ${data.selected ? "selected" : ""} ${data.problem ? "has-problem" : ""}`} data-step={data.id}>
      <Handle type="target" position={Position.Left} />
      <div className="n-top">
        <span className="n-name" title={data.name}>{data.name}</span>
        {data.problem && <span className="n-flag" title="This step needs attention"><Icon name="alert" size={13} /></span>}
      </div>
      <div className={`n-desc ${data.preview ? "" : "empty"}`}>{data.preview || "No prompt yet"}</div>
      <div className="n-meta"><span>{data.harness}</span>{data.ask && <><span>·</span><span>Asks first</span></>}</div>
      <Handle type="source" position={Position.Right} />
    </div>
  );
}

function StartNode({ data }: NodeProps<Node<StartData>>) {
  return (
    <div className={`node start ${data.selected ? "selected" : ""} ${data.problem ? "has-problem" : ""}`} data-testid="start-node">
      <div className="n-top"><span className="start-icon"><Icon name="play" size={11} /></span><span className="n-name">{data.title}</span></div>
      <div className="n-meta">{data.sub}</div>
      <Handle type="source" position={Position.Right} isConnectable={false} />
    </div>
  );
}

function AddNode() {
  return (
    <div className="node add-node" data-testid="add-first-step">
      <Handle type="target" position={Position.Left} isConnectable={false} />
      <Icon name="plus" size={14} /> Add a step
    </div>
  );
}

const nodeTypes = { step: StepNode, start: StartNode, add: AddNode };

export interface CanvasProps {
  def: Def;
  selection: Selection;
  selectedEdge: string | null;
  problemSteps: Set<string>;
  triggerProblem: boolean;
  defaultHarness: string;
  onSelect: (s: Selection) => void;
  onSelectEdge: (id: string | null) => void;
  onConnect: (source: string, target: string) => void;
  onLayout: (layout: Record<string, Pos>) => void;
  onAddFirst: () => void;
  fitSignal: number;
}

function startSubtitle(def: Def): string {
  const n = Object.keys(manualTrigger(def)?.inputs ?? {}).length;
  const sc = schedules(def);
  const parts = [n ? `Manual · ${n} input${n > 1 ? "s" : ""}` : "Manual"];
  if (sc.length === 1) parts.push(describeCron(sc[0].cron));
  else if (sc.length > 1) parts.push(`${sc.length} schedules`);
  return parts.join(" · ");
}

/** Where every node sits: saved layout first, auto layout for steps that have none, the start node left of the roots. */
export function positions(def: Def): Record<string, Pos> {
  const ids = Object.keys(def.steps);
  const auto = autoLayout(ids.map((id) => ({ id, name: id, dependsOn: def.steps[id].dependsOn ?? [] })));
  const saved = def["x-oridag-layout"] ?? {};
  const out: Record<string, Pos> = {};
  for (const id of ids) out[id] = saved[id] ?? { x: auto[id].x + 250, y: auto[id].y };
  const roots = ids.filter((id) => !(def.steps[id].dependsOn ?? []).some((d) => def.steps[d]));
  const xs = ids.map((id) => out[id].x);
  const ys = (roots.length ? roots : ids).map((id) => out[id].y);
  out[START] = ids.length ? { x: Math.min(...xs) - 250, y: Math.round(ys.reduce((a, b) => a + b, 0) / ys.length) } : { x: 0, y: 0 };
  return out;
}

function Inner(p: CanvasProps) {
  const { def, selection } = p;
  const pos = useMemo(() => positions(def), [def]);
  const ids = Object.keys(def.steps);
  const build = (): Node[] => {
    const nodes: Node[] = [{
      id: START, type: "start", position: pos[START], draggable: false, selectable: false,
      data: { kind: "start", title: "Start", sub: startSubtitle(def), selected: selection?.kind === "trigger", problem: p.triggerProblem } satisfies StartData,
    }];
    for (const id of ids) {
      const s = def.steps[id];
      nodes.push({
        id, type: "step", position: pos[id], draggable: true, selectable: false,
        data: {
          kind: "step", id, name: s.name?.trim() || id,
          harness: HARNESS_LABEL[s.harness ?? def.defaults?.harness ?? p.defaultHarness] ?? s.harness ?? "",
          preview: (s.prompt ?? "").trim().split("\n")[0].slice(0, 90),
          ask: (s.trust ?? def.defaults?.trust) === "ask",
          problem: p.problemSteps.has(id), selected: selection?.kind === "step" && selection.id === id,
        } satisfies StepData,
      });
    }
    if (!ids.length) nodes.push({ id: "__add", type: "add", position: { x: 250, y: 0 }, draggable: false, selectable: false, data: { kind: "add" } satisfies AddData });
    return nodes;
  };
  const [nodes, setNodes, onNodesChange] = useNodesState<Node>(build());
  useEffect(() => { setNodes(build()); }, [def, selection, p.problemSteps, p.triggerProblem, p.defaultHarness]); // eslint-disable-line react-hooks/exhaustive-deps

  const edges: Edge[] = useMemo(() => {
    const out: Edge[] = [];
    for (const id of ids) {
      const deps = (def.steps[id].dependsOn ?? []).filter((d) => def.steps[d]);
      if (!deps.length) out.push({ id: `${START}->${id}`, source: START, target: id, type: "smoothstep", className: "start-edge", selectable: false, focusable: false });
      for (const d of deps) {
        const eid = `${d}->${id}`;
        out.push({ id: eid, source: d, target: id, type: "smoothstep", selected: p.selectedEdge === eid, className: p.selectedEdge === eid ? "sel" : "", interactionWidth: 18 });
      }
    }
    if (!ids.length) out.push({ id: "start-add", source: START, target: "__add", type: "smoothstep", className: "start-edge", selectable: false });
    return out;
  }, [def, p.selectedEdge]); // eslint-disable-line react-hooks/exhaustive-deps

  const rf = useReactFlow();
  const first = useRef(true);
  useEffect(() => {
    const t = setTimeout(() => rf.fitView({ padding: 0.25, maxZoom: 1.15, duration: first.current ? 0 : 200 }), 30);
    first.current = false;
    return () => clearTimeout(t);
  }, [p.fitSignal]); // eslint-disable-line react-hooks/exhaustive-deps

  // When the side pane opens over a step, pan just enough to keep the selected node in view.
  const wrap = useRef<HTMLDivElement>(null);
  const selId = selection?.kind === "step" ? selection.id : selection?.kind === "trigger" ? START : null;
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

  const valid = (c: Connection | Edge) => !!c.source && !!c.target && c.source !== START && c.target !== START && c.source !== c.target
    && !!def.steps[c.source] && !!def.steps[c.target] && !wouldCycle(def.steps, c.source, c.target);

  return (
    <div ref={wrap} style={{ position: "absolute", inset: 0 }}>
    <ReactFlow
      nodes={nodes} edges={edges} nodeTypes={nodeTypes} onNodesChange={onNodesChange}
      onNodeClick={(_, n) => {
        if (n.id === START) p.onSelect({ kind: "trigger" });
        else if (n.id === "__add") p.onAddFirst();
        else p.onSelect({ kind: "step", id: n.id });
      }}
      onEdgeClick={(_, e) => { if (!e.id.startsWith(START) && e.id !== "start-add") p.onSelectEdge(e.id); }}
      onPaneClick={() => { p.onSelect(null); p.onSelectEdge(null); }}
      onConnect={(c) => { if (valid(c)) p.onConnect(c.source!, c.target!); }}
      isValidConnection={valid}
      onNodeDragStop={() => p.onLayout(Object.fromEntries(rf.getNodes().filter((n) => n.type === "step").map((n) => [n.id, { x: Math.round(n.position.x), y: Math.round(n.position.y) }])))}
      nodeOrigin={NODE_ORIGIN} fitView fitViewOptions={{ padding: 0.25, maxZoom: 1.15 }} minZoom={0.3} maxZoom={1.6} proOptions={{ hideAttribution: true }}
      nodesConnectable elementsSelectable={false} deleteKeyCode={null} snapToGrid snapGrid={[10, 10]}
      connectionLineStyle={{ stroke: "var(--accent)", strokeWidth: 1.5 }}
    >
      <Background gap={20} size={1} color="var(--line)" />
      <Controls showInteractive={false} position="bottom-left" />
    </ReactFlow>
    </div>
  );
}

export function FlowCanvas(p: CanvasProps) {
  return <ReactFlowProvider><Inner {...p} /></ReactFlowProvider>;
}
