import React from 'react';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';

export const inputMenuButtonClass = 'group/input-menu flex items-center gap-1 px-2 py-[3px] rounded-xl text-[11px] font-medium cursor-pointer transition-all duration-200 outline-none whitespace-nowrap bg-[var(--nim-bg-secondary)] text-[var(--nim-text-muted)] border border-[var(--nim-border)] hover:bg-[var(--nim-bg-hover)] hover:border-[var(--nim-primary)] focus-visible:border-[var(--nim-primary)]';

export function InputMenuButtonContent({ icon, label }: { icon: string; label: string }) {
  return (
    <>
      <MaterialSymbol icon={icon} size={12} className="shrink-0" />
      <span className="truncate" title={label}>{label}</span>
      <MaterialSymbol
        icon="expand_more"
        size={14}
        className="shrink-0 transition-transform duration-200 group-aria-expanded/input-menu:rotate-180"
      />
    </>
  );
}
