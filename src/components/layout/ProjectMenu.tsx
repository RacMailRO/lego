import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  Boxes,
  ChevronDown,
  Download,
  FilePlus,
  FolderOpen,
  History,
  Save,
  SaveAll,
  Upload,
} from 'lucide-react';

export type ProjectMenuAction =
  | 'new'
  | 'save'
  | 'saveas'
  | 'open'
  | 'versions'
  | 'myModels'
  | 'import'
  | 'export'
  | 'exportMpd';

interface MenuItem {
  action: ProjectMenuAction;
  label: string;
  icon: typeof FilePlus;
  hint?: string;
  iconClass?: string;
}

const MENU_WIDTH_PX = 256;

const SECTIONS: MenuItem[][] = [
  [
    { action: 'new', label: 'Proiect nou', icon: FilePlus },
    { action: 'open', label: 'Deschide proiect…', icon: FolderOpen, iconClass: 'text-amber-400' },
    { action: 'myModels', label: 'Modelele mele', icon: Boxes, iconClass: 'text-purple-300' },
  ],
  [
    { action: 'save', label: 'Salvează', icon: Save, hint: 'Ctrl+S', iconClass: 'text-sky-400' },
    { action: 'saveas', label: 'Salvează ca…', icon: SaveAll },
    { action: 'versions', label: 'Istoric versiuni', icon: History },
  ],
  [
    { action: 'import', label: 'Import JSON / MPD / LDR…', icon: Upload, iconClass: 'text-emerald-400' },
    { action: 'export', label: 'Export JSON', icon: Download },
    { action: 'exportMpd', label: 'Export LDraw .mpd', icon: Download, iconClass: 'text-amber-300' },
  ],
];

/**
 * Desktop "Proiect" dropdown grouping every project-level action (new, open, save,
 * save as, versions, import, export). Rendered with fixed positioning so the
 * horizontally scrollable toolbar does not clip it.
 */
export const ProjectMenu: React.FC<{
  onAction: (action: ProjectMenuAction) => void;
  isDirty: boolean;
}> = ({ onAction, isDirty }) => {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number }>({ top: 0, left: 0 });
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (!open || !buttonRef.current) return;
    const r = buttonRef.current.getBoundingClientRect();
    setPos({
      top: r.bottom + 6,
      left: Math.max(8, Math.min(r.left, window.innerWidth - MENU_WIDTH_PX - 8)),
    });
  }, [open]);

  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!menuRef.current?.contains(t) && !buttonRef.current?.contains(t)) setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        buttonRef.current?.focus();
      }
    };
    const close = () => setOpen(false);
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', close);
    };
  }, [open]);

  useEffect(() => {
    if (open) menuRef.current?.querySelector<HTMLButtonElement>('button')?.focus();
  }, [open]);

  const handleMenuKeyDown = (e: React.KeyboardEvent) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    e.stopPropagation();
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('button') ?? []);
    const idx = items.indexOf(document.activeElement as HTMLButtonElement);
    const next =
      e.key === 'ArrowDown' ? (idx + 1) % items.length : (idx - 1 + items.length) % items.length;
    items[next]?.focus();
  };

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="menu"
        aria-expanded={open}
        className={`inline-flex items-center gap-1 px-2 py-1 rounded text-xs transition border ${
          open
            ? 'bg-blue-600/25 text-blue-200 border-blue-500/40'
            : 'text-neutral-200 hover:bg-neutral-800 border-neutral-700/70'
        }`}
        title="Acțiuni proiect: nou, deschide, salvează, import, export"
        data-testid="project-menu-btn"
      >
        <FolderOpen className="w-3.5 h-3.5 text-amber-400" />
        <span>Proiect</span>
        {isDirty && (
          <span className="w-1.5 h-1.5 rounded-full bg-amber-400" title="Modificări nesalvate" />
        )}
        <ChevronDown className={`w-3 h-3 text-neutral-400 transition ${open ? 'rotate-180' : ''}`} />
      </button>

      {open && (
        <div
          ref={menuRef}
          role="menu"
          aria-label="Acțiuni proiect"
          onKeyDown={handleMenuKeyDown}
          style={{ top: pos.top, left: pos.left, width: MENU_WIDTH_PX }}
          className="fixed z-50 rounded-xl bg-[#1a1e25]/98 border border-neutral-700/90 shadow-2xl backdrop-blur-md p-1 text-xs"
          data-testid="project-menu"
        >
          {SECTIONS.map((items, i) => (
            <div key={i} className={i > 0 ? 'mt-1 pt-1 border-t border-neutral-800' : ''}>
              {items.map(({ action, label, icon: Icon, hint, iconClass }) => (
                <button
                  key={action}
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setOpen(false);
                    onAction(action);
                  }}
                  className="w-full flex items-center gap-2.5 px-2.5 py-1.5 rounded-lg text-left text-neutral-200 hover:bg-neutral-800 focus:bg-neutral-800 focus:outline-none transition"
                >
                  <Icon className={`w-3.5 h-3.5 shrink-0 ${iconClass ?? 'text-neutral-400'}`} />
                  <span className="flex-1">{label}</span>
                  {hint && <span className="font-mono text-[10px] text-neutral-500">{hint}</span>}
                </button>
              ))}
            </div>
          ))}
        </div>
      )}
    </>
  );
};
