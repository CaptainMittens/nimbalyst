/**
 * The pure run sheet model: parse the `steps`, `findings` and `ship` fences
 * and the sheet around them, and roll them up for a progress summary. Shapes
 * are in `runSheetTypes.ts`.
 *
 * React-free and editor-free so Electron main can import it
 * (`@nimbalyst/runtime/core/runSheet`).
 *
 * Fence bodies are read with js-yaml's FAILSAFE schema, so every scalar comes
 * back as the string that was written: an unquoted gate time stays a string,
 * a commit id like `1234567` stays `1234567`, and step id `3.10` stays `3.10`.
 * Booleans and numbers are coerced here, only for the keys that hold them.
 * Parsers never throw; a body that cannot be read yields `{ ok: false }`.
 */

import yaml from 'js-yaml';
import { computeReadinessForItems, createTrackerCoreContext, DEPENDENCY_BLOCKER_KEY } from '@nimbalyst/tracker-core';
import { isMap, isNode, isScalar, isSeq, parseDocument, type YAMLMap } from 'yaml';

import {
  RUN_SHEET_UNRESOLVED_FINDING_STATES,
  type RunSheetDoc,
  type RunSheetFinding,
  type RunSheetFindingState,
  type RunSheetFindingsBlock,
  type RunSheetFrontmatter,
  type RunSheetGate,
  type RunSheetParse,
  type RunSheetQuestion,
  type RunSheetRollup,
  type RunSheetShipBlock,
  type RunSheetShipRepo,
  type RunSheetStep,
  type RunSheetStepChild,
  type RunSheetStepRollup,
  type RunSheetStepsBlock,
} from './runSheetTypes';

export const RUN_SHEET_STEPS_LANGUAGE = 'steps';
export const RUN_SHEET_FINDINGS_LANGUAGE = 'findings';
export const RUN_SHEET_SHIP_LANGUAGE = 'ship';

const FINDING_STATES: readonly RunSheetFindingState[] = ['open', 'accepted', 'fixed', 'verified', 'closed', 'wont-fix'];

// ---------------------------------------------------------------------------
// Scalar helpers
// ---------------------------------------------------------------------------

class FenceError extends Error {}

function load(body: string): unknown {
  try {
    return yaml.load(body, { schema: yaml.FAILSAFE_SCHEMA });
  } catch (error) {
    const reason = error instanceof Error ? error.message.split('\n')[0] : String(error);
    throw new FenceError(`The YAML could not be read: ${reason}`);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A scalar as text; null, empty and non-scalars are undefined. */
function text(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed === '' || trimmed === '~' || trimmed === 'null' ? undefined : trimmed;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return undefined;
}

function bool(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  const raw = text(value)?.toLowerCase();
  return raw === 'true' || raw === 'yes' || raw === 'y' || raw === 'on' || raw === 'x' || raw === 'done';
}

function int(value: unknown): number | undefined {
  const raw = text(value);
  if (raw === undefined || !/^-?\d+$/.test(raw)) return undefined;
  return Number.parseInt(raw, 10);
}

function textList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(text).filter((entry): entry is string => entry !== undefined);
  const single = text(value);
  return single === undefined ? [] : [single];
}

function list(value: unknown, where: string): unknown[] {
  if (value === undefined || value === null || value === '') return [];
  if (!Array.isArray(value)) throw new FenceError(`${where} must be a list.`);
  return value;
}

function guard<T>(read: () => T): RunSheetParse<T> {
  try {
    return { ok: true, value: read() };
  } catch (error) {
    if (error instanceof FenceError) return { ok: false, error: error.message };
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

// ---------------------------------------------------------------------------
// Fence parsers
// ---------------------------------------------------------------------------

function readChild(raw: unknown, where: string): RunSheetStepChild {
  if (isRecord(raw)) return { title: text(raw.title) ?? '', done: bool(raw.done) };
  const title = text(raw);
  if (title !== undefined) return { title, done: false };
  throw new FenceError(`${where} must be a title or a mapping with title and done.`);
}

function readStep(raw: unknown, index: number): RunSheetStep {
  if (!isRecord(raw)) throw new FenceError(`Item ${index + 1} must be a mapping with id and title.`);
  const id = text(raw.id);
  if (id === undefined) throw new FenceError(`Item ${index + 1} has no id.`);
  const step: RunSheetStep = { id, title: text(raw.title) ?? '' };
  if (raw.dependsOn !== undefined) {
    const refs = Array.isArray(raw.dependsOn) ? raw.dependsOn : [raw.dependsOn];
    if (refs.some(ref => !text(ref))) throw new FenceError(`Step ${id} dependsOn must contain step IDs.`);
    step.dependsOn = [...new Set(textList(refs))];
  }
  const owner = text(raw.owner);
  if (owner !== undefined) step.owner = owner;
  if (raw.collaborators !== undefined) {
    if (!Array.isArray(raw.collaborators) || raw.collaborators.some(id => !text(id))) {
      throw new FenceError(`Step ${id} collaborators must be a list of session IDs.`);
    }
    const others = [...new Set(textList(raw.collaborators))].filter(id => id !== owner);
    if (others.length && !owner) throw new FenceError(`Step ${id} needs an owner before adding collaborators.`);
    if (others.length) step.collaborators = others;
  }
  const stage = text(raw.stage);
  if (stage !== undefined) step.stage = stage;
  const progress = int(raw.progress);
  if (progress !== undefined && progress >= 0 && progress <= 100) step.progress = progress;
  const evidence = text(raw.evidence);
  if (evidence !== undefined) step.evidence = evidence;
  if (raw.files !== undefined) step.files = textList(raw.files);
  if (raw.steps !== undefined) {
    step.steps = list(raw.steps, `Step ${id} steps`).map((child, childIndex) =>
      readChild(child, `Step ${id} child ${childIndex + 1}`),
    );
  }
  return step;
}

export function parseStepsFence(body: string): RunSheetParse<RunSheetStepsBlock> {
  return guard(() => {
    const loaded = load(body);
    if (!isRecord(loaded)) throw new FenceError('A steps block is a mapping with stages and items.');
    const stages = textList(loaded.stages);
    if (stages.length === 0) throw new FenceError('stages is missing or empty.');
    const block: RunSheetStepsBlock = {
      stages,
      items: list(loaded.items, 'items').map(readStep),
    };
    const acceptedAt = text(loaded.acceptedAt);
    if (acceptedAt !== undefined) {
      if (!stages.includes(acceptedAt)) throw new FenceError(`acceptedAt "${acceptedAt}" is not one of the stages.`);
      block.acceptedAt = acceptedAt;
    }
    return block;
  });
}

function readFinding(raw: unknown, index: number): RunSheetFinding {
  if (!isRecord(raw)) throw new FenceError(`Finding ${index + 1} must be a mapping with id, state and text.`);
  const id = text(raw.id);
  if (id === undefined) throw new FenceError(`Finding ${index + 1} has no id.`);
  const stateText = text(raw.state) ?? 'open';
  const state = FINDING_STATES.find((candidate) => candidate === stateText.toLowerCase());
  if (!state) throw new FenceError(`Finding ${id} has state "${stateText}"; use one of ${FINDING_STATES.join(', ')}.`);
  const finding: RunSheetFinding = { id, state, text: text(raw.text) ?? '' };
  const round = int(raw.round);
  if (round !== undefined) finding.round = round;
  const step = text(raw.step);
  if (step !== undefined) finding.step = step;
  const severity = text(raw.severity);
  if (severity !== undefined) finding.severity = severity;
  const by = text(raw.by);
  if (by !== undefined) finding.by = by;
  const reason = text(raw.reason);
  if (reason !== undefined) finding.reason = reason;
  return finding;
}

export function parseFindingsFence(body: string): RunSheetParse<RunSheetFindingsBlock> {
  return guard(() => {
    const loaded = load(body);
    // An empty body is an empty review, not an error.
    if (loaded === undefined || loaded === null || loaded === '') return { items: [] };
    if (!isRecord(loaded)) throw new FenceError('A findings block is a mapping with items.');
    const block: RunSheetFindingsBlock = { items: list(loaded.items, 'items').map(readFinding) };
    const reviewer = text(loaded.reviewer);
    if (reviewer !== undefined) block.reviewer = reviewer;
    return block;
  });
}

function readGate(raw: unknown, repo: string): RunSheetGate | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isRecord(raw)) {
    const result = text(raw);
    return result === undefined ? undefined : { result };
  }
  const result = text(raw.result);
  if (result === undefined) throw new FenceError(`The gate for ${repo} has no result.`);
  const gate: RunSheetGate = { result };
  if (text(raw.step)) gate.step = text(raw.step);
  const at = text(raw.at);
  if (at !== undefined) gate.at = at;
  const summary = text(raw.summary);
  if (summary !== undefined) gate.summary = summary;
  const log = text(raw.log);
  if (log !== undefined) gate.log = log;
  return gate;
}

function readRepo(raw: unknown, index: number): RunSheetShipRepo {
  if (!isRecord(raw)) throw new FenceError(`Repository ${index + 1} must be a mapping with repo.`);
  const repo = text(raw.repo);
  if (repo === undefined) throw new FenceError(`Repository ${index + 1} has no repo name.`);
  const entry: RunSheetShipRepo = { repo };
  const gate = readGate(raw.gate, repo);
  if (gate) entry.gate = gate;
  const commit = text(raw.commit);
  if (commit !== undefined) entry.commit = commit;
  const deploy = text(raw.deploy);
  if (deploy !== undefined) entry.deploy = deploy;
  return entry;
}

/** The body is a mapping with `repos:`; a bare list of repositories is read the same way. */
export function parseShipFence(body: string): RunSheetParse<RunSheetShipBlock> {
  return guard(() => {
    const loaded = load(body);
    if (loaded === undefined || loaded === null || loaded === '') return { repos: [] };
    const repos = Array.isArray(loaded) ? loaded : isRecord(loaded) ? list(loaded.repos, 'repos') : null;
    if (!repos) throw new FenceError('A ship block is a mapping with repos.');
    return { repos: repos.map(readRepo) };
  });
}

// ---------------------------------------------------------------------------
// Whole sheet
// ---------------------------------------------------------------------------

/** One fenced block, with where its body sits in the file. */
export interface MarkdownFence {
  /** The info string's first word, lowercased (`steps`, `decision`, ...). */
  language: string;
  /** The body lines joined with `\n` (a CRLF file's `\r` removed). */
  body: string;
  /** 0-based line of the opening fence. */
  openLine: number;
  /** 0-based line of the body's first line (the line after the opener). */
  bodyStartLine: number;
  /**
   * 0-based line just past the body: the closing fence's line, or the line
   * count when the fence is never closed. The body is lines
   * `[bodyStartLine, bodyEndLine)`.
   */
  bodyEndLine: number;
  /** 0-based line of the closing fence; null when the fence runs to the end of the file. */
  closeLine: number | null;
}

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})\s*([^\s`]*)/;

/**
 * Splits lines into fenced blocks and the prose lines outside them, starting
 * at line `from`. Backtick and tilde fences of three or more characters; a
 * fence closes on a line of the same character at least as long as the opener.
 */
function scanLines(lines: string[], from: number): { fences: MarkdownFence[]; prose: Array<string | null> } {
  const fences: MarkdownFence[] = [];
  // Each line from `from`, or null where it sits inside a fence.
  const prose: Array<string | null> = [];
  let index = from;
  while (index < lines.length) {
    const open = FENCE_OPEN.exec(lines[index]);
    if (!open) {
      prose.push(lines[index]);
      index += 1;
      continue;
    }
    const marker = open[1];
    const closer = new RegExp(`^ {0,3}${marker[0] === '`' ? '`' : '~'}{${marker.length},}\\s*$`);
    const openLine = index;
    const body: string[] = [];
    prose.push(null);
    index += 1;
    while (index < lines.length && !closer.test(lines[index])) {
      body.push(lines[index]);
      prose.push(null);
      index += 1;
    }
    const bodyEndLine = index;
    let closeLine: number | null = null;
    if (index < lines.length) {
      closeLine = index;
      prose.push(null);
      index += 1;
    }
    fences.push({ language: open[2].toLowerCase(), body: body.join('\n'), openLine, bodyStartLine: openLine + 1, bodyEndLine, closeLine });
  }
  return { fences, prose };
}

/** Lines of the file and the first line after its frontmatter (0 when there is none). */
function splitAfterFrontmatter(markdown: string): { lines: string[]; from: number; rest: string; data: Record<string, unknown> | null } {
  const text = markdown.replace(/^\uFEFF/, '');
  const lines = text.split(/\r?\n/);
  const { data, rest, matched } = readFrontmatter(text);
  const from = matched ? (rest === '' ? lines.length : lines.length - rest.split(/\r?\n/).length) : 0;
  return { lines, from, rest, data };
}

/**
 * Every fenced block in a markdown file, after its frontmatter, with 0-based
 * line spans into `markdown.split(/\r?\n/)`. The scanner `parseRunSheet`
 * uses, exported so a writer can replace exactly one fence's body lines.
 */
export function scanMarkdownFences(markdown: string): MarkdownFence[] {
  const { lines, from } = splitAfterFrontmatter(markdown);
  return scanLines(lines, from).fences;
}

/**
 * The file's lines (split on `\n`, so a CRLF line keeps its `\r`), the first
 * line after the frontmatter, and which lines sit inside a fence. For a writer
 * that must find a heading outside code blocks.
 */
export function scanMarkdownProse(markdown: string): { lines: string[]; from: number; inFence: boolean[] } {
  const { lines, from } = splitAfterFrontmatter(markdown);
  const inFence = lines.map(() => false);
  for (const fence of scanLines(lines, from).fences) {
    const last = fence.closeLine ?? fence.bodyEndLine - 1;
    for (let line = fence.openLine; line <= last; line += 1) inFence[line] = true;
  }
  return { lines: markdown.split('\n'), from, inFence };
}

function readFrontmatter(markdown: string): { data: Record<string, unknown> | null; rest: string; matched: boolean } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(markdown);
  if (!match) return { data: null, rest: markdown, matched: false };
  let data: Record<string, unknown> | null = null;
  try {
    const loaded = yaml.load(match[1], { schema: yaml.FAILSAFE_SCHEMA });
    data = isRecord(loaded) ? loaded : null;
  } catch {
    data = null;
  }
  return { data, rest: markdown.slice(match[0].length), matched: true };
}

function readQuestion(body: string): RunSheetQuestion | null {
  let loaded: unknown;
  try {
    loaded = yaml.load(body, { schema: yaml.FAILSAFE_SCHEMA });
  } catch {
    return null;
  }
  if (!isRecord(loaded)) return null;
  const question: RunSheetQuestion = { ask: text(loaded.ask) ?? '', sealed: text(loaded.resolved) !== undefined || Array.isArray(loaded.resolved) };
  const id = text(loaded.id);
  if (id !== undefined) question.id = id;
  return question;
}

export function parseRunSheet(markdown: string): RunSheetDoc {
  const { lines, from, data } = splitAfterFrontmatter(markdown);
  const runSheetRaw = data && 'runSheet' in data ? data.runSheet : undefined;
  const isRunSheet = !!data && 'runSheet' in data;
  const fm = isRecord(runSheetRaw) ? runSheetRaw : {};
  const frontmatter: RunSheetFrontmatter = { allowed: textList(fm.allowed), ask: textList(fm.ask) };
  const tracker = text(fm.tracker);
  if (tracker !== undefined) frontmatter.tracker = tracker;
  const plan = text(fm.plan);
  if (plan !== undefined) frontmatter.plan = plan;

  const doc: RunSheetDoc = { isRunSheet, frontmatter, steps: [], findings: [], ship: [], questions: [], errors: [] };
  const { fences, prose } = scanLines(lines, from);

  const h1 = prose.findIndex((line) => line !== null && /^ {0,3}#\s+\S/.test(line));
  if (h1 >= 0) {
    doc.title = (prose[h1] as string).replace(/^ {0,3}#\s+/, '').replace(/\s+#+\s*$/, '').trim();
    let cursor = h1 + 1;
    while (cursor < prose.length && prose[cursor] !== null && (prose[cursor] as string).trim() === '') cursor += 1;
    const paragraph: string[] = [];
    while (cursor < prose.length) {
      const line = prose[cursor];
      if (line === null || line.trim() === '' || /^ {0,3}(#{1,6}\s|[-*+]\s|\d+[.)]\s|>|\|)/.test(line)) break;
      paragraph.push(line.trim());
      cursor += 1;
    }
    if (paragraph.length > 0) doc.goal = paragraph.join(' ');
  }

  for (const fence of fences) {
    if (fence.language === RUN_SHEET_STEPS_LANGUAGE) {
      const parsed = parseStepsFence(fence.body);
      if (parsed.ok) doc.steps.push(parsed.value);
      else doc.errors.push({ block: 'steps', message: parsed.error });
    } else if (fence.language === RUN_SHEET_FINDINGS_LANGUAGE) {
      const parsed = parseFindingsFence(fence.body);
      if (parsed.ok) doc.findings.push(parsed.value);
      else doc.errors.push({ block: 'findings', message: parsed.error });
    } else if (fence.language === RUN_SHEET_SHIP_LANGUAGE) {
      const parsed = parseShipFence(fence.body);
      if (parsed.ok) doc.ship.push(parsed.value);
      else doc.errors.push({ block: 'ship', message: parsed.error });
    } else if (fence.language === 'decision') {
      const question = readQuestion(fence.body);
      if (question) doc.questions.push(question);
    }
  }
  return doc;
}

// ---------------------------------------------------------------------------
// Rollup
// ---------------------------------------------------------------------------

/** Number of stages a step reached: 0 when its stage is absent, `planned`, or not a stage name. */
export function stagesReached(block: RunSheetStepsBlock, step: RunSheetStep): number {
  return step.stage === undefined ? 0 : block.stages.indexOf(step.stage) + 1;
}

/** Index of the stage that counts as accepted. */
export function acceptedStageIndex(block: RunSheetStepsBlock): number {
  const index = block.acceptedAt === undefined ? -1 : block.stages.indexOf(block.acceptedAt);
  return index >= 0 ? index : block.stages.length - 1;
}

export function isUnresolvedFinding(finding: RunSheetFinding): boolean {
  return RUN_SHEET_UNRESOLVED_FINDING_STATES.includes(finding.state);
}

/** Keep the checklist and the document header in agreement, including for sheets with custom gates. */
export function rollupRunSheetStep(block: RunSheetStepsBlock, step: RunSheetStep, inFixRound: boolean): RunSheetStepRollup {
  const reached = stagesReached(block, step);
  const blocked = step.stage === 'blocked';
  const acceptedIndex = acceptedStageIndex(block);
  // A full estimate can finish a simple checklist, but cannot certify a project-specific stage.
  const simpleChecklist = block.stages.length === 2 && block.stages[0] === 'started' && block.stages[1] === 'done';
  const complete = reached > acceptedIndex || (simpleChecklist && step.progress === 100);
  const rollup: RunSheetStepRollup = {
    id: step.id,
    title: step.title,
    reached,
    stageCount: block.stages.length,
    accepted: complete && !blocked && !inFixRound,
    blocked,
    inFixRound,
  };
  if (step.owner !== undefined) rollup.owner = step.owner;
  if (!complete && !blocked && !inFixRound && step.progress && step.progress < 100) rollup.progress = step.progress;
  return rollup;
}

export function rollupRunSheet(doc: RunSheetDoc): RunSheetRollup {
  const findings = doc.findings.flatMap((block) => block.items);
  const fixRound = new Set(findings.filter((finding) => isUnresolvedFinding(finding) && finding.step !== undefined).map((finding) => finding.step as string));

  const steps = doc.steps.flatMap((block) =>
    block.items.map((step) => rollupRunSheetStep(block, step, fixRound.has(step.id))),
  );

  const rounds = new Map<number, number>();
  for (const finding of findings) {
    if (finding.round !== undefined) rounds.set(finding.round, (rounds.get(finding.round) ?? 0) + 1);
  }
  const unresolvedFindings = findings.filter(isUnresolvedFinding).length;

  return {
    steps,
    totalSteps: steps.length,
    acceptedSteps: steps.filter((step) => step.accepted).length,
    fixRoundSteps: steps.filter((step) => step.inFixRound).length,
    openQuestions: doc.questions.filter((question) => !question.sealed).length,
    decidedQuestions: doc.questions.filter((question) => question.sealed).length,
    findingsByRound: [...rounds.entries()].sort(([a], [b]) => a - b).map(([round, count]) => ({ round, count })),
    unresolvedFindings,
    resolvedFindings: findings.length - unresolvedFindings,
  };
}

// ---------------------------------------------------------------------------
// Task dependencies
// ---------------------------------------------------------------------------

const sheetContext = createTrackerCoreContext(type => ({
  type,
  fields: [
    { name: 'dependsOn', type: 'relationship', relationshipTypeKey: DEPENDENCY_BLOCKER_KEY },
    { name: 'status', type: 'select', options: [{ value: 'done', category: 'done' }, { value: 'open', category: 'started' }] },
  ],
}));

/** A task belongs to one sheet. Never resolve an ID in another coordinator's plan. */
export function runSheetDependencies(doc: RunSheetDoc, rollup = rollupRunSheet(doc)) {
  const counts = new Map<string, number>();
  const failures = new Map<string, string[]>();
  for (const { repo, gate } of doc.ship.flatMap(block => block.repos)) {
    if (gate?.step && gate.result === 'red') {
      const messages = failures.get(gate.step) ?? [];
      messages.push(`Failed check · ${repo} · ${gate.summary || 'See the run sheet'}`);
      failures.set(gate.step, messages);
    }
  }
  const tasks = doc.steps.flatMap(block => block.items.map(step => ({ step, block }))).map(({ step, block }, index) => {
    counts.set(step.id, (counts.get(step.id) ?? 0) + 1);
    const state = rollup.steps[index];
    const issues = [...(failures.get(step.id) ?? [])];
    if (state.blocked) issues.push(step.evidence || 'Marked blocked');
    if (state.inFixRound) issues.push('Unresolved review finding');
    return { step, block, issues, accepted: state.accepted && !issues.length };
  });
  // Omit ambiguous IDs so tracker-core reports them as unresolved rather
  // than silently selecting whichever block happened to be parsed last.
  const graph = computeReadinessForItems(sheetContext, tasks.filter(t => counts.get(t.step.id) === 1), {
    getId: t => t.step.id,
    getType: () => 'step',
    getStatus: t => t.accepted ? 'done' : 'open',
    getTitle: t => t.step.title,
    getFieldValue: t => t.step.dependsOn,
    getReference: t => ({ ref: t.step.id, refStatus: 'local' }),
  });
  const accepted = new Set<string>();
  for (const task of tasks) {
    const result = graph.get(task.step.id);
    if (counts.get(task.step.id)! > 1) task.issues.push('Duplicate step ID · ' + task.step.id);
    if (result?.inCycle) task.issues.push('Dependency cycle');
    if (result?.unresolvedBlockerIds.length) {
      task.issues.push('Missing or ambiguous prerequisite · ' + result.unresolvedBlockerIds.join(', '));
    }
    if (task.issues.length) task.accepted = false;
    if (task.accepted) accepted.add(task.step.id);
  }
  return tasks.map(task => {
    // Preserve declared order and apply invalid references discovered by the graph.
    const waiting = task.accepted ? [] : (task.step.dependsOn ?? []).filter(id => counts.get(id) === 1 && !accepted.has(id));
    const state = task.issues.length ? 'Blocked' : waiting.length ? 'Waiting' : task.accepted ? 'Accepted' : task.step.stage || 'Planned';
    const { stages } = task.block;
    const estimatedDone = task.step.progress === 100 && stages.length === 2 && stages[0] === 'started' && stages[1] === 'done';
    const stage = estimatedDone && task.accepted ? 'done' :
      task.step.stage && stages.includes(task.step.stage) ? task.step.stage : null;
    const acceptedAt = stages[acceptedStageIndex(task.block)];
    const moveLock = task.issues[0] || (waiting.length ? 'Waiting for prerequisites' :
      doc.errors.length ? 'Fix the incomplete run sheet first' :
      new Set(stages).size !== stages.length || stages.includes('blocked') ? 'Ambiguous stage names' :
      !stage && task.step.stage && task.step.stage !== 'planned' ? 'Unrecognized stage' :
      estimatedDone ? 'The 100% estimate controls completion' : undefined);
    return { ...task, waiting, state, stage, acceptedAt, moveLock };
  });
}

// ---------------------------------------------------------------------------
// Stable comparison
// ---------------------------------------------------------------------------

/** Stable JSON: object keys sorted, so key order in the fence does not count as a change. */
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .filter((key) => value[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${stable(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

// ---------------------------------------------------------------------------
// Locate fields with the YAML parser. Only splice the requested scalars so
// comments, quoting, unknown fields and the rest of the fence survive a click.
interface Edit { start: number; end: number; text: string }

function yamlScalar(value: string, flow: boolean): string {
  const plain = flow ? /^[A-Za-z0-9][\w .'()/-]*$/ : /^[A-Za-z0-9][\w .,'()/-]*$/;
  return plain.test(value) && !/\s$/.test(value) ? value : JSON.stringify(value);
}

function beforeNewline(body: string, at: number): number {
  if (body[at - 1] !== '\n') return at;
  return at - (body[at - 2] === '\r' ? 2 : 1);
}

function editFields(body: string, node: unknown, fields: Record<string, string | string[] | undefined>): Edit[] | null {
  if (!isMap(node) || !node.range || node.anchor || node.tag) return null;
  const [start, end] = node.range;
  const flow = !!node.flow;
  const edits: Edit[] = [];
  const missing: string[] = [];
  const newline = body.includes('\r\n') ? '\r\n' : '\n';
  const indent = start - body.lastIndexOf('\n', start - 1) - 1;
  let insertAt = end;
  for (const [name, next] of Object.entries(fields)) {
    const replacement = Array.isArray(next) ? JSON.stringify(next) : next === undefined ? undefined : yamlScalar(next, flow);
    const index = node.items.findIndex(({ key }) => isScalar(key) && key.value === name);
    if (index < 0) {
      if (replacement !== undefined) missing.push(name + ': ' + replacement);
      continue;
    }
    const { key, value } = node.items[index];
    // Replace only the sequence itself. Never discard inline notes, tags or anchors.
    if (Array.isArray(next)) {
      if (!isSeq(value) || !value.range || value.tag || value.anchor ||
          value.items.some(item => !isScalar(item) || item.anchor || item.tag)) return null;
      const [from, end] = value.range;
      const to = beforeNewline(body, end);
      if (body.slice(from, to).includes('#')) return null;
      edits.push({ start: from, end: to, text: JSON.stringify(next) });
      continue;
    }
    if (!isScalar(key) || !key.range || !isScalar(value) || !value.range || value.anchor || value.tag) return null;
    const [from, to, after] = value.range;
    if (from === to || body.slice(from, to).includes('\n') || value.type?.startsWith('BLOCK_')) return null;
    if (!flow && body.slice(key.range[1], from).includes('\n')) return null;
    if (!flow && (name === 'state' || name === 'done')) insertAt = after;
    if (replacement !== undefined) {
      edits.push({ start: from, end: to, text: replacement });
      continue;
    }
    // Removing a reason must never swallow a neighbouring field or a comment.
    let left = key.range[0];
    let right = to;
    if (flow) {
      const prev = node.items[index - 1]?.value;
      const following = node.items[index + 1]?.key;
      if (isNode(prev) && prev.range) left = prev.range[1];
      else if (isNode(following) && following.range) right = following.range[0];
      else return null;
    } else {
      left = body.lastIndexOf('\n', left - 1) + 1;
      if (body.slice(left, key.range[0]).trim()) return null;
      right = after;
      if (right === body.length && !body.endsWith('\n')) left = beforeNewline(body, left);
    }
    if (body.slice(left, from).includes('#') || body.slice(to, right).includes('#')) return null;
    edits.push({ start: left, end: right, text: '' });
  }
  if (missing.length) {
    if (flow) {
      const last = node.items.at(-1)?.value;
      if (!isNode(last) || !last.range) return null;
      const at = last.range[1];
      edits.push({ start: at, end: at, text: ', ' + missing.join(', ') });
    } else {
      const at = beforeNewline(body, insertAt);
      const prefix = newline + ' '.repeat(indent);
      edits.push({ start: at, end: at, text: prefix + missing.join(prefix) });
    }
  }
  return edits;
}

export interface FindingStateChange {
  state: RunSheetFindingState;
  /** Set when given; left as written otherwise. */
  by?: string;
  /** Written as one line; removed when absent. */
  reason?: string;
}

/** One source parse per rendered block, even for long lists of controls. */
export function runSheetEditTargets(body: string) {
  const doc = parseDocument(body, { schema: 'failsafe' });
  const items = doc.get('items', true);
  const rows = new Map<string, YAMLMap | null>();
  if (!doc.errors.length && isSeq(items) && !items.anchor) {
    for (const item of items.items) {
      if (!isMap(item)) continue;
      const id = text(item.get('id'));
      if (id) rows.set(id, item.anchor || rows.has(id) ? null : item);
    }
  }
  return {
    assignments(id: string, owner: string, collaborators: string[]): Edit[] | null {
      const row = rows.get(id);
      if (!row) return null;
      return editFields(body, row, {
        ...(text(row.get('owner')) !== owner ? { owner } : {}),
        ...(collaborators.length || row.has('collaborators') ? { collaborators } : {}),
      });
    },
    stage(id: string, next: string | null): Edit[] | null {
      return editFields(body, rows.get(id), { stage: next ?? undefined });
    },
    child(id: string, childIndex: number, done: boolean): Edit[] | null {
      const steps = rows.get(id)?.get('steps', true);
      if (!isSeq(steps) || steps.anchor) return null;
      const child = steps.items[childIndex];
      if (!isScalar(child)) return editFields(body, child, { done: String(done) });
      if (!child.range || child.anchor || child.tag || child.type?.startsWith('BLOCK_')) return null;
      const [start, end] = child.range;
      if (body.slice(start, end).includes('\n')) return null;
      return [{ start, end, text: '{ title: ' + JSON.stringify(child.value) + ', done: ' + done + ' }' }];
    },
    finding(id: string, change: FindingStateChange): Edit[] | null {
      return editFields(body, rows.get(id), {
        state: change.state,
        ...(change.by === undefined ? {} : { by: change.by }),
        reason: change.reason,
      });
    },
  };
}

function applyEdits(body: string, edits: Edit[]): string {
  for (const { start, end, text } of edits.sort((a, b) => b.start - a.start || b.end - a.end)) {
    body = body.slice(0, start) + text + body.slice(end);
  }
  return body;
}

/** Change only one unambiguous stage, leaving the rest of the coordinator's document intact. */
export function moveRunSheetStep(markdown: string, stepId: string, stage: string | null): string | null {
  return editRunSheetStep(markdown, stepId, (task, targets) => {
    if (task.moveLock || task.stage === stage || (stage !== null && !task.block.stages.includes(stage))) return null;
    if (stage === null) delete task.step.stage;
    else task.step.stage = stage;
    return targets.stage(stepId, stage);
  });
}

/** The first session owns the step. Assignment can change even while a prerequisite is pending. */
export function assignRunSheetStep(markdown: string, stepId: string, sessions: string[]): string | null {
  if (!sessions.length || sessions.some(id => !id || text(id) !== id) || new Set(sessions).size !== sessions.length) return null;
  return editRunSheetStep(markdown, stepId, ({ step }, targets) => {
    const [owner, ...others] = sessions;
    if (owner === step.owner && stable(others) === stable(step.collaborators ?? [])) return null;
    step.owner = owner;
    if (others.length) step.collaborators = others;
    else delete step.collaborators;
    return targets.assignments(stepId, owner, others);
  });
}

function editRunSheetStep(markdown: string, stepId: string, update: (
  task: ReturnType<typeof runSheetDependencies>[number], targets: ReturnType<typeof runSheetEditTargets>
) => Edit[] | null): string | null {
  const doc = parseRunSheet(markdown);
  if (!doc.isRunSheet || doc.errors.length) return null;
  const matches = runSheetDependencies(doc).filter(item => item.step.id === stepId);
  if (matches.length !== 1) return null;
  const task = matches[0];
  const blocks = scanMarkdownFences(markdown).filter(fence => fence.language === RUN_SHEET_STEPS_LANGUAGE);
  const fence = blocks[doc.steps.indexOf(task.block)];
  if (!fence || fence.closeLine === null) return null;

  // Take the raw lines, including CRLF where present. The scanner normalizes its body.
  const lines = markdown.split('\n');
  const body = lines.slice(fence.bodyStartLine, fence.bodyEndLine).join('\n') + '\n';
  const edits = update(task, runSheetEditTargets(body));
  if (!edits) return null;
  const changed = applyEdits(body, edits);
  const prefix = lines.slice(0, fence.bodyStartLine).join('\n') + '\n';
  const result = prefix + changed + lines.slice(fence.bodyEndLine).join('\n');
  // Compare the complete parsed sheet, including neighboring steps, gates and findings.
  return stable(parseRunSheet(result)) === stable(doc) ? result : null;
}

/** One task of a saved workflow, with the handoff settings the builder keeps beside it. */
export interface RunSheetWorkflowItem {
  id: string;
  title: string;
  owner?: string;
  dependsOn: string[];
  mode: 'continue' | 'review';
  note: string;
  automatic: boolean;
}

function onlyStepsFence(markdown: string): MarkdownFence | null {
  const fences = scanMarkdownFences(markdown).filter((fence) => fence.language === RUN_SHEET_STEPS_LANGUAGE);
  return fences.length === 1 && fences[0].closeLine !== null ? fences[0] : null;
}

function readHandoff(value: unknown): Pick<RunSheetWorkflowItem, 'mode' | 'note' | 'automatic'> {
  const handoff = isRecord(value) ? value : {};
  return {
    mode: text(handoff.mode) === 'review' ? 'review' : 'continue',
    note: typeof handoff.note === 'string' ? handoff.note : '',
    automatic: bool(handoff.automatic),
  };
}

/** Read a sheet as one editable workflow. Null when it has errors or more than one steps block. */
export function readRunSheetWorkflow(
  markdown: string,
): { title: string; items: RunSheetWorkflowItem[]; layout?: unknown } | null {
  const doc = parseRunSheet(markdown);
  const fence = onlyStepsFence(markdown);
  if (!doc.isRunSheet || doc.errors.length || !fence) return null;
  const raw = load(fence.body) as { items?: Record<string, unknown>[]; layout?: unknown };
  const items = doc.steps[0].items.map((step, index): RunSheetWorkflowItem => {
    return {
      id: step.id,
      title: step.title || step.id,
      ...(step.owner ? { owner: step.owner } : {}),
      dependsOn: step.dependsOn ?? [],
      ...readHandoff(raw.items?.[index].handoff),
    };
  });
  if (!items.length || new Set(items.map((item) => item.id)).size !== items.length) return null;
  return { title: doc.title ?? '', items, ...(raw.layout === undefined ? {} : { layout: raw.layout }) };
}

/**
 * Save builder edits into an existing sheet. Prose, comments, checklists and
 * fields the builder does not know stay as written. Null when the result would
 * not read back as the requested workflow.
 */
export function writeRunSheetWorkflow(
  markdown: string,
  workflow: { title: string; items: RunSheetWorkflowItem[]; layout?: unknown },
): string | null {
  const fence = onlyStepsFence(markdown);
  if (!readRunSheetWorkflow(markdown) || !fence) return null;
  const newline = markdown.includes('\r\n') ? '\r\n' : '\n';
  const doc = parseDocument(fence.body, { schema: 'failsafe' });
  const rows = doc.get('items', true);
  if (doc.errors.length || !isSeq(rows)) return null;
  const existing = new Map(rows.items.flatMap((row) => (isMap(row) ? [[text(row.get('id')), row] as const] : [])));
  rows.items = workflow.items.map((item) => {
    const row = existing.get(item.id) ?? (doc.createNode({ id: item.id }) as YAMLMap);
    const put = (name: string, value: unknown) => {
      if (value === undefined) row.delete(name);
      else if (stable(doc.createNode(value).toJSON()) !== stable((row.get(name, true) as { toJSON?(): unknown } | undefined)?.toJSON?.()))
        row.set(name, doc.createNode(value, { flow: name === 'dependsOn' }));
    };
    put('title', item.title);
    put('owner', item.owner);
    // An owner change drops helpers that the builder cannot show.
    if (!item.owner) row.delete('collaborators');
    put('dependsOn', item.dependsOn.length ? item.dependsOn : undefined);
    // Touch only the settings that changed, so other handoff fields stay.
    const before = readHandoff((row.get('handoff', true) as { toJSON?(): unknown } | undefined)?.toJSON?.());
    const change = (name: keyof typeof before, value: string | undefined) => {
      if (before[name] === item[name]) return;
      if (value === undefined) return void row.deleteIn(['handoff', name]);
      if (!isMap(row.get('handoff', true))) row.set('handoff', doc.createNode({}));
      const node = doc.createNode(value);
      // A block scalar cannot keep blank lines at the end of the fence.
      if (isScalar(node) && value !== value.trim()) node.type = 'QUOTE_DOUBLE';
      row.setIn(['handoff', name], node);
    };
    change('mode', item.mode === 'review' ? 'review' : undefined);
    change('note', item.note || undefined);
    change('automatic', item.automatic ? 'true' : undefined);
    const handoff = row.get('handoff', true);
    if (isMap(handoff) && !handoff.items.length) row.delete('handoff');
    return row;
  });
  if (workflow.layout === undefined) doc.delete('layout');
  else doc.set('layout', doc.createNode(JSON.parse(JSON.stringify(workflow.layout), (_key, value) => (typeof value === 'boolean' ? String(value) : value)), { flow: true }));

  const { lines, from, inFence } = scanMarkdownProse(markdown);
  const body = doc.toString({ lineWidth: 0 }).trimEnd().split('\n').join(newline);
  const eol = newline === '\r\n' ? '\r' : '';
  const heading = lines.findIndex((line, index) => index >= from && !inFence[index] && /^ {0,3}#\s+\S/.test(line));
  const title = '# ' + workflow.title + eol;
  const changed = [...lines];
  changed.splice(fence.bodyStartLine, fence.bodyEndLine - fence.bodyStartLine, body + eol);
  // The heading can sit after the steps block, so use its position in the changed list.
  const shift = heading > fence.bodyStartLine ? 1 - (fence.bodyEndLine - fence.bodyStartLine) : 0;
  if (heading >= 0) changed[heading + shift] = title;
  else changed.splice(from, 0, title, eol);
  const result = changed.join('\n');
  const saved = readRunSheetWorkflow(result);
  return saved && saved.title === workflow.title && stable(saved.items) === stable(workflow.items) ? result : null;
}

export function setStepChildDone(body: string, stepId: string, childIndex: number, done: boolean): string | null {
  const parsed = parseStepsFence(body);
  if (!parsed.ok) return null;
  const matches = parsed.value.items.filter((step) => step.id === stepId);
  if (matches.length !== 1) return null;
  const target = matches[0];
  if (!target?.steps || childIndex < 0 || childIndex >= target.steps.length) return null;
  if (target.steps[childIndex].done === done) return body;

  const edits = runSheetEditTargets(body).child(stepId, childIndex, done);
  if (!edits) return null;
  const result = applyEdits(body, edits);

  // The edit must change exactly that child's done and nothing else the parser reads.
  const check = parseStepsFence(result);
  if (!check.ok) return null;
  const expected = structuredClone(parsed.value);
  const expectedChild = expected.items.find((step) => step.id === stepId)?.steps?.[childIndex];
  if (!expectedChild) return null;
  expectedChild.done = done;
  return stable(check.value) === stable(expected) ? result : null;
}

// ---------------------------------------------------------------------------
// Finding state
export function setFindingState(body: string, findingId: string, change: FindingStateChange): string | null {
  if (!FINDING_STATES.includes(change.state)) return null;
  const parsed = parseFindingsFence(body);
  if (!parsed.ok) return null;
  const matches = parsed.value.items.filter((finding) => finding.id === findingId);
  if (matches.length !== 1) return null;
  const reason = change.reason?.replace(/\s+/g, ' ').trim() || undefined;
  const current = matches[0];
  if (current.state === change.state && (change.by === undefined || current.by === change.by) && current.reason === reason) return body;

  const edits = runSheetEditTargets(body).finding(findingId, { ...change, reason });
  if (!edits) return null;
  const result = applyEdits(body, edits);
  const check = parseFindingsFence(result);
  if (!check.ok) return null;
  const expected = structuredClone(parsed.value);
  const target = expected.items.find((finding) => finding.id === findingId) as RunSheetFinding;
  target.state = change.state;
  if (change.by !== undefined) target.by = change.by;
  if (reason !== undefined) target.reason = reason;
  else delete target.reason;
  return stable(check.value) === stable(expected) ? result : null;
}
