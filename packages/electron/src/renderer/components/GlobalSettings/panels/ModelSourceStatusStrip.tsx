import React from 'react';
import { getProviderDisplayName } from '@nimbalyst/runtime/ai/modelLabels';
import type { ModelSourceStatus } from '@nimbalyst/runtime/ai/server/modelCatalog/types';
import { PILL_BASE } from '../../common/AlphaBadge';
import { getRelativeTimeString } from '../../../utils/dateFormatting';

/** The name of the tool that a provider's model list comes from. */
export function toolNameOf(provider: string): string {
  return provider === 'claude-code' || provider === 'claude-code-cli'
    ? 'Claude Code'
    : getProviderDisplayName(provider);
}

export type Tone = 'checking' | 'ok' | 'info' | 'warn' | 'error' | 'off';

export interface SourceLine {
  tone: Tone;
  /** The first words of the line. They show in bold, except while a check runs. */
  lead: string;
  /** The rest of the same line. */
  rest?: string;
  /** A second, smaller line: the reason that a failed check gave. */
  detail?: string;
}

const modelCountText = (count: number) => `${count} ${count === 1 ? 'model' : 'models'}`;
const ago = (timestamp: number) => getRelativeTimeString(timestamp).toLowerCase();
export const shortDate = (timestamp: number) =>
  new Date(timestamp).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

/** Which list the page shows while the source cannot answer. */
function listInUse(status: ModelSourceStatus): string {
  return status.origin === 'saved' && status.refreshedAt !== null
    ? `Showing the list saved on ${shortDate(status.refreshedAt)}.`
    : 'Showing the built-in list.';
}

/**
 * One line for each state a source can be in. A provider with no status at all
 * has never been asked, so it reads as the built-in list.
 *
 * `tool` is the name that the wording gives to the tool. It defaults to the name
 * of the built-in provider. An extension agent has no built-in name, so its
 * caller passes the label of the agent.
 */
export function describeSource(
  provider: string,
  status: ModelSourceStatus | undefined,
  checking: boolean,
  tool: string = toolNameOf(provider),
): SourceLine {
  if (checking) {
    return {
      tone: 'checking',
      lead: `Asking ${tool} for its models…`,
      detail: 'The list below stays usable while the check runs.',
    };
  }
  if (!status || status.state === 'built-in') {
    return { tone: 'off', lead: 'Built-in list.', rest: ` Nimbalyst has not asked ${tool} for its models yet.` };
  }

  const count = `${modelCountText(status.modelCount)} from ${tool}`;
  switch (status.state) {
    case 'up-to-date':
    case 'new-models': {
      const checked = status.checkedAt !== null ? ` · checked ${ago(status.checkedAt)}` : '';
      return {
        tone: status.state === 'up-to-date' ? 'ok' : 'info',
        lead: status.state === 'up-to-date' ? 'Up to date' : 'New models found',
        rest: ` · ${count}${checked}`,
      };
    }
    case 'saved-list': {
      const confirmed = status.refreshedAt !== null ? ` · last confirmed ${ago(status.refreshedAt)}` : '';
      return { tone: 'off', lead: 'Saved list', rest: ` · ${count}${confirmed}` };
    }
    case 'needs-sign-in':
      return {
        tone: 'warn',
        lead: 'Sign in to see your models.',
        rest: ` ${tool} lists models only for a signed-in account. ${listInUse(status)}`,
      };
    case 'cannot-reach':
      return { tone: 'warn', lead: `Could not reach ${tool}.`, rest: ` ${listInUse(status)}`, detail: status.message };
    case 'check-failed':
      return { tone: 'error', lead: 'The check failed.', rest: ` ${listInUse(status)}`, detail: status.message };
  }
}

const TONE_STYLES: Record<Tone, { border: string; dot: string }> = {
  checking: { border: 'border-[var(--nim-border)]', dot: '' },
  ok: { border: 'border-[var(--nim-border)]', dot: 'bg-[var(--nim-success)]' },
  info: { border: 'border-[var(--nim-primary)]', dot: 'bg-[var(--nim-primary)]' },
  warn: { border: 'border-[var(--nim-warning)]', dot: 'bg-[var(--nim-warning)]' },
  error: { border: 'border-[var(--nim-error)]', dot: 'bg-[var(--nim-error)]' },
  off: { border: 'border-[var(--nim-border)]', dot: 'bg-[var(--nim-text-faint)]' },
};

export const SMALL_BUTTON =
  'inline-flex items-center justify-center shrink-0 whitespace-nowrap py-1 px-2 rounded text-[11px] font-medium cursor-pointer transition-all bg-[var(--nim-bg-tertiary)] text-[var(--nim-text)] border border-[var(--nim-border)] hover:bg-[var(--nim-bg-hover)] hover:border-[var(--nim-primary)] disabled:opacity-60 disabled:cursor-not-allowed';

export interface ModelSourceStatusStripProps {
  provider: string;
  /** Undefined when the provider has no status yet. */
  status: ModelSourceStatus | undefined;
  /** Ask the tool for its models now. */
  onCheck: () => void;
  /** A check is running, started here or by the app. The button waits until it ends. */
  checking: boolean;
}

/** The mark in front of a status line: a spinner while a check runs, a colored dot otherwise. */
export function ToneMark({ tone }: { tone: Tone }) {
  return tone === 'checking' ? (
    <span
      aria-hidden="true"
      className="inline-block w-3 h-3 shrink-0 border-2 border-[var(--nim-bg-tertiary)] border-t-[var(--nim-primary)] rounded-full animate-spin"
    />
  ) : (
    <span aria-hidden="true" className={`inline-block w-2 h-2 shrink-0 rounded-full ${TONE_STYLES[tone].dot}`} />
  );
}

/** Where a provider's model list comes from, and a button that asks the tool again. */
export function ModelSourceStatusStrip({ provider, status, onCheck, checking }: ModelSourceStatusStripProps) {
  const line = describeSource(provider, status, checking);
  const style = TONE_STYLES[line.tone];
  return (
    <div
      data-testid="model-source-status"
      className={`model-source-status flex items-center gap-2.5 py-2 px-3 rounded-md border bg-[var(--nim-bg-secondary)] text-[13px] text-[var(--nim-text)] ${style.border}`}
    >
      <ToneMark tone={line.tone} />
      <span className="flex-1 min-w-0" aria-live="polite">
        <span className={line.tone === 'checking' ? '' : 'font-semibold'}>{line.lead}</span>
        {line.rest}
        {line.detail && (
          <span className="block text-[11px] text-[var(--nim-text-faint)] mt-0.5">{line.detail}</span>
        )}
      </span>
      <button type="button" className={SMALL_BUTTON} onClick={onCheck} disabled={checking}>
        Check for models
      </button>
    </div>
  );
}

export interface NewModelsBannerProps {
  provider: string;
  /** The new models that the banner is about, in list order. */
  newModelIds: string[];
  /** Their display names, in the same order. */
  names: string[];
  /** Hide these models from the session picker. */
  onHide: (modelIds: string[]) => void;
  /** Keep them in the picker and stop showing the banner for them. */
  onDismiss: (modelIds: string[]) => void;
}

/** Tells the user that a check found models, and that they are already in the session picker. */
export function NewModelsBanner({ provider, newModelIds, names, onHide, onDismiss }: NewModelsBannerProps) {
  if (newModelIds.length === 0) return null;
  const single = newModelIds.length === 1;
  return (
    <div
      data-testid={`new-models-banner-${provider}`}
      className="new-models-banner flex items-center gap-2.5 py-2 px-3 rounded-md border border-[var(--nim-primary)] bg-[var(--nim-accent-subtle)] text-[13px] text-[var(--nim-text)]"
    >
      <span aria-hidden="true" className="inline-block w-2 h-2 shrink-0 rounded-full bg-[var(--nim-primary)]" />
      <span className="flex-1 min-w-0">
        <span className="font-semibold">{single ? '1 new model:' : `${newModelIds.length} new models:`}</span>
        {` ${names.join(', ')}. ${single ? 'It is' : 'They are'} now in the session picker.`}
      </span>
      <button type="button" className={SMALL_BUTTON} onClick={() => onHide(newModelIds)}>
        {single ? 'Hide it' : 'Hide them'}
      </button>
      <button type="button" className={SMALL_BUTTON} onClick={() => onDismiss(newModelIds)}>
        Got it
      </button>
    </div>
  );
}

/** The look of a small tag after a model name. The session picker uses it too. */
export const MODEL_PILL = `${PILL_BASE} normal-case shrink-0 px-2 py-px rounded-full text-[10px]`;

/** Marks a model that the tool listed for the first time a short while ago. */
export function NewModelPill() {
  return <span className={`${MODEL_PILL} text-[var(--nim-primary)]`}>New</span>;
}

/** Marks a model that the tool no longer lists, but that the user's settings still use. */
export function UnavailableModelPill() {
  return <span className={`${MODEL_PILL} text-[var(--nim-warning)]`}>No longer offered</span>;
}
