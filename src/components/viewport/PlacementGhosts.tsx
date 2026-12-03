import React, { useEffect, useMemo } from 'react';
import * as THREE from 'three';
import { Html } from '@react-three/drei';
import { getPartDefinition } from '../../parts/library';
import { usePartGeometry } from '../../geometry/usePartGeometry';
import { useStudioStore } from '../../store/useStudioStore';
import { usePlacementSuggestions } from '../../pdf/usePlacementSuggestions';
import type { PartInstance, Quat, Vec3 } from '../../core/types';

const noRaycast = () => null;

const samePlace = (a: Vec3, b: Vec3) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) < 0.05;

/** The part left the pose it had when the suggestions were made. */
function movedAway(part: PartInstance, rest: { position: Vec3; quaternion: Quat }): boolean {
  const d = Math.hypot(...part.position.map((v, i) => v - rest.position[i]));
  const dot = Math.abs(part.quaternion.reduce((acc, v, i) => acc + v * rest.quaternion[i], 0));
  return d > 1e-3 || dot < 0.99999;
}

/** Where each suggestion puts the part: the centre of its shape at that pose (world). */
function useMarkerPoints(part: PartInstance | undefined, poses: { position: Vec3; quaternion: Quat }[]): Vec3[] {
  const def = part ? getPartDefinition(part.partId) : undefined;
  const geom = usePartGeometry(def?.geometrySpec);
  return useMemo(() => {
    const local = new THREE.Vector3();
    if (geom) {
      if (!geom.boundingBox) geom.computeBoundingBox();
      geom.boundingBox?.getCenter(local);
    }
    return poses.map((s) => {
      const c = local.clone().applyQuaternion(new THREE.Quaternion(...s.quaternion)).add(new THREE.Vector3(...s.position));
      return [c.x, c.y, c.z] as Vec3;
    });
  }, [geom, poses]);
}

/** Numbered marker of one suggestion: hover shows the ghost, click places the part there. */
const Marker: React.FC<{
  point: Vec3;
  index: number;
  active: boolean;
  /** earlier suggestions at the same place (another rotation): set side by side */
  stack: number;
}> = ({ point, index, active, stack }) => {
  const api = usePlacementSuggestions.getState;
  return (
    <Html position={point} center zIndexRange={[15, 0]}>
      <button
        type="button"
        style={stack > 0 ? { transform: `translateX(${stack * 22}px)` } : undefined}
        onPointerEnter={() => api().setHover(index)}
        onPointerLeave={() => {
          if (api().hoverIndex === index) api().setHover(null);
        }}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          api().accept(index);
        }}
        title="Treci cu mouse-ul pentru previzualizare, click pentru a plasa piesa aici"
        className={`w-5 h-5 rounded-full text-[10px] font-bold shadow border cursor-pointer select-none ${
          active
            ? 'bg-emerald-600 text-white border-emerald-200 scale-110'
            : 'bg-neutral-900/85 text-amber-200 border-amber-400/70 hover:bg-emerald-700'
        }`}
      >
        {index + 1}
      </button>
    </Html>
  );
};

/** The part drawn where a suggestion would put it. */
const Ghost: React.FC<{ part: PartInstance; position: Vec3; quaternion: Quat }> = ({ part, position, quaternion }) => {
  const def = getPartDefinition(part.partId);
  const geom = usePartGeometry(def?.geometrySpec);
  if (!geom) return null;
  return (
    <group position={position} quaternion={quaternion}>
      <mesh geometry={geom} raycast={noRaycast} renderOrder={996}>
        <meshStandardMaterial color="#22c55e" transparent opacity={0.6} depthWrite={false} roughness={0.3} />
      </mesh>
    </group>
  );
};

/**
 * Placement suggestions in the 3D view (PDF Assisted Build, M2): a numbered marker at each
 * recommended place; the part is drawn there as a ghost only while its marker (or its button
 * in the PDF panel) is hovered, or after choosing it with Tab. Keys while suggestions are shown:
 * 1–5 place at that suggestion, Tab / Shift+Tab cycle, Enter places the highlighted one, Esc
 * hides them. Once the part is placed (from a suggestion or moved by hand) they disappear.
 */
export const PlacementGhosts: React.FC = () => {
  const partId = usePlacementSuggestions((s) => s.partId);
  const suggestions = usePlacementSuggestions((s) => s.suggestions);
  const activeIndex = usePlacementSuggestions((s) => s.activeIndex);
  const hoverIndex = usePlacementSuggestions((s) => s.hoverIndex);
  const keyboard = usePlacementSuggestions((s) => s.keyboard);
  const restPose = usePlacementSuggestions((s) => s.restPose);
  const part = useStudioStore((s) => (partId ? s.parts.find((p) => p.id === partId) : undefined));
  const points = useMarkerPoints(part, suggestions);

  useEffect(() => {
    if (suggestions.length === 0) return undefined;
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT')) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const api = usePlacementSuggestions.getState();
      const digit = Number(e.key);
      if (Number.isInteger(digit) && digit >= 1 && digit <= api.suggestions.length) {
        e.preventDefault();
        e.stopImmediatePropagation();
        api.accept(digit - 1);
      } else if (e.key === 'Tab') {
        e.preventDefault();
        e.stopImmediatePropagation();
        api.cycle(e.shiftKey ? -1 : 1);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        e.stopImmediatePropagation();
        api.accept();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        api.dismiss();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [suggestions.length]);

  // Part deleted meanwhile, or placed by hand (moved away from where it was dropped):
  // the suggestions are done
  useEffect(() => {
    if (!partId) return;
    if (!part) {
      usePlacementSuggestions.getState().dismiss();
      return;
    }
    if (restPose && movedAway(part, restPose)) usePlacementSuggestions.getState().dismiss();
  }, [partId, part, restPose]);

  if (!part || suggestions.length === 0) return null;
  const shown = hoverIndex ?? (keyboard ? activeIndex : null);
  const ghost = shown !== null ? suggestions[shown] : undefined;
  return (
    <group>
      {points.map((point, i) => (
        <Marker
          key={i}
          point={point}
          index={i}
          active={i === shown}
          stack={points.slice(0, i).filter((o) => samePlace(o, point)).length}
        />
      ))}
      {ghost && <Ghost part={part} position={ghost.position} quaternion={ghost.quaternion} />}
    </group>
  );
};
