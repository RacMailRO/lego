import { idbGetThumb, idbSetThumb } from './thumbnailGenerator';

/**
 * Persistent cache for model-library thumbnails.
 *
 * Model thumbnails used to live in localStorage (~20 KB each). With a few hundred library models
 * the ~5 MB quota fills up, later writes fail silently and every run re-imports and re-renders the
 * models. They now live in IndexedDB (same store as the part thumbnails), keyed by renderer
 * version + model id + updatedAt so an edited model gets a fresh image.
 */

/** Bump when the model renderer/import changes what a thumbnail looks like. */
export const MODEL_THUMB_VERSION = 'v3';
const LEGACY_PREFIX = 'technic_studio_model_thumb_v2_';

const memory = new Map<string, string>();

export interface ModelThumbKey {
  id: string;
  updatedAt: string;
}

const keyOf = (e: ModelThumbKey) => `model:${MODEL_THUMB_VERSION}:${e.id}:${e.updatedAt}`;

/** Synchronous hit from this session's memory cache. */
export function peekModelThumb(entry: ModelThumbKey): string | null {
  return memory.get(keyOf(entry)) ?? null;
}

/**
 * Cached thumbnail, or null when it has to be rendered. A thumbnail found under the old
 * localStorage key is moved to IndexedDB (and removed from localStorage to free its quota).
 */
export async function getCachedModelThumb(entry: ModelThumbKey): Promise<string | null> {
  const key = keyOf(entry);
  const mem = memory.get(key);
  if (mem) return mem;
  const stored = await idbGetThumb(key);
  if (stored) {
    memory.set(key, stored);
    return stored;
  }
  try {
    const legacy = localStorage.getItem(`${LEGACY_PREFIX}${entry.id}`);
    if (legacy) {
      memory.set(key, legacy);
      await idbSetThumb(key, legacy);
      localStorage.removeItem(`${LEGACY_PREFIX}${entry.id}`);
      return legacy;
    }
  } catch {
    // Storage unavailable (private mode): fall through to rendering
  }
  return null;
}

export async function storeModelThumb(entry: ModelThumbKey, dataUrl: string): Promise<void> {
  if (!dataUrl) return;
  memory.set(keyOf(entry), dataUrl);
  await idbSetThumb(keyOf(entry), dataUrl);
}
