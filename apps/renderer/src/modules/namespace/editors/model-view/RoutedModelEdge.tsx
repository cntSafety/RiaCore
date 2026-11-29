/*
 * Copyright (c) Samir Sarkic and Simon Roth
 *
 * This file is part of RiaCore.
 *
 * RiaCore is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 *
 */
/**
 * RoutedModelEdge — a custom React Flow edge that draws an SVG polyline through
 * the ELK-computed bend points of its `EdgeSection`. When no section is present
 * it falls back to a straight path between the source and target handles so the
 * edge always stays visible.
 *
 * The visual encoding (stroke colour, stroke width, dashed styling, arrow
 * marker) is carried on `edge.data` / `markerEnd` and applied here, replacing
 * the encoding that previously lived on the default edge in `ModelViewCanvas`.
 *
 * ## Emphasis
 *
 * A route in a dense frame is one of a dozen near-parallel lines a couple of
 * dozen pixels apart, and no amount of spacing makes such a line traceable by
 * eye — measured on a six-input frame, twelve delegations share twelve lanes and
 * none of them overlaps, yet following one to the port it lands on is still
 * guesswork. So the diagram answers it on demand instead: clicking a route
 * emphasises it and mutes every other, and the two ends are marked so the ports
 * it joins can be read off directly.
 */
import { memo } from 'react';
import { BaseEdge, getStraightPath, type Edge, type EdgeProps } from '@xyflow/react';
import type { EdgeSection } from '../safety-analysis/utils/elkLayout';

/**
 * How a route is drawn relative to the one the user has picked out.
 *
 * `undefined` is the resting state — nothing is selected, so nothing is
 * de-emphasised either. Muting every route whenever none is chosen would make the
 * whole canvas read as inactive.
 */
export type EdgeEmphasis = 'selected' | 'muted';

export interface RoutedModelEdgeData extends Record<string, unknown> {
  /** ELK-computed route. When absent, the edge falls back to a straight path. */
  section?: EdgeSection;
  stroke: string;
  strokeWidth: number;
  strokeDasharray?: string;
  emphasis?: EdgeEmphasis;
  /**
   * Number of parallel connections this edge stands for, when it is a folded
   * bundle (#136). Drawn as a count badge half-way along the route.
   */
  foldCount?: number;
  /** Badge colours, from the theme; only read when `foldCount` is set. */
  badgeFill?: string;
  badgeText?: string;
}

export type RoutedModelEdgeType = Edge<RoutedModelEdgeData, 'routed'>;

/** Build an SVG path visiting start -> each bend (in order) -> end. */
export function polylinePath(section: EdgeSection): string {
  const points = [section.startPoint, ...section.bendPoints, section.endPoint];
  return points.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x},${p.y}`).join(' ');
}

/**
 * The point half-way along a polyline, by length.
 *
 * Half-way rather than at the middle bend, because a route with one long run and
 * several short jogs would otherwise put its badge next to one of its ends.
 */
export function polylineMidpoint(points: Array<{ x: number; y: number }>): { x: number; y: number } {
  let total = 0;
  for (let index = 1; index < points.length; index += 1) {
    total += Math.hypot(points[index].x - points[index - 1].x, points[index].y - points[index - 1].y);
  }
  let remaining = total / 2;
  for (let index = 1; index < points.length; index += 1) {
    const from = points[index - 1];
    const to = points[index];
    const length = Math.hypot(to.x - from.x, to.y - from.y);
    if (length > 0 && remaining <= length) {
      const t = remaining / length;
      return { x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t };
    }
    remaining -= length;
  }
  return points[points.length - 1] ?? { x: 0, y: 0 };
}

/** Height of a folded bundle's count badge; its width grows with the digits. */
const BADGE_HEIGHT = 16;

/**
 * Opacity of a route that is not the selected one.
 *
 * Low enough that the selected route reads as the only strong line on the canvas,
 * high enough that the rest is still legible as context — the point of picking one
 * route out is to see it *among* the others, not instead of them.
 */
const MUTED_OPACITY = 0.16;

/** Resting opacity, unchanged from before emphasis existed. */
const NORMAL_OPACITY = 0.8;

/** Extra stroke the selected route gains, and the width of the halo behind it. */
const SELECTED_EXTRA_WIDTH = 1.25;
const HALO_EXTRA_WIDTH = 9;

/**
 * Radius of the dot marking each end of the selected route.
 *
 * The route already terminates at the port's own border coordinate, so the dot
 * lands on the pin. It exists because the *arrowhead* only marks the target end,
 * and "where does this line start" is half the question being asked.
 */
const ENDPOINT_DOT = 3.5;

/**
 * Width of the invisible stroke that receives clicks.
 *
 * A 2.5px line is not a realistic click target, and the lanes are 24px apart, so
 * this is set just inside that: wide enough to hit without reaching into the
 * neighbouring route's territory.
 */
const INTERACTION_WIDTH = 20;

function RoutedModelEdgeImpl({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  data,
  markerEnd,
}: EdgeProps<RoutedModelEdgeType>) {
  const path = data?.section
    ? polylinePath(data.section)
    : getStraightPath({ sourceX, sourceY, targetX, targetY })[0];

  const emphasis = data?.emphasis;
  const selected = emphasis === 'selected';
  const width = (data?.strokeWidth ?? 2) + (selected ? SELECTED_EXTRA_WIDTH : 0);

  // Endpoints come from the section where there is one, so the dots sit exactly
  // where the route was anchored rather than at React Flow's handle coordinates,
  // which are the DOM's view of the same port and can differ by a pixel.
  const start = data?.section?.startPoint ?? { x: sourceX, y: sourceY };
  const end = data?.section?.endPoint ?? { x: targetX, y: targetY };

  const foldCount = data?.foldCount;
  const badgeLabel = foldCount !== undefined ? `${foldCount}` : '';
  const badgeWidth = Math.max(BADGE_HEIGHT, 8 + badgeLabel.length * 7);
  const badgeAt = foldCount !== undefined
    ? polylineMidpoint(data?.section
      ? [data.section.startPoint, ...data.section.bendPoints, data.section.endPoint]
      : [{ x: sourceX, y: sourceY }, { x: targetX, y: targetY }])
    : undefined;

  return (
    <g data-edge-emphasis={emphasis ?? 'none'}>
      {/* A halo under the selected route, so it separates from the neighbours it
          runs parallel to even where they cross it. Drawn before the route and
          carrying no marker, so the arrowhead stays a single crisp shape. */}
      {selected && (
        <path
          d={path}
          fill="none"
          stroke={data?.stroke}
          strokeWidth={width + HALO_EXTRA_WIDTH}
          strokeOpacity={0.22}
          strokeLinecap="round"
          style={{ pointerEvents: 'none' }}
        />
      )}
      <BaseEdge
        id={id}
        path={path}
        markerEnd={markerEnd}
        interactionWidth={INTERACTION_WIDTH}
        style={{
          stroke: data?.stroke,
          strokeWidth: width,
          strokeDasharray: data?.strokeDasharray,
          strokeOpacity: emphasis === 'muted' ? MUTED_OPACITY : selected ? 1 : NORMAL_OPACITY,
          fill: 'none',
          cursor: 'pointer',
        }}
      />
      {selected && [start, end].map((point, index) => (
        <circle
          key={index}
          cx={point.x}
          cy={point.y}
          r={ENDPOINT_DOT}
          fill={data?.stroke}
          style={{ pointerEvents: 'none' }}
        />
      ))}
      {/* A folded bundle says how many connections it holds. The badge is part
          of the edge, so double-click and right-click on it act on the bundle. */}
      {badgeAt && (
        <g
          data-fold-badge={foldCount}
          transform={`translate(${badgeAt.x}, ${badgeAt.y})`}
          // React Flow gives an edge `pointer-events: visibleStroke`, which would
          // leave the badge's filled interior click-through; the whole pill has to
          // take the double-click and right-click.
          style={{
            cursor: 'pointer',
            pointerEvents: 'all',
            opacity: emphasis === 'muted' ? MUTED_OPACITY * 2 : 1,
          }}
        >
          <title>{`${foldCount} folded connections — double-click or right-click to unfold`}</title>
          <rect
            x={-badgeWidth / 2}
            y={-BADGE_HEIGHT / 2}
            width={badgeWidth}
            height={BADGE_HEIGHT}
            rx={BADGE_HEIGHT / 2}
            fill={data?.badgeFill ?? '#fff'}
            stroke={data?.stroke}
            strokeWidth={1.5}
          />
          <text
            textAnchor="middle"
            dominantBaseline="central"
            fontSize={10}
            fontWeight={600}
            fill={data?.badgeText ?? data?.stroke}
          >
            {badgeLabel}
          </text>
        </g>
      )}
    </g>
  );
}

export const RoutedModelEdge = memo(RoutedModelEdgeImpl);
