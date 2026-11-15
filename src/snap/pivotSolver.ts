import * as THREE from 'three';
import type { Connection, PartInstance, Vec3 } from '../core/types';
import { getPartDefinition } from '../parts/library';
import { getPartWorldBounds } from '../parts/partBounds';
import { getWorldConnectionPoints } from './snapEngine';

export interface RotationPivotInfo {
  position: Vec3;
  axis: Vec3 | null;
  activeConnection: Connection | null;
  availableConnections: Connection[];
}

/**
 * Resolves the rotation pivot for the current selection.
 * In 'auto_joint' mode, if the selection is connected to an external part via a pin/axial/rotational
 * joint, the pivot is placed at the exact world center of that joint so the part swings around the pin.
 */
export function getRotationPivotForSelection(
  selectedIds: string[],
  parts: PartInstance[],
  connections: Connection[],
  mode: 'auto_joint' | 'center',
  preferredConnectionId: string | null
): RotationPivotInfo | null {
  if (selectedIds.length === 0) return null;

  const selSet = new Set(selectedIds);
  const selectedParts = parts.filter((p) => selSet.has(p.id));
  if (selectedParts.length === 0) return null;

  const sum = new THREE.Vector3();
  for (const p of selectedParts) {
    sum.add(getPartWorldBounds(p, getPartDefinition(p.partId)).center);
  }
  sum.divideScalar(selectedParts.length);
  const centroid: Vec3 = [sum.x, sum.y, sum.z];

  if (mode === 'center') {
    return {
      position: centroid,
      axis: null,
      activeConnection: null,
      availableConnections: [],
    };
  }

  // Find external connections that are geometrically coincident (pin/joint actually engaged)
  const partMap = new Map(parts.map((p) => [p.id, p]));
  const externalConnections = connections.filter((c) => {
    const aIn = selSet.has(c.partAId);
    const bIn = selSet.has(c.partBId);
    if (!((aIn && !bIn) || (!aIn && bIn))) return false;
    const pA = partMap.get(c.partAId);
    const pB = partMap.get(c.partBId);
    if (!pA || !pB) return false;
    const wpA = getWorldConnectionPoints(pA).find((w) => w.point.id === c.pointAId);
    const wpB = getWorldConnectionPoints(pB).find((w) => w.point.id === c.pointBId);
    if (!wpA || !wpB) return false;
    return wpA.worldPos.distanceTo(wpB.worldPos) <= 0.08;
  });

  if (externalConnections.length === 0) {
    return {
      position: centroid,
      axis: null,
      activeConnection: null,
      availableConnections: [],
    };
  }

  const chosen =
    externalConnections.find((c) => c.id === preferredConnectionId) ?? externalConnections[0];

  const inPartId = selSet.has(chosen.partAId) ? chosen.partAId : chosen.partBId;
  const inPointId = selSet.has(chosen.partAId) ? chosen.pointAId : chosen.pointBId;
  const inPart = selectedParts.find((p) => p.id === inPartId);

  if (!inPart) {
    return {
      position: centroid,
      axis: null,
      activeConnection: null,
      availableConnections: externalConnections,
    };
  }

  const worldPoints = getWorldConnectionPoints(inPart);
  const matchedPoint = worldPoints.find((wp) => wp.point.id === inPointId);

  if (!matchedPoint) {
    return {
      position: centroid,
      axis: null,
      activeConnection: null,
      availableConnections: externalConnections,
    };
  }

  return {
    position: [matchedPoint.worldPos.x, matchedPoint.worldPos.y, matchedPoint.worldPos.z],
    axis: [matchedPoint.worldAxis.x, matchedPoint.worldAxis.y, matchedPoint.worldAxis.z],
    activeConnection: chosen,
    availableConnections: externalConnections,
  };
}
