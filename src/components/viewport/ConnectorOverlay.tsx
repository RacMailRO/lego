import React, { useMemo } from 'react';
import * as THREE from 'three';
import { Line } from '@react-three/drei';
import type { ExtractedConnector, ExtractedConnectorKind } from '../../ldraw/connectorExtractor';
import { getCenteredConnectors } from '../../ldraw/connectorRegistry';
import { getPartDefinition } from '../../parts/library';
import { useStudioStore } from '../../store/useStudioStore';

const KIND_COLORS: Record<ExtractedConnectorKind, string> = {
  pin_hole: '#22d3ee',
  axle_bore: '#fb923c',
  pin_male: '#4ade80',
  axle_shaft: '#facc15',
  ball_stud: '#e879f9',
  ball_socket: '#c084fc',
  stud: '#94a3b8',
  anti_stud: '#64748b',
  tyre: '#a8a29e',
  rim: '#d6d3d1',
  gear: '#f87171',
  slider: '#a3e635',
  slider_bore: '#65a30d',
  clutch_male: '#f472b6',
  clutch_female: '#ec4899',
  lead_screw: '#38bdf8',
  screw_nut: '#0284c7',
  clip: '#fbbf24',
};

/** Drawing every connector of a large selection would hide the model. */
const MAX_PARTS = 60;

function circlePoints(c: ExtractedConnector, radius: number): Array<[number, number, number]> {
  const axis = new THREE.Vector3(...c.axis).normalize();
  const u = new THREE.Vector3(1, 0, 0);
  if (Math.abs(axis.dot(u)) > 0.9) u.set(0, 1, 0);
  u.addScaledVector(axis, -axis.dot(u)).normalize();
  const v = new THREE.Vector3().crossVectors(axis, u);
  const points: Array<[number, number, number]> = [];
  for (let i = 0; i <= 48; i++) {
    const a = (i / 48) * Math.PI * 2;
    points.push([
      c.origin[0] + (u.x * Math.cos(a) + v.x * Math.sin(a)) * radius,
      c.origin[1] + (u.y * Math.cos(a) + v.y * Math.sin(a)) * radius,
      c.origin[2] + (u.z * Math.cos(a) + v.z * Math.sin(a)) * radius,
    ]);
  }
  return points;
}

const ConnectorMarker: React.FC<{ connector: ExtractedConnector }> = ({ connector: c }) => {
  const color = KIND_COLORS[c.kind];

  if (c.kind === 'gear') {
    const isRack = c.gear?.type === 'rack';
    const points: Array<[number, number, number]> = isRack
      ? [
          [c.origin[0] - c.axis[0], c.origin[1] - c.axis[1], c.origin[2] - c.axis[2]],
          [c.origin[0] + c.axis[0], c.origin[1] + c.axis[1], c.origin[2] + c.axis[2]],
        ]
      : circlePoints(c, c.gear?.pitchRadius || 0.5);
    return <Line points={points} color={color} lineWidth={2} depthTest={false} transparent />;
  }

  if (c.kind === 'ball_stud' || c.kind === 'ball_socket') {
    return (
      <mesh position={c.origin} renderOrder={999}>
        <sphereGeometry args={[(c.radius ?? 0.4) * 1.05, 16, 12]} />
        <meshBasicMaterial color={color} wireframe depthTest={false} transparent />
      </mesh>
    );
  }

  const half = Math.max(c.length, 0.2) / 2;
  const start: [number, number, number] = [
    c.origin[0] - c.axis[0] * half,
    c.origin[1] - c.axis[1] * half,
    c.origin[2] - c.axis[2] * half,
  ];
  const end: [number, number, number] = [
    c.origin[0] + c.axis[0] * half,
    c.origin[1] + c.axis[1] * half,
    c.origin[2] + c.axis[2] * half,
  ];
  return (
    <>
      <Line points={[start, end]} color={color} lineWidth={3} depthTest={false} transparent />
      <mesh position={c.origin} renderOrder={999}>
        <sphereGeometry args={[0.07, 10, 8]} />
        <meshBasicMaterial color={color} depthTest={false} transparent />
      </mesh>
    </>
  );
};

/**
 * Debug overlay: draws the extracted connectors of the selected parts on top of the model,
 * so they can be checked against the real holes, pins and gears.
 */
export const ConnectorOverlay: React.FC = () => {
  const show = useStudioStore((s) => s.showConnectors);
  const parts = useStudioStore((s) => s.parts);
  const selectedIds = useStudioStore((s) => s.selectedIds);

  const items = useMemo(() => {
    if (!show || selectedIds.length === 0) return [];
    const selected = new Set(selectedIds);
    const result: Array<{ id: string; position: THREE.Vector3Tuple; quaternion: THREE.QuaternionTuple; connectors: ExtractedConnector[] }> = [];
    for (const part of parts) {
      if (!selected.has(part.id)) continue;
      const def = getPartDefinition(part.partId);
      if (def?.geometrySpec.kind !== 'ldraw') continue;
      const connectors = getCenteredConnectors(def.geometrySpec.ldrawId);
      if (!connectors || connectors.length === 0) continue;
      result.push({ id: part.id, position: part.position, quaternion: part.quaternion, connectors });
      if (result.length >= MAX_PARTS) break;
    }
    return result;
  }, [show, parts, selectedIds]);

  if (items.length === 0) return null;

  return (
    <group>
      {items.map((item) => (
        <group key={item.id} position={item.position} quaternion={item.quaternion}>
          {item.connectors.map((c) => (
            <ConnectorMarker key={c.id} connector={c} />
          ))}
        </group>
      ))}
    </group>
  );
};
