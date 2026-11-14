import { useEffect, useState } from 'react';
import * as THREE from 'three';
import type { GeometrySpec } from '../core/types';
import { getPartGeometry } from './partGeometry';
import {
  getCachedLDrawGeometry,
  getCachedLDrawPrintedGeometry,
  loadLDrawPartGeometry,
} from '../ldraw/ldrawLoader';

/**
 * Resolves a BufferGeometry for either a procedural GeometrySpec or an LDraw part.
 * Returns null while an LDraw part is still streaming/parsing for the first time.
 */
export function usePartGeometry(spec: GeometrySpec | undefined): THREE.BufferGeometry | null {
  const [ldrawGeom, setLdrawGeom] = useState<THREE.BufferGeometry | null>(() => {
    if (!spec) return null;
    if (spec.kind === 'ldraw') return getCachedLDrawGeometry(spec.ldrawId) ?? null;
    return getPartGeometry(spec);
  });

  useEffect(() => {
    if (!spec) {
      setLdrawGeom(null);
      return;
    }
    if (spec.kind !== 'ldraw') {
      setLdrawGeom(getPartGeometry(spec));
      return;
    }

    const cached = getCachedLDrawGeometry(spec.ldrawId);
    if (cached) {
      setLdrawGeom(cached);
      return;
    }

    let cancelled = false;
    loadLDrawPartGeometry(spec.ldrawId)
      .then((geom) => {
        if (!cancelled) setLdrawGeom(geom);
      })
      .catch(() => {
        // Ignore failed loads cleanly
      });

    return () => {
      cancelled = true;
    };
  }, [spec]);

  return ldrawGeom;
}

export function usePartPrintedGeometry(spec: GeometrySpec | undefined): THREE.BufferGeometry | null {
  const [printed, setPrinted] = useState<THREE.BufferGeometry | null>(() => {
    if (!spec || spec.kind !== 'ldraw') return null;
    return getCachedLDrawPrintedGeometry(spec.ldrawId) ?? null;
  });

  useEffect(() => {
    if (!spec || spec.kind !== 'ldraw') {
      setPrinted(null);
      return;
    }
    const cached = getCachedLDrawPrintedGeometry(spec.ldrawId);
    if (cached) {
      setPrinted(cached);
      return;
    }
    let cancelled = false;
    loadLDrawPartGeometry(spec.ldrawId)
      .then(() => {
        if (!cancelled) {
          setPrinted(getCachedLDrawPrintedGeometry(spec.ldrawId) ?? null);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [spec]);

  return printed;
}
