/**
 * The form that adds a rule or edits one.
 *
 * The form has the 5 rule fields (id, when, then, strength, reason). For a
 * `before-tool` rule it also has one plain text input for each condition key, so
 * nobody types YAML. An empty input leaves its key out of the rule. For any other
 * `when` value the form shows no condition inputs and keeps the rule's old `if`.
 *
 * Before the form hands a rule to `onSave`, it checks the rule with `RuleSchema`
 * from `schema.ts` and shows each message. A rule with an error does not save.
 *
 * Libraries: React only. The form is hand-written: no form library is declared in
 * any `package.json` of the repo.
 */
import { useId, useState } from 'react';
import type { FormEvent, JSX } from 'react';
import { RuleSchema } from '../schema';
import type { Rule } from '../schema';

/** What the form needs from its parent. */
export interface RuleFormProps {
  /** The rule to edit, or null to start a new rule. */
  initial: Rule | null;
  /** The phase names of the harness, offered as suggestions. */
  phases: string[];
  /** The role names of the harness, offered as suggestions. */
  roles: string[];
  /** Called with a rule that passed the checks. */
  onSave: (rule: Rule) => void;
  /** Called when the user clicks Cancel. */
  onCancel: () => void;
}

/** The condition keys of a `before-tool` rule, in the order of the inputs. */
const CONDITION_KEYS = ['tool', 'command', 'path', 'phase', 'phase_before', 'role', 'role_not'] as const;

/** One condition key. */
type ConditionKey = (typeof CONDITION_KEYS)[number];

/** The text of each condition input. */
type ConditionText = Record<ConditionKey, string>;

/** The `when`, `then` and `strength` choices, read from the schema so they cannot drift. */
const WHEN_CHOICES = ['before-tool', ...RuleSchema.options[1].shape.when.options];
const THEN_CHOICES = RuleSchema.options[0].shape.then.options;
const STRENGTH_CHOICES = RuleSchema.options[0].shape.strength.options;

/** Which inputs offer the harness phases, and which offer the harness roles. */
const PHASE_KEYS: ConditionKey[] = ['phase', 'phase_before'];
const ROLE_KEYS: ConditionKey[] = ['role', 'role_not'];

/**
 * Writes one stored condition value as the text of its input.
 *
 * Args:
 *     value::unknown
 *         A string, a list of strings, or nothing.
 *
 * Returns:
 *     string
 *         A string as it is, a list joined with `, `, and an empty text for anything else.
 */
function toText(value: unknown): string {
  if (typeof value === 'string') return value;
  return Array.isArray(value) ? value.join(', ') : '';
}

/**
 * Fills the condition inputs from the rule that the form edits.
 *
 * Args:
 *     initial::Rule | null
 *         The rule to edit, or null for a new rule.
 *
 * Returns:
 *     ConditionText
 *         The text of each input. All empty unless the rule is a `before-tool` rule.
 */
function initialConditionText(initial: Rule | null): ConditionText {
  const out = Object.fromEntries(CONDITION_KEYS.map((key) => [key, ''])) as ConditionText;
  if (initial?.when !== 'before-tool') return out;
  for (const key of CONDITION_KEYS) out[key] = toText(initial.if[key]);
  return out;
}

/**
 * Turns the text of the condition inputs into the `if` map of a rule.
 *
 * `tool`, `path` and `phase` take one value, or a list when the text holds a comma.
 * `role` and `role_not` always make a list. `command` and `phase_before` stay one
 * string. An empty input leaves its key out.
 *
 * Args:
 *     text::ConditionText
 *         The text of each input.
 *
 * Returns:
 *     Record<string, string | string[]>
 *         The `if` map.
 */
function buildCondition(text: ConditionText): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const key of CONDITION_KEYS) {
    const raw = text[key];
    const words = raw
      .split(',')
      .map((word) => word.trim())
      .filter((word) => word !== '');
    if (key === 'command') {
      if (raw !== '') out.command = raw;
    } else if (key === 'phase_before') {
      if (raw.trim() !== '') out.phase_before = raw.trim();
    } else if (words.length > 0) {
      out[key] = key === 'role' || key === 'role_not' || raw.includes(',') ? words : words[0];
    }
  }
  return out;
}

/**
 * Shows the add and edit form for one rule.
 *
 * Args:
 *     props::RuleFormProps
 *         The rule to edit (or null), the phase and role names, and the two handlers.
 *
 * Returns:
 *     JSX.Element
 *         The form. Its root has the class `rule-form`.
 */
export function RuleForm({ initial, phases, roles, onSave, onCancel }: RuleFormProps): JSX.Element {
  const uid = useId();
  const [id, setId] = useState(initial?.id ?? '');
  const [when, setWhen] = useState<string>(initial?.when ?? 'before-tool');
  const [then, setThen] = useState<string>(initial?.then ?? 'deny');
  const [strength, setStrength] = useState<string>(initial?.strength ?? 'wall');
  const [reason, setReason] = useState(initial?.reason ?? '');
  const [condition, setCondition] = useState<ConditionText>(() => initialConditionText(initial));
  const [errors, setErrors] = useState<string[]>([]);

  /**
   * Checks the rule and, when it is valid, hands it to `onSave`. The keys keep the
   * order of the file: id, when, if, then, reason, strength, then the extra keys.
   *
   * Args:
   *     event::FormEvent
   *         The submit event. Its default action stops.
   */
  function submit(event: FormEvent): void {
    event.preventDefault();
    const candidate = {
      id: id.trim(),
      when,
      if: when === 'before-tool' ? buildCondition(condition) : (initial?.if ?? {}),
      then,
      reason,
      strength,
      ...(initial?.locked === undefined ? {} : { locked: initial.locked }),
      ...(initial?.source === undefined ? {} : { source: initial.source }),
    };
    const result = RuleSchema.safeParse(candidate);
    if (!result.success) {
      setErrors(result.error.issues.map((issue) => (issue.path.length > 0 ? `${issue.path.join('.')}: ${issue.message}` : issue.message)));
      return;
    }
    setErrors([]);
    onSave(candidate as Rule);
  }

  /**
   * Makes a label and its control.
   *
   * Args:
   *     name::string
   *         The label text and the suffix of the control id.
   *     control::JSX.Element
   *         The input or select. It must use `${uid}-${name}` as its `id`.
   *
   * Returns:
   *     JSX.Element
   *         One row of the form.
   */
  function row(name: string, control: JSX.Element): JSX.Element {
    return (
      <div key={name} style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
        <label htmlFor={`${uid}-${name}`}>{name}</label>
        {control}
      </div>
    );
  }

  /**
   * Makes a select for one fixed list of choices.
   *
   * Args:
   *     name::string
   *         The label text.
   *     value::string
   *         The chosen value.
   *     choices::readonly string[]
   *         The values to offer.
   *     set::(value: string) => void
   *         Called with the new value.
   *
   * Returns:
   *     JSX.Element
   *         One row of the form.
   */
  function choice(name: string, value: string, choices: readonly string[], set: (value: string) => void): JSX.Element {
    return row(
      name,
      <select id={`${uid}-${name}`} value={value} onChange={(e) => set(e.target.value)}>
        {choices.map((c) => (
          <option key={c} value={c}>
            {c}
          </option>
        ))}
      </select>,
    );
  }

  return (
    <form
      className="rule-form select-text"
      onSubmit={submit}
      style={{
        border: '1px solid var(--nim-border)',
        borderRadius: 8,
        padding: 8,
        display: 'flex',
        flexDirection: 'column',
        gap: 6,
        color: 'var(--nim-text)',
      }}
    >
      {row('Id', <input id={`${uid}-Id`} type="text" value={id} onChange={(e) => setId(e.target.value)} />)}
      {choice('When', when, WHEN_CHOICES, setWhen)}
      {choice('Then', then, THEN_CHOICES, setThen)}
      {choice('Strength', strength, STRENGTH_CHOICES, setStrength)}
      {row('Reason', <input id={`${uid}-Reason`} type="text" value={reason} onChange={(e) => setReason(e.target.value)} />)}
      {when === 'before-tool' &&
        CONDITION_KEYS.map((key) =>
          row(
            key,
            <input
              id={`${uid}-${key}`}
              type="text"
              value={condition[key]}
              list={PHASE_KEYS.includes(key) ? `${uid}-phases` : ROLE_KEYS.includes(key) ? `${uid}-roles` : undefined}
              onChange={(e) => setCondition({ ...condition, [key]: e.target.value })}
            />,
          ),
        )}
      <datalist id={`${uid}-phases`}>
        {phases.map((name) => (
          <option key={name} value={name} />
        ))}
      </datalist>
      <datalist id={`${uid}-roles`}>
        {roles.map((name) => (
          <option key={name} value={name} />
        ))}
      </datalist>
      {errors.length > 0 && (
        <div className="rule-form-error" role="alert" style={{ color: 'var(--nim-error)' }}>
          {errors.map((message) => (
            <div key={message}>{message}</div>
          ))}
        </div>
      )}
      <div style={{ display: 'flex', gap: 8 }}>
        <button type="submit" className="rule-form-save">
          Save
        </button>
        <button type="button" className="rule-form-cancel" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}
