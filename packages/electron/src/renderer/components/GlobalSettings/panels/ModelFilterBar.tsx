import React from 'react';

/**
 * The models whose name or id holds the text, ignoring case and the spaces at
 * its ends. With no text, every model matches.
 */
export function filterModelsByText<T extends { id: string; name: string }>(models: T[], filter: string): T[] {
  const needle = filter.trim().toLowerCase();
  if (!needle) return models;
  return models.filter(
    (model) => model.name.toLowerCase().includes(needle) || model.id.toLowerCase().includes(needle),
  );
}

const ACTION_BUTTON =
  'text-xs py-1 px-2 rounded bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)] text-[var(--nim-text-muted)] hover:text-[var(--nim-text)] hover:bg-[var(--nim-bg-hover)] cursor-pointer transition-all';

interface ModelFilterBarProps {
  filter: string;
  onFilterChange: (filter: string) => void;
  onShowAll: () => void;
  onHideAll: () => void;
  /** Each control gets a `data-testid` that starts with this: `<prefix>-filter`, `-show-all`, `-hide-all`. */
  testIdPrefix: string;
}

/** The filter box with Show all and Hide all, above a list of models that the user can hide from the picker. */
export function ModelFilterBar({ filter, onFilterChange, onShowAll, onHideAll, testIdPrefix }: ModelFilterBarProps) {
  return (
    <div className="flex items-center justify-between gap-2 flex-wrap mb-2">
      <input
        data-testid={`${testIdPrefix}-filter`}
        type="text"
        value={filter}
        onChange={(e) => onFilterChange(e.target.value)}
        placeholder="Filter models"
        className="flex-1 min-w-[180px] py-1.5 px-3 rounded-md bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)] text-[13px] text-[var(--nim-text)] outline-none focus:border-[var(--nim-primary)]"
      />
      <div className="flex gap-2">
        <button data-testid={`${testIdPrefix}-show-all`} className={ACTION_BUTTON} onClick={onShowAll}>
          Show all
        </button>
        <button data-testid={`${testIdPrefix}-hide-all`} className={ACTION_BUTTON} onClick={onHideAll}>
          Hide all
        </button>
      </div>
    </div>
  );
}
