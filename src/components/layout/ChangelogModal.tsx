import React from 'react';
import { X, GitBranch, Tag, CheckCircle2 } from 'lucide-react';
import { APP_VERSION, CHANGELOG_ENTRIES, GIT_BRANCH } from '../../core/changelog';

interface ChangelogModalProps {
  open: boolean;
  onClose: () => void;
}

export const ChangelogModal: React.FC<ChangelogModalProps> = ({ open, onClose }) => {
  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 backdrop-blur-xs p-3"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        className="w-full max-w-xl max-h-[90dvh] flex flex-col bg-[#1e2228] border border-neutral-700 rounded-lg shadow-2xl overflow-hidden text-neutral-200"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-2 px-4 py-3 border-b border-neutral-800 bg-[#181c22] shrink-0">
          <div className="flex items-center flex-wrap gap-2">
            <Tag className="w-4 h-4 text-emerald-400" />
            <span className="text-sm font-semibold text-neutral-100">
              Istoric Versiuni &amp; Changelog
            </span>
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-950/70 border border-emerald-600/40 text-[11px] font-mono text-emerald-300">
              <GitBranch className="w-3 h-3" />
              v{APP_VERSION} · {GIT_BRANCH}
            </span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-neutral-400 hover:text-neutral-100 p-1 rounded hover:bg-neutral-800 transition"
            title="Închide"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-4 flex-1 min-h-0 max-h-[65dvh] overflow-y-auto space-y-3">
          {CHANGELOG_ENTRIES.map((entry, idx) => (
            <div
              key={`${entry.version}-${entry.date}-${idx}`}
              className={`rounded-lg border p-3 space-y-2 ${
                idx === 0
                  ? 'bg-emerald-950/20 border-emerald-700/40'
                  : 'bg-[#15181d] border-neutral-800'
              }`}
            >
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="flex items-center gap-2">
                  <span className="px-2 py-0.5 rounded bg-blue-600/25 border border-blue-500/40 text-blue-300 font-mono text-[11px] font-semibold">
                    v{entry.version}
                  </span>
                  <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-neutral-800 border border-neutral-700 text-neutral-300 font-mono text-[10px]">
                    <GitBranch className="w-2.5 h-2.5 text-emerald-400" />
                    {entry.branch}
                  </span>
                </div>
                <span className="text-[11px] text-neutral-500 font-mono">{entry.date}</span>
              </div>

              <div className="text-xs font-semibold text-neutral-100">{entry.title}</div>

              <ul className="space-y-1">
                {entry.changes.map((item, i) => (
                  <li key={i} className="flex items-start gap-1.5 text-[11px] text-neutral-300">
                    <CheckCircle2 className="w-3 h-3 text-emerald-400 shrink-0 mt-0.5" />
                    <span>{item}</span>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
};
