import { memo, useId, useMemo, useState } from "react";
import { fmt } from "../lib/format";
import type {
  CheckpointRelationEdge,
  CheckpointRelationGraph,
  CheckpointRelationNode,
} from "../types";

interface RelationMapProps {
  graph: CheckpointRelationGraph;
}

interface PositionedNode extends CheckpointRelationNode {
  x: number;
  y: number;
  r: number;
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0] ?? ""}${parts[1][0] ?? ""}`.toUpperCase();
}

function shortLabel(name: string, max = 14): string {
  const trimmed = name.trim();
  if (trimmed.length <= max) return trimmed;
  return `${trimmed.slice(0, max - 1).trimEnd()}…`;
}

function RelationMap({ graph }: RelationMapProps) {
  const clipPrefix = useId().replace(/:/g, "");
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [pinnedId, setPinnedId] = useState<string | null>(null);
  const [failedAvatars, setFailedAvatars] = useState<Record<string, true>>({});

  const width = 520;
  const height = 370;
  const cx = width / 2;
  const cy = height / 2;
  const outerRadius = 128;

  const { nodes, edges, maxEdgeCount, pairSet } = useMemo(() => {
    const rawNodes = graph.nodes;
    const rawEdges = graph.edges;
    const maxDegree = Math.max(
      1,
      ...rawNodes.map((n) => n.replies_sent + n.replies_received)
    );

    const positioned: PositionedNode[] = [];
    if (graph.mode === "author") {
      const focusNode = rawNodes.find((n) => n.is_focus) ?? rawNodes[0];
      const partners = rawNodes.filter((n) => n.id !== focusNode?.id);
      if (focusNode) {
        positioned.push({ ...focusNode, x: cx, y: cy, r: 24 });
      }
      partners.forEach((node, index) => {
        const angle = -Math.PI / 2 + (index / Math.max(1, partners.length)) * Math.PI * 2;
        const degree = node.replies_sent + node.replies_received;
        const r = 15 + Math.round((degree / maxDegree) * 6);
        positioned.push({
          ...node,
          x: cx + Math.cos(angle) * outerRadius,
          y: cy + Math.sin(angle) * outerRadius,
          r,
        });
      });
    } else {
      // Alternate high-degree hubs around the circle for balanced edge distribution.
      const ordered: CheckpointRelationNode[] = new Array(rawNodes.length);
      let left = 0;
      let right = rawNodes.length - 1;
      rawNodes.forEach((node, idx) => {
        if (idx % 2 === 0) {
          ordered[left] = node;
          left += 1;
        } else {
          ordered[right] = node;
          right -= 1;
        }
      });
      ordered.forEach((node, index) => {
        const angle = -Math.PI / 2 + (index / Math.max(1, ordered.length)) * Math.PI * 2;
        const degree = node.replies_sent + node.replies_received;
        const r = 15 + Math.round((degree / maxDegree) * 8);
        positioned.push({
          ...node,
          x: cx + Math.cos(angle) * outerRadius,
          y: cy + Math.sin(angle) * outerRadius,
          r,
        });
      });
    }

    const pSet = new Set<string>();
    let maxCount = 1;
    for (const edge of rawEdges) {
      pSet.add(`${edge.source}->${edge.target}`);
      if (edge.count > maxCount) maxCount = edge.count;
    }
    return {
      nodes: positioned,
      edges: rawEdges,
      maxEdgeCount: maxCount,
      pairSet: pSet,
    };
  }, [graph]);

  const nodeMap = useMemo(
    () => new Map(nodes.map((node) => [node.id, node])),
    [nodes]
  );

  const edgePaths = useMemo(() => {
    const result: Array<{
      edge: CheckpointRelationEdge;
      d: string;
      strokeW: number;
    }> = [];
    for (const edge of edges) {
      const src = nodeMap.get(edge.source);
      const dst = nodeMap.get(edge.target);
      if (!src || !dst) continue;

      const dx = dst.x - src.x;
      const dy = dst.y - src.y;
      const dist = Math.hypot(dx, dy) || 1;
      const ux = dx / dist;
      const uy = dy / dist;
      const nx = -uy;
      const ny = ux;

      const startX = src.x + ux * (src.r + 3);
      const startY = src.y + uy * (src.r + 3);
      const endX = dst.x - ux * (dst.r + 6);
      const endY = dst.y - uy * (dst.r + 6);

      const hasReverse = pairSet.has(`${edge.target}->${edge.source}`);
      const midX = (startX + endX) / 2;
      const midY = (startY + endY) / 2;

      let offset = 0;
      if (hasReverse) {
        offset = 22;
      } else if (graph.mode === "author" && !src.is_focus && !dst.is_focus) {
        // Bow peer-to-peer chords outward so they stay clear of the center node.
        const toCenterDot = (cx - midX) * nx + (cy - midY) * ny;
        offset = toCenterDot >= 0 ? -34 : 34;
      } else {
        offset = 12;
      }

      const ctrlX = midX + nx * offset;
      const ctrlY = midY + ny * offset;
      const d = `M ${startX.toFixed(1)} ${startY.toFixed(1)} Q ${ctrlX.toFixed(
        1
      )} ${ctrlY.toFixed(1)} ${endX.toFixed(1)} ${endY.toFixed(1)}`;
      const strokeW = 1.2 + (edge.count / maxEdgeCount) * 3.4;
      result.push({ edge, d, strokeW });
    }
    return result;
  }, [edges, nodeMap, pairSet, maxEdgeCount, graph.mode, cx, cy]);

  const defaultId = useMemo(() => {
    const focus = nodes.find((n) => n.is_focus);
    return focus?.id ?? nodes[0]?.id ?? null;
  }, [nodes]);

  const activeId = hoveredId ?? pinnedId ?? defaultId;
  const activeNode = activeId ? nodeMap.get(activeId) ?? null : null;

  const activePartners = useMemo(() => {
    if (!activeId) return [];
    const map = new Map<
      string,
      { id: string; sent: number; received: number; total: number }
    >();
    for (const edge of edges) {
      if (edge.source === activeId) {
        const cur = map.get(edge.target) ?? {
          id: edge.target,
          sent: 0,
          received: 0,
          total: 0,
        };
        cur.sent += edge.count;
        cur.total += edge.count;
        map.set(edge.target, cur);
      } else if (edge.target === activeId) {
        const cur = map.get(edge.source) ?? {
          id: edge.source,
          sent: 0,
          received: 0,
          total: 0,
        };
        cur.received += edge.count;
        cur.total += edge.count;
        map.set(edge.source, cur);
      }
    }
    return [...map.values()]
      .sort((a, b) => b.total - a.total)
      .slice(0, 5)
      .map((entry) => ({
        ...entry,
        node: nodeMap.get(entry.id),
      }))
      .filter((entry) => Boolean(entry.node));
  }, [activeId, edges, nodeMap]);

  if (nodes.length < 2 || edges.length === 0) {
    return (
      <div className="cp-relation-empty">
        <span className="cp-stat-label">Reply relation map</span>
        <p className="cp-quiet-note">
          Not enough direct replies between authors in this range to build a
          relation map.
        </p>
      </div>
    );
  }

  return (
    <div className="cp-relation-card">
      <div className="cp-relation-head">
        <div>
          <span className="cp-stat-label">Reply relation map</span>
          <p className="cp-relation-sub">
            {nodes.length} authors · {fmt(graph.total_replies)} direct replies
            shown · click or hover a node
          </p>
        </div>
        {pinnedId ? (
          <button
            type="button"
            className="cp-relation-reset"
            onClick={() => setPinnedId(null)}
          >
            Reset focus
          </button>
        ) : null}
      </div>

      <div className="cp-relation-layout">
        <svg
          className="cp-relation-svg"
          viewBox={`0 0 ${width} ${height}`}
          role="img"
          aria-label="Reply relation map between authors"
        >
          <defs>
            <marker
              id={`${clipPrefix}-arrow`}
              viewBox="0 0 8 8"
              refX="6"
              refY="4"
              markerWidth="5"
              markerHeight="5"
              orient="auto"
            >
              <path d="M 0 1 L 7 4 L 0 7 z" fill="currentColor" />
            </marker>
            {nodes.map((node) => (
              <clipPath
                key={node.id}
                id={`${clipPrefix}-clip-${node.id}`}
              >
                <circle cx={node.x} cy={node.y} r={node.r - 1.5} />
              </clipPath>
            ))}
          </defs>

          <g className="cp-relation-edges">
            {edgePaths.map(({ edge, d, strokeW }) => {
              const isConnected =
                activeId === edge.source || activeId === edge.target;
              const isOutgoing = activeId === edge.source;
              return (
                <path
                  key={`${edge.source}->${edge.target}`}
                  d={d}
                  fill="none"
                  strokeWidth={strokeW}
                  markerEnd={`url(#${clipPrefix}-arrow)`}
                  className={`cp-relation-edge${
                    isConnected
                      ? isOutgoing
                        ? " cp-relation-edge--out"
                        : " cp-relation-edge--in"
                      : activeId
                        ? " cp-relation-edge--dim"
                        : ""
                  }`}
                />
              );
            })}
          </g>

          <g className="cp-relation-nodes">
            {nodes.map((node) => {
              const isSelected = activeId === node.id;
              const isNeighbor =
                Boolean(activeId) &&
                (pairSet.has(`${activeId}->${node.id}`) ||
                  pairSet.has(`${node.id}->${activeId}`));
              const dimmed = Boolean(activeId) && !isSelected && !isNeighbor;
              const showImg =
                Boolean(node.avatar_url) && !failedAvatars[node.id];

              return (
                <g
                  key={node.id}
                  className={`cp-relation-node${
                    isSelected ? " cp-relation-node--active" : ""
                  }${dimmed ? " cp-relation-node--dim" : ""}`}
                  tabIndex={0}
                  role="button"
                  aria-label={`${node.display_name}: ${fmt(
                    node.replies_sent
                  )} sent, ${fmt(node.replies_received)} received`}
                  onMouseEnter={() => setHoveredId(node.id)}
                  onMouseLeave={() => setHoveredId(null)}
                  onFocus={() => setHoveredId(node.id)}
                  onBlur={() => setHoveredId(null)}
                  onClick={() =>
                    setPinnedId((prev) => (prev === node.id ? null : node.id))
                  }
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      setPinnedId((prev) =>
                        prev === node.id ? null : node.id
                      );
                    }
                  }}
                >
                  {node.is_focus || isSelected ? (
                    <circle
                      cx={node.x}
                      cy={node.y}
                      r={node.r + 4}
                      className="cp-relation-halo"
                    />
                  ) : null}
                  <circle
                    cx={node.x}
                    cy={node.y}
                    r={node.r}
                    className="cp-relation-circle"
                  />
                  <text
                    x={node.x}
                    y={node.y + 4}
                    textAnchor="middle"
                    className="cp-relation-initials"
                  >
                    {initials(node.display_name)}
                  </text>
                  {showImg ? (
                    <image
                      href={node.avatar_url ?? undefined}
                      x={node.x - node.r + 1.5}
                      y={node.y - node.r + 1.5}
                      width={(node.r - 1.5) * 2}
                      height={(node.r - 1.5) * 2}
                      clipPath={`url(#${clipPrefix}-clip-${node.id})`}
                      preserveAspectRatio="xMidYMid slice"
                      onError={() =>
                        setFailedAvatars((prev) => ({
                          ...prev,
                          [node.id]: true,
                        }))
                      }
                    />
                  ) : null}
                  <text
                    x={node.x}
                    y={node.y + node.r + 13}
                    textAnchor="middle"
                    className="cp-relation-label"
                  >
                    {shortLabel(node.display_name)}
                  </text>
                </g>
              );
            })}
          </g>
        </svg>

        {activeNode ? (
          <aside className="cp-relation-detail">
            <div className="cp-relation-detail-head">
              <strong>{activeNode.display_name}</strong>
              <span>
                {fmt(activeNode.replies_sent)} sent ·{" "}
                {fmt(activeNode.replies_received)} received
              </span>
            </div>
            <ul className="cp-relation-partners">
              {activePartners.map((partner) => (
                <li key={partner.id}>
                  <button
                    type="button"
                    className="cp-relation-partner-btn"
                    onClick={() => setPinnedId(partner.id)}
                  >
                    <span className="cp-relation-partner-name">
                      {partner.node?.display_name}
                    </span>
                    <span className="cp-relation-partner-counts">
                      ↗ {fmt(partner.sent)} · ↙ {fmt(partner.received)}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </aside>
        ) : null}
      </div>
    </div>
  );
}

export default memo(RelationMap);
