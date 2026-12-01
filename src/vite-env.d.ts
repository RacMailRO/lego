/// <reference types="vite/client" />

declare const __GIT_BRANCH__: string;

interface Window {
  /** Boot screen in index.html: advance the progress bar (0–100) with an optional status label */
  __bootProgress?: (pct: number, label?: string) => void;
  /** Boot screen in index.html: fill the bar and fade the screen out */
  __bootDone?: () => void;
}
