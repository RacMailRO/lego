import React, { useEffect } from 'react';
import { Html } from '@react-three/drei';
import { getPartDefinition } from '../../parts/library';
import { usePartGeometry } from '../../geometry/usePartGeometry';
import { useStudioStore } from '../../store/useStudioStore';
import { usePlacementSuggestions } from '../../pdf/usePlacementSuggestions';
import type { PartInstance, Quat, Vec3 } from '../../core/types';

const noRaycast = () => null;

const Ghost: React.FC<{
  part: PartInstance;
  position: Vec3;
  quaternion: Quat;
  rank: number;
  active: boolean;
}> = ({ part, position, quaternion, rank, active }) => {
  const def = getPartDefinition(part.partId);
  const geom = usePartGeometry(def?.geometrySpec);
  if (!geom) return null;
  return (
    <group position={position} quaternion={quaternion}>
      <mesh geometry={geom} raycast={noRaycast} renderOrder={active ? 996 : 995}>
        <meshStandardMaterial
          color={active ? '#22c55e' : '#facc15'}
          transparent
          opacity={active ? 0.6 : 0.22}
          depthWrite={false}
          roughness={0.3}
        />
      </mesh>
      <Html center zIndexRange={[15, 0]} style={{ pointerEvents: 'none' }}>
        <div
          className={`px-1.5 py-0.5 rounded-full text-[10px] font-bold shadow border ${
            active
              ? 'bg-emerald-600 text-white border-emerald-300'
              : 'bg-neutral-900/85 text-amber-200 border-amber-400/60'
          }`}
        >
          {rank}
        </div>
      </Html>
    </group>
  );
};

/**
 * Ghost previews of placement suggestions (PDF Assisted Build, M2).
 * Keys while suggestions are shown: 1–5 place at that suggestion, Tab / Shift+Tab cycle,
 * Enter places the highlighted one, Esc hides them.
 */
export const PlacementGhosts: React.FC = () => {
  const partId = usePlacementSuggestions((s) => s.partId);
  const suggestions = usePlacementSuggestions((s) => s.suggestions);
  const activeIndex = usePlacementSuggestions((s) => s.activeIndex);
  const part = useStudioStore((s) => (partId ? s.parts.find((p) => p.id === partId) : undefined));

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

  // Part deleted meanwhile: drop stale suggestions
  useEffect(() => {
    if (partId && !part) usePlacementSuggestions.getState().dismiss();
  }, [partId, part]);

  if (!part || suggestions.length === 0) return null;
  return (
    <group>
      {suggestions.map((s, i) => (
        <Ghost
          key={i}
          part={part}
          position={s.position}
          quaternion={s.quaternion}
          rank={i + 1}
          active={i === activeIndex}
        />
      ))}
    </group>
  );
};
