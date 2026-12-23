import { useEffect, useMemo } from "react";
import { ReactFlow, Background, Controls, Handle, Position, useNodesState, useReactFlow, ReactFlowProvider, type Node, type Edge, type NodeProps } from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { HARNESS_LABEL, statusLabel } from "./ui";

export interface GraphStep { id: string; name: string; dependsOn: string[]; harness?: string; status?: string; detail?: string; held?: boolean }
type NodeData = { step: GraphStep; selected: boolean };

/** A node's position is the middle of its left edge, so nodes of different heights in a row share a centre line
 *  and the edges between them run straight. Every graph uses this, and saved layouts are in these terms. */
export const NODE_ORIGIN: [number, number] = [0, 0.5];

/** Layered layout: column = longest path from a root; rows centered per column. */
export function autoLayout(steps: GraphStep[]): Record<string, { x: number; y: number }> {
  const byId = new Map(steps.map((s) => [s.id, s]));
  const level = new Map<string, number>();
  const lv = (id: string, seen = new Set<string>()): number => {
    if (level.has(id)) return level.get(id)!;
    if (seen.has(id)) return 0;
    seen.add(id);
    const deps = (byId.get(id)?.dependsOn ?? []).filter((d) => byId.has(d));
    const v = deps.length ? Math.max(...deps.map((d) => lv(d, seen))) + 1 : 0;
    level.set(id, v);
    return v;
  };
  steps.forEach((s) => lv(s.id));
  const cols = new Map<number, string[]>();
  steps.forEach((s) => { const l = level.get(s.id)!; cols.set(l, [...(cols.get(l) ?? []), s.id]); });
  const maxRows = Math.max(1, ...[...cols.values()].map((c) => c.length));
  const out: Record<string, { x: number; y: number }> = {};
  for (const [l, ids] of cols) ids.forEach((id, i) => { out[id] = { x: l * 270, y: (i - (ids.length - 1) / 2) * 104 + ((maxRows - 1) / 2) * 104 }; });
  return out;
}

function StepNode({ data }: NodeProps<Node<NodeData>>) {
  const s = data.step;
  return (
    <div className={`node s-${s.status ?? "none"} ${data.selected ? "selected" : ""}`} data-step={s.id}>
      <Handle type="target" position={Position.Left} />
      <div className="n-top"><span className="sdot" /><span className="n-name" title={s.name}>{s.name}</span></div>
      <div className="n-meta">
        <span>{HARNESS_LABEL[s.harness ?? ""] ?? s.harness ?? ""}</span>
        {s.status && <><span>·</span><span>{statusLabel(s.status)}{s.held ? " (held)" : ""}</span></>}
        {s.detail && <><span>·</span><span>{s.detail}</span></>}
      </div>
      <Handle type="source" position={Position.Right} />
    </div>
  );
}
const nodeTypes = { step: StepNode };

function Inner({ steps, selected, onSelect, layout, onLayout, editable }: GraphProps) {
  const auto = useMemo(() => autoLayout(steps), [steps]);
  const build = (): Node<NodeData>[] => steps.map((s) => ({
    id: s.id, type: "step", position: layout?.[s.id] ?? auto[s.id] ?? { x: 0, y: 0 },
    data: { step: s, selected: s.id === selected }, draggable: !!editable,
  }));
  const [nodes, setNodes, onNodesChange] = useNodesState<Node<NodeData>>(build());
  const key = steps.map((s) => `${s.id}:${s.status}:${s.held}:${s.detail}:${s.name}:${s.harness}:${s.dependsOn.join(",")}`).join("|");
  useEffect(() => { setNodes(build()); }, [key, selected, JSON.stringify(layout ?? {})]); // eslint-disable-line react-hooks/exhaustive-deps
  const edges: Edge[] = useMemo(() => steps.flatMap((s) => s.dependsOn.filter((d) => steps.some((x) => x.id === d)).map((d) => ({
    id: `${d}->${s.id}`, source: d, target: s.id, animated: s.status === "running", type: "smoothstep",
  }))), [steps]);
  const rf = useReactFlow();
  useEffect(() => { const t = setTimeout(() => rf.fitView({ padding: 0.2, maxZoom: 1.25, duration: 200 }), 30); return () => clearTimeout(t); }, [steps.length]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <ReactFlow
      nodes={nodes} edges={edges} nodeTypes={nodeTypes} onNodesChange={onNodesChange}
      onNodeClick={(_, n) => onSelect?.(n.id)} onPaneClick={() => onSelect?.(null)}
      onNodeDragStop={() => onLayout?.(Object.fromEntries(rf.getNodes().map((n) => [n.id, { x: Math.round(n.position.x), y: Math.round(n.position.y) }])))}
      nodeOrigin={NODE_ORIGIN} fitView fitViewOptions={{ padding: 0.2, maxZoom: 1.25 }} minZoom={0.3} maxZoom={1.6} proOptions={{ hideAttribution: true }}
      nodesConnectable={false} elementsSelectable={false}
    >
      <Background gap={20} size={1} color="var(--graph-dot)" />
      <Controls showInteractive={false} position="bottom-left" />
    </ReactFlow>
  );
}

interface GraphProps {
  steps: GraphStep[]; selected?: string | null; onSelect?: (id: string | null) => void;
  layout?: Record<string, { x: number; y: number }>; onLayout?: (l: Record<string, { x: number; y: number }>) => void; editable?: boolean;
}
export function Graph(p: GraphProps) {
  return <ReactFlowProvider><Inner {...p} /></ReactFlowProvider>;
}
