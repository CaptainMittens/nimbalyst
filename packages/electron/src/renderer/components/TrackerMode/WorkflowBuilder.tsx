import React, { useState, useRef } from 'react';
import { useSetAtom } from 'jotai';
import {
  AUTOMATION_CHANNEL,
  acceptedContext,
  handoffPrompt,
  planningContext,
  HANDOFF_LIMIT,
  type HandoffResult,
  type HandoffSession,
  type WorkflowStep,
} from '../../../shared/commandCenterHandoff';
import { readRunSheetWorkflow } from '@nimbalyst/runtime/core/runSheet';
import {
  layoutFromTasks,
  WORKFLOW_TASK_ID,
  workflowNodes,
  workflowConflict,
  type WorkflowLayout,
} from '../../../shared/visualWorkflow';
import { WorkflowRoute, type WorkflowCard } from './WorkflowRoute';
import { identity, matches } from './CommandCenterHandoff';
import { handoffRevisionAtom } from './useRestoreHandoffs';
import { sessionKey, type BoardSession, type BoardTask, type Project, type SavedWorkflow } from './commandCenterSessions';

import {
  RUN_SHEET_CHANNELS,
  type CreateWorkflowRequest,
  type MoveStepResult,
  type SaveWorkflowDraftRequest,
  type SaveWorkflowDraftResult,
  type WorkflowDraftFile,
} from '../../../shared/runSheet';

interface Props {
  active: boolean;
  onStartBlank?: () => void;
  projects: Project[];
  project: string;
  records: Map<string, BoardSession>;
  /** Saved workflows that no chat has started. */
  saved: SavedWorkflow[];
  select: (key: string, taskKey?: string) => void;
  refresh: () => void;
}
interface Entry {
  row: BoardSession;
  task: BoardTask;
}
interface Draft {
  session: HandoffSession;
  title: string;
  mode: 'continue' | 'review';
  note: string;
  automatic: boolean;
}
function choices(rows: BoardSession[]) {
  return rows
    .filter((row) => !row.meta.remoteHostDeviceId)
    .flatMap((row) =>
      row.tasks
        .filter(
          (t) =>
            !t.accepted &&
            !t.assignmentLock &&
            !t.issues.length &&
            t.step.stage !== 'blocked' &&
            (t.assignments.some((a) => a.id === row.meta.id) ||
              (!t.assignments.length && row.meta.id === t.coordinatorSessionId)),
        )
        .map((task) => ({ row, task })),
    );
}
function draft({ row, task }: Entry): Draft {
  return { session: identity(row), title: task.title, mode: 'continue', note: '', automatic: false };
}

const unassigned: HandoffSession = { id: '', title: 'Unassigned', provider: '', worktreeId: null };
interface Saved {
  draft: SavedWorkflow;
  items: NonNullable<ReturnType<typeof readRunSheetWorkflow>>['items'];
  layout: WorkflowLayout;
}
type Source = Entry | Saved | 'blank' | 'example' | 'starter';

/** Undefined when the file has steps or dependencies that the builder cannot show. */
function editable(draft: SavedWorkflow): Saved | undefined {
  const sheet = readRunSheetWorkflow(draft.markdown);
  const layout = sheet && layoutFromTasks(sheet.items, sheet.layout);
  if (!layout || sheet.items.length > 100 || sheet.items.some((item) => !WORKFLOW_TASK_ID.test(item.id)))
    return undefined;
  return { draft, items: sheet.items, layout };
}
function localSessions(records: Props['records'], path: string) {
  return [...records.values()].filter((r) => r.project.path === path && !r.meta.remoteHostDeviceId);
}
function newDraft(title: string, people: BoardSession[], from?: string): Draft {
  const row = people.find((p) => p.meta.id !== from);
  return { title, session: row ? identity(row) : unassigned, mode: 'continue', note: '', automatic: false };
}

function seed(source: Source, people: BoardSession[]) {
  const lane = (id: string, independent = false) => ({ tasks: [id], independent });
  if (typeof source !== 'string' && 'draft' in source) {
    const drafts = new Map(
      source.items.map(({ id, title, owner, mode, note, automatic }) => {
        const row = people.find((p) => p.meta.id === owner);
        // Keep an owner that is not an open local chat, so a save never drops it.
        const absent = owner ? { ...unassigned, id: owner, title: owner, provider: 'not a chat here' } : unassigned;
        return [id, { title, session: row ? identity(row) : absent, mode, note, automatic }];
      }),
    );
    return { layout: source.layout, drafts, name: source.draft.title, selected: source.layout[0][0].tasks[0] };
  }
  if (typeof source !== 'string') {
    const id = source.task.step.id;
    return {
      layout: [[lane(id)]],
      drafts: new Map([[id, draft(source)]]),
      name: source.task.sheetTitle,
      selected: id,
    };
  }
  const example = source === 'example';
  const names = example
    ? [
        'Build dashboard',
        'Review layout',
        'Check accessibility',
        'Write release notes',
        'Run tests',
        'Release sign-off',
      ]
    : source === 'starter'
    ? ['Build feature', 'Review work']
    : ['First task'];
  const layout = example
    ? [
        [lane('step-1')],
        [lane('step-2'), lane('step-3'), lane('step-4', true)],
        [lane('step-5')],
        [lane('step-6')],
      ]
    : names.map((_, i) => [lane('step-' + (i + 1))]);
  const drafts = new Map<string, Draft>();
  workflowNodes(layout).forEach(({ id, parents }, i) => {
    const from = drafts.get(parents[0])?.session.id;
    const d = newDraft(names[i], people, from);
    if (example && people[i] && people[i].meta.id !== from) d.session = identity(people[i]);
    if ((names.length > 1 && i === names.length - 1) || (example && (i === 1 || i === 2))) d.mode = 'review';
    if (example && i === 2)
      d.note =
        'Check keyboard order, focus indicators and text contrast on the dashboard. Report any blockers before QA starts.';
    drafts.set(id, d);
  });
  return {
    layout,
    drafts,
    name: example ? 'Dashboard release' : 'New workflow',
    selected: example ? 'step-3' : names.length > 1 ? 'step-2' : 'step-1',
  };
}

export function WorkflowBuilder(props: Props) {
  const [source, open] = useState<Source>(props.onStartBlank ? 'blank' : 'starter');
  const [revision, reset] = useState(0);
  const [opened, setOpened] = useState(false);
  React.useEffect(() => {
    if (props.active) setOpened(true);
  }, [props.active]);
  if (!props.active && !opened) return null;
  return (
    <section aria-label="Workflow builder" className="cc-workflow" hidden={!props.active}>
      {props.active && <WorkflowParticipants {...props} />}
      <Editor
        key={revision}
        {...props}
        source={source}
        replace={(next) => {
          open(next);
          reset((n) => n + 1);
        }}
      />
    </section>
  );
}

function WorkflowParticipants({ records, project, select }: Props) {
  const groups = new Map<BoardSession, BoardSession[]>();
  for (const row of records.values()) {
    const id = row.meta.workflowCoordinatorSessionId;
    if (!id || row.meta.remoteHostDeviceId || (project && row.project.path !== project)) continue;
    const coordinator = records.get(sessionKey(row.project.path, id));
    if (!coordinator?.coordinatedWorkflowTitle) continue;
    const members = groups.get(coordinator) ?? [];
    members.push(row);
    groups.set(coordinator, members);
  }
  if (!groups.size) return null;
  return (
    <section className="cc-workflow-participants cc-board" aria-label="Workflow participants">
      <h3>Workflow participants</h3>
      {Array.from(groups, ([coordinator, members]) => (
        <div className="cc-line" key={coordinator.key}>
          <strong>{coordinator.coordinatedWorkflowTitle}</strong>
          <small>{coordinator.project.name} · {coordinator.meta.title}</small>
          {members.map(row => (
            <button key={row.key} onClick={() => select(row.key)}>{row.meta.title} · {row.meta.provider}</button>
          ))}
        </div>
      ))}
    </section>
  );
}

function Editor({
  source,
  replace,
  onStartBlank,
  projects,
  project,
  records,
  saved,
  select,
  refresh,
}: Props & { source: Source; replace: (source: Source) => void }) {
  const start = typeof source === 'string' || 'draft' in source ? undefined : source;
  const opened = typeof source !== 'string' && 'draft' in source ? source.draft : undefined;
  // The file this editor updates. Without one, a save makes a new file.
  const [draftFile, setDraftFile] = useState<WorkflowDraftFile | undefined>(
    opened && { file: opened.file, markdown: opened.markdown },
  );
  // The text of a saved workflow that moved to another project.
  const [template, setTemplate] = useState<string>();
  const [path, setPath] = useState(opened?.project.path || start?.row.project.path || project || projects[0].path);
  const people = localSessions(records, path);
  const [initial] = useState(() => seed(source, people));
  const [sheetTitle, rename] = useState(initial.name);
  const [layout, setLayout] = useState<WorkflowLayout>(initial.layout);
  const [drafts, setDrafts] = useState(initial.drafts);
  const [selected, choose] = useState(initial.selected);
  const serial = useRef(drafts.size);
  const root = layout[0][0].tasks[0];
  const [created, setCreated] = useState('');
  const [coordinator, setCoordinator] = useState('');
  const designing = !start && !created;
  // Sessions that already own a Planning sheet cannot coordinate a second one.
  const owners = new Set([...records.values()].flatMap((r) => r.tasks.map((t) => t.coordinatorSessionId)));
  const firstSession = drafts.get(root)!.session.id;
  // Default to the first task's session. If it owns a sheet, use the first free session.
  const defaultCoordinator = owners.has(firstSession)
    ? (people.find((p) => !owners.has(p.meta.id))?.meta.id ?? firstSession)
    : firstSession;
  const coordinatorSessionId = start?.task.coordinatorSessionId || created || coordinator || defaultCoordinator;
  const [replacement, confirm] = useState<Source>();
  // The saved state is the baseline. A save resets it, so saved work does not warn.
  const baseline = useRef(initial);
  const edited =
    drafts !== baseline.current.drafts || layout !== baseline.current.layout || sheetTitle !== baseline.current.name;
  const open = (next: Source) => {
    if (edited) confirm(next);
    else replace(next);
  };
  const starts = choices([...records.values()]);
  const [candidate, pick] = useState('');
  const [preview, simulate] = useState(false);
  const lastPreview = useRef<{
    drafts: typeof drafts;
    layout: WorkflowLayout;
    sheetTitle: string;
    coordinatorSessionId: string;
    markdown: string;
  } | null>(null);
  const [done, accept] = useState<string[]>([]);
  const [approved, approve] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [result, report] = useState<HandoffResult>();
  // Apply the shortcut before paint, even when a previous editor is mounted.
  // Reuse Start blank's confirmation for unsaved drafts.
  React.useLayoutEffect(() => {
    if (!onStartBlank || busy) return;
    onStartBlank();
    if (result?.success) replace('blank');
    else open('blank');
  }, [onStartBlank, busy, result, replace, open]);
  const invalidate = useSetAtom(handoffRevisionAtom);
  const options = designing
    ? []
    : choices(people).filter((e) => e.task.coordinatorSessionId === coordinatorSessionId);
  const available = options.filter((e) => !drafts.has(e.task.step.id));
  const key = ({ task, row }: Entry) => JSON.stringify([task.step.id, row.key]);
  const adding = available.find((e) => key(e) === candidate) ?? available[0];
  const nodes = workflowNodes(layout);
  const index = nodes.findIndex((n) => n.id === selected);
  const node = nodes[index];
  const group = layout[node.stage];
  const lane = group[node.lane];
  const required = group.filter((l) => !l.independent);
  const entry = drafts.get(selected)!;
  const row = records.get(sessionKey(path, entry.session.id));
  const current = row?.tasks.find(
    (t) => t.coordinatorSessionId === coordinatorSessionId && t.step.id === selected,
  );
  const markdown = options[0]?.task.expected ?? '';
  const getContext = React.useMemo(() => planningContext(markdown), [markdown]);
  const requirements = new Map<string, string[]>();
  const cards = new Map<string, WorkflowCard>();
  const steps: WorkflowStep[] = [];
  let problem = designing && !sheetTitle.trim() ? 'Enter a workflow name.' : '';
  let assignmentProblem =
    designing && people.length < 2
      ? 'Preview works now. Open two local sessions in this project to create a Planning sheet.'
      : '';
  if (designing && !people.some((r) => r.meta.id === coordinatorSessionId))
    assignmentProblem ||= 'Choose a sheet coordinator.';
  else if (designing && owners.has(coordinatorSessionId))
    assignmentProblem ||= 'This session already has a sheet. Choose a different coordinator.';
  for (const { id, parents, label } of nodes) {
    const d = drafts.get(id)!;
    const live = options.find((e) => e.task.step.id === id && matches(d.session, e.row));
    const t = getContext({ stepId: id, coordinatorSessionId }, d.session.id)?.trigger;
    if (designing) {
      if (!d.title.trim()) problem ||= 'Name step ' + label + '.';
      // Compare the id only. A session can get a new title while the draft is open.
      const assigned = records.get(sessionKey(path, d.session.id));
      if (!assigned || assigned.meta.remoteHostDeviceId)
        assignmentProblem ||= 'Assign a local session to step ' + label + '.';
    } else if (!live || live.task.title !== d.title || !t?.canArm)
      problem ||=
        'Step ' + label + ' changed or is no longer available. Review the Planning task before scheduling.';
    requirements.set(id, t?.required ?? []);
    if (parents.length) {
      const source = drafts.get(parents[0])!.session;
      const task = { coordinatorSessionId, stepId: parents[0] };
      const trigger = getContext(task, source.id)?.trigger;
      if (source.id === d.session.id)
        assignmentProblem ||=
          'Step ' + label + ' needs a different receiving session. Choose another participant or move this task.';
      const note = [
        'Task ' + id + ' · ' + d.title,
        'After acceptance of ' + parents.map((p) => p + ' · ' + drafts.get(p)!.title).join(' + '),
        d.note.trim(),
      ]
        .filter(Boolean)
        .join('\n');
      const request = {
        workspacePath: path,
        task,
        source,
        target: d.session,
        mode: d.mode,
        note,
        includeEvidence: false,
      };
      const text = handoffPrompt(
        request,
        acceptedContext(
          trigger?.identity ?? [sheetTitle, 'Step ' + parents[0], drafts.get(parents[0])!.title].join(' · '),
        ),
      );
      if (text.length > HANDOFF_LIMIT) problem ||= 'Shorten the handoff for step ' + label + '.';
      steps.push({ request: { ...request, preview: text }, automatic: d.automatic });
    }
    const status = preview
      ? done.includes(id)
        ? 'Accepted'
        : !parents.every((p) => done.includes(p))
        ? 'Waiting'
        : id === root || d.automatic || approved.includes(id)
        ? 'Running'
        : 'Needs approval'
      : id === root
      ? 'Start'
      : d.automatic
      ? 'Automatic'
      : 'Ask first';
    cards.set(id, {
      status,
      session: d.session.id ? d.session.title + ' · ' + d.session.provider : 'Unassigned',
      title: d.title,
      automatic: d.automatic,
    });
  }
  if (!designing) problem ||= assignmentProblem;
  problem ||= workflowConflict(nodes, requirements) ?? '';
  const status = cards.get(selected)!.status;
  const runPreview = () => {
    // Drafts and layout are replaced on edit. Saving a draft can change the
    // unsaved-work baseline without changing the simulated workflow.
    const previous = lastPreview.current;
    if (
      preview ||
      previous?.drafts !== drafts ||
      previous.layout !== layout ||
      previous.sheetTitle !== sheetTitle ||
      previous.coordinatorSessionId !== coordinatorSessionId ||
      previous.markdown !== markdown
    ) {
      accept([]);
      approve([]);
      choose(root);
    }
    lastPreview.current = { drafts, layout, sheetTitle, coordinatorSessionId, markdown };
    simulate(true);
    report(undefined);
  };
  function update(changes: Partial<Draft>) {
    setDrafts(new Map(drafts).set(selected, { ...entry, ...changes }));
    report(undefined);
  }
  function add(kind: 'next' | 'split' | 'side' | 'extend') {
    if (!designing && !adding) return;
    let id = designing ? '' : adding.task.step.id;
    // A saved workflow can already use any number.
    // Do not reuse a removed task's ID: its checklist is still in the file.
    const text = draftFile?.markdown ?? template;
    const used = new Set(text ? readRunSheetWorkflow(text)?.items.map((item) => item.id) : []);
    while (designing && (!id || drafts.has(id) || used.has(id))) id = 'step-' + ++serial.current;
    const next = structuredClone(layout);
    const branch = { tasks: [id], independent: kind === 'side' };
    if (kind === 'next') next.push([branch]);
    else if (kind === 'extend') next[node.stage][node.lane].tasks.splice(node.offset + 1, 0, id);
    else next[node.stage].push(branch);
    setLayout(next);
    const parent = workflowNodes(next).find((n) => n.id === id)!.parents[0];
    const title = { next: 'Next task', extend: 'Follow-up', split: 'Parallel task', side: 'Independent task' }[
      kind
    ];
    setDrafts(
      new Map(drafts).set(id, designing ? newDraft(title, people, drafts.get(parent)?.session.id) : draft(adding)),
    );
    choose(id);
    pick('');
    report(undefined);
  }
  function remove() {
    const next = structuredClone(layout);
    const stage = next[node.stage];
    const tasks = stage[node.lane].tasks;
    tasks.splice(node.offset, 1);
    if (!tasks.length) stage.splice(node.lane, 1);
    if (!stage.length) next.splice(node.stage, 1);
    const remaining = new Map(drafts);
    remaining.delete(selected);
    setLayout(next);
    setDrafts(remaining);
    choose(node.parents[0]);
    report(undefined);
  }
  function swap(from: string, to: string) {
    if (pending.current || from === to || from === root || to === root || !drafts.has(from) || !drafts.has(to))
      return;
    setLayout(
      layout.map((stage) =>
        stage.map((l) => ({ ...l, tasks: l.tasks.map((t) => (t === from ? to : t === to ? from : t)) })),
      ),
    );
    choose(from);
    report(undefined);
  }
  async function save() {
    if (pending.current || problem || !steps.length) return;
    pending.current = true;
    setBusy(true);
    report(undefined);
    try {
      const request: SaveWorkflowDraftRequest = {
        workspacePath: path,
        title: sheetTitle.trim(),
        layout,
        tasks: nodes.map(({ id }) => {
          const { title, session, mode, note, automatic } = drafts.get(id)!;
          return { id, title: title.trim(), sessionId: session.id, mode, note, automatic };
        }),
        draft: draftFile,
        template,
      };
      const response: SaveWorkflowDraftResult = await window.electronAPI.invoke(RUN_SHEET_CHANNELS.saveDraft, request);
      if (!response.success) {
        report(response);
        return;
      }
      setDraftFile(response.draft);
      rename(request.title);
      baseline.current = { ...baseline.current, drafts, layout, name: request.title };
      refresh();
    } catch {
      report({ success: false, message: 'Could not confirm the save. Refresh before you try again.' });
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  async function submit() {
    if (!steps.length || pending.current || problem || assignmentProblem || preview) return;
    pending.current = true;
    setBusy(true);
    report(undefined);
    try {
      if (designing) {
        const request: CreateWorkflowRequest = {
          workspacePath: path,
          coordinatorSessionId,
          title: sheetTitle.trim(),
          layout,
          tasks: nodes.map(({ id }) => {
            const d = drafts.get(id)!;
            const { mode, note, automatic } = d;
            return { id, title: d.title.trim(), sessionId: d.session.id, mode, note, automatic };
          }),
          draft: draftFile,
          template,
        };
        const saved: MoveStepResult = await window.electronAPI.invoke(RUN_SHEET_CHANNELS.createWorkflow, request);
        if (!saved.success) {
          report(saved);
          return;
        }
        setCreated(coordinatorSessionId);
        rename(request.title);
        const savedDrafts = new Map(request.tasks.map(({ id, title }) => [id, { ...drafts.get(id)!, title }]));
        setDrafts(savedDrafts);
        baseline.current = { ...baseline.current, drafts: savedDrafts, layout, name: request.title };
        refresh();
        return;
      }
      const response: HandoffResult = await window.electronAPI.invoke(AUTOMATION_CHANNEL, {
        action: 'arm',
        persistent: true,
        layout,
        titles: nodes.map((n) => drafts.get(n.id)!.title),
        ...steps[0],
        next: steps.slice(1),
      });
      report(response);
      if (response.success) refresh();
    } catch {
      report({
        success: false,
        message: designing
          ? 'Check Planning before trying again.'
          : 'Check Scheduled handoffs before trying again.',
      });
    } finally {
      pending.current = false;
      setBusy(false);
      if (!designing) invalidate((n) => n + 1);
    }
  }
  const complete = nodes.every((n) => n.independent || done.includes(n.id));
  const waiting = required.filter((l) => !done.includes(l.tasks[l.tasks.length - 1]));
  const nextRequired = layout[node.stage + 1]?.find((l) => !l.independent);
  const fixed = !lane.independent && required.length === 1;
  const split = layout.filter((stage) => stage.length > 1).length;
  const side = layout.flat().filter((l) => l.independent).length;
  if (result?.success)
    return (
      <div className="cc-line">
        <p role="status">{result.message}</p>
        <button onClick={() => replace('blank')}>New workflow</button>
      </div>
    );
  return (
    <fieldset disabled={busy} className="wf-editor">
      <header className="cc-line">
        <h2>Workflow builder</h2>
        <div className="cc-line">
          <button onClick={() => open('blank')}>Start blank</button>
          <button onClick={() => open('example')}>Load example</button>
          {saved.length > 0 && (
            <label>
              Saved workflow
              <select
                value=""
                onChange={(e) => {
                  const next = editable(saved[Number(e.target.value)]);
                  if (next) open(next);
                }}
              >
                <option disabled value="">
                  Open a saved workflow
                </option>
                {saved.map((draft, i) => {
                  const shown = editable(draft);
                  return (
                    <option key={draft.project.path + '/' + draft.file} value={i} disabled={!shown}>
                      {draft.project.name} · {draft.title}
                      {shown ? '' : ' · edit in its file'}
                    </option>
                  );
                })}
              </select>
            </label>
          )}
          {starts.length > 0 && (
            <label>
              Starting task
              <select value="" onChange={(e) => open(starts[Number(e.target.value)])}>
                <option disabled value="">
                  Use an existing Planning task
                </option>
                {starts.map(({ row, task }, i) => (
                  <option key={i} value={i}>
                    {row.project.name} · {task.sheetTitle} · {task.title} · {row.meta.title}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
      </header>
      {replacement && (
        <div className="cc-board cc-line" role="alert">
          Replace the current draft? Unsaved edits will be lost.
          <button onClick={() => replace(replacement)}>Replace draft</button>
          <button onClick={() => confirm(undefined)}>Keep editing</button>
        </div>
      )}
      {designing && !preview ? (
        <div className="cc-line wf-controls">
          <label>
            Workflow name
            <input value={sheetTitle} maxLength={160} onChange={(e) => rename(e.target.value)} />
          </label>
          <label>
            Workflow project
            <select
              value={path}
              onChange={(e) => {
                setPath(e.target.value);
                if (draftFile) setTemplate(draftFile.markdown);
                setDraftFile(undefined);
                setCoordinator('');
                setDrafts(new Map([...drafts].map(([id, d]) => [id, { ...d, session: unassigned }])));
                report(undefined);
              }}
            >
              {projects.map((p) => (
                <option key={p.path} value={p.path}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Sheet coordinator
            <select
              value={coordinator}
              onChange={(e) => {
                setCoordinator(e.target.value);
                report(undefined);
              }}
            >
              <option value="">
                Default: {people.find((p) => p.meta.id === defaultCoordinator)?.meta.title ?? 'none yet'}
              </option>
              {people.map((p) => (
                <option key={p.key} value={p.meta.id} disabled={owners.has(p.meta.id)}>
                  {p.meta.title} · {p.meta.provider}
                  {owners.has(p.meta.id) ? ' · has a sheet' : ''}
                </option>
              ))}
            </select>
          </label>
        </div>
      ) : (
        <h2>{sheetTitle}</h2>
      )}
      <header className="cc-line">
        <small>
          {projects.find((p) => p.path === path)?.name} · {nodes.length} {nodes.length === 1 ? 'task' : 'tasks'} ·{' '}
          {split} {split === 1 ? 'split' : 'splits'} · {side} {side === 1 ? 'break-off' : 'break-offs'}
        </small>
        <div className="cc-line">
          {preview && <button onClick={() => simulate(false)}>Edit workflow</button>}
          <button aria-pressed={preview} disabled={!steps.length || !!problem} onClick={runPreview}>
            {preview ? 'Restart preview' : 'Run preview'}
          </button>
          {!preview && designing && (
            <button disabled={!steps.length || !!problem || (!!draftFile && !edited)} onClick={save}>
              {draftFile && !edited ? 'Saved' : 'Save workflow'}
            </button>
          )}
          {!preview && (
            <button
              className="cc-primary"
              disabled={!steps.length || !!problem || !!assignmentProblem}
              onClick={submit}
            >
              {busy ? 'Confirming…' : designing ? 'Create Planning sheet' : 'Schedule workflow'}
            </button>
          )}
        </div>
      </header>
      {!preview && (
        <p>
          {designing
            ? assignmentProblem ||
              'Save the workflow to reuse it. Create a sheet to start it with these sessions.'
            : created && !markdown
            ? 'Waiting for the new Planning sheet. Refresh to check again.'
            : 'Confirm each handoff to schedule it. Sessions use their own checkout and permissions.'}
        </p>
      )}
      {problem && !(created && !markdown) && <p role="alert">{problem}</p>}
      {result && <p role="alert">{result.message}</p>}
      <div className="wf-grid">
        <div>
          <WorkflowRoute
            layout={layout}
            cards={cards}
            selected={selected}
            choose={choose}
            swap={preview ? undefined : swap}
          />
          <p>
            {preview
              ? 'Simulation only. No sessions will start. Assumes external prerequisites are accepted.'
              : 'Select a card to edit it. Drag two handoff cards to swap them or use the move buttons.'}
          </p>
        </div>
        <aside className="wf-inspector">
          <div className="wf-title">
            <strong>
              Step {node.label} · {node.independent ? 'Break-off' : 'Required'}
            </strong>
            <small>{status}</small>
          </div>
          {!preview && (
            <div className="wf-actions">
              {(designing ? nodes.length < 100 : !!adding) ? (
                <>
                  {!designing && (
                    <label>
                      Task to add
                      <select value={key(adding)} onChange={(e) => pick(e.target.value)}>
                        {available.map((e) => (
                          <option key={key(e)} value={key(e)}>
                            {e.task.title} · {e.row.meta.title}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                  <div className="cc-line">
                    <button onClick={() => add('next')}>Add next step</button>
                    {index > 0 && (
                      <>
                        <button onClick={() => add('split')}>Split step</button>
                        <button onClick={() => add('side')}>Add break-off</button>
                        <button onClick={() => add('extend')}>Extend this path</button>
                      </>
                    )}
                  </div>
                  <small>
                    {index
                      ? 'Split and break-off start alongside this path. Extend adds a task after this one.'
                      : 'Add a next step, then select it to create parallel paths.'}
                  </small>
                </>
              ) : (
                <small>
                  {designing
                    ? 'Each workflow supports up to 100 tasks.'
                    : 'No unused tasks. Add more open tasks to this Planning sheet to extend the route.'}
                </small>
              )}
            </div>
          )}
          {designing && !preview ? (
            <label>
              Task name
              <input value={entry.title} maxLength={160} onChange={(e) => update({ title: e.target.value })} />
            </label>
          ) : (
            <h2>{entry.title}</h2>
          )}
          <small>
            {node.parents.length
              ? 'After ' + node.parents.map((p) => drafts.get(p)!.title).join(' + ')
              : 'Starts when this task and its prerequisites are accepted in Planning.'}
          </small>
          {preview ? (
            <>
              <p>{cards.get(selected)!.session}</p>
              {group.length > 1 && (
                <div className="cc-board">
                  {node.independent ? 'This path ends independently. ' : ''}
                  {waiting.length + ' of ' + required.length + ' required paths still open. '}
                  {nextRequired &&
                    (waiting.length
                      ? drafts.get(nextRequired.tasks[0])!.title + ' waits for every required path.'
                      : 'The join is open. Break-offs can finish later.')}
                </div>
              )}
              {complete && (
                <strong role="status">
                  {done.length === nodes.length
                    ? 'All paths complete.'
                    : 'Required tasks complete. Break-offs can continue.'}
                </strong>
              )}
              {status === 'Needs approval' && (
                <button className="cc-primary" onClick={() => approve([...approved, selected])}>
                  Approve handoff
                </button>
              )}
              {status === 'Running' && (
                <button
                  className="cc-primary"
                  onClick={() => {
                    const accepted = [...done, selected];
                    accept(accepted);
                    const next =
                      nodes.find(
                        (n) =>
                          !accepted.includes(n.id) &&
                          !n.independent &&
                          n.parents.every((p) => accepted.includes(p)),
                      ) ??
                      nodes.find((n) => !accepted.includes(n.id) && n.parents.every((p) => accepted.includes(p)));
                    if (next) choose(next.id);
                  }}
                >
                  Accept task &amp; continue
                </button>
              )}
              <button onClick={() => simulate(false)}>Edit this path</button>
            </>
          ) : (
            <>
              <label>
                Assigned session
                <select
                  value={entry.session.id}
                  onChange={(e) => {
                    const selectedRow = records.get(sessionKey(path, e.target.value));
                    if (selectedRow) update({ session: identity(selectedRow) });
                    else if (designing) update({ session: unassigned });
                  }}
                >
                  {designing && <option value="">Unassigned</option>}
                  {designing && entry.session.id && !people.some((p) => p.meta.id === entry.session.id) && (
                    <option value={entry.session.id}>{cards.get(selected)!.session}</option>
                  )}
                  {(designing ? people : options.filter((e) => e.task.step.id === selected).map((e) => e.row)).map(
                    (r) => (
                      <option key={r.key} value={r.meta.id}>
                        {r.meta.title} · {r.meta.provider}
                      </option>
                    ),
                  )}
                </select>
              </label>
              {!designing && row && current && (
                <button onClick={() => select(row.key, current.key)}>Inspect Planning task</button>
              )}
              {index > 0 && (
                <>
                  {group.length > 1 && (
                    <label>
                      Path behavior
                      <select
                        disabled={fixed}
                        value={lane.independent ? 'side' : 'required'}
                        onChange={(e) => {
                          const next = structuredClone(layout);
                          next[node.stage][node.lane].independent = e.target.value === 'side';
                          setLayout(next);
                          report(undefined);
                        }}
                      >
                        <option value="required">Required · rejoins</option>
                        <option value="side">Break-off · no wait</option>
                      </select>
                    </label>
                  )}
                  <label>
                    Purpose
                    <select
                      value={entry.mode}
                      onChange={(e) => update({ mode: e.target.value === 'review' ? 'review' : 'continue' })}
                    >
                      <option value="continue">Continue work</option>
                      <option value="review">Review only</option>
                    </select>
                  </label>
                  <label>
                    Approval
                    <select
                      value={entry.automatic ? 'auto' : 'ask'}
                      onChange={(e) => update({ automatic: e.target.value === 'auto' })}
                    >
                      <option value="ask">Ask me first</option>
                      <option value="auto">Automatic</option>
                    </select>
                  </label>
                  <label>
                    Instructions
                    <textarea rows={3} value={entry.note} onChange={(e) => update({ note: e.target.value })} />
                  </label>
                  <div className="cc-line">
                    <button disabled={index < 2} onClick={() => swap(selected, nodes[index - 1].id)}>
                      Move earlier
                    </button>
                    <button
                      disabled={index === nodes.length - 1}
                      onClick={() => swap(selected, nodes[index + 1].id)}
                    >
                      Move later
                    </button>
                    <button disabled={fixed && group.length > 1 && lane.tasks.length === 1} onClick={remove}>
                      Remove task
                    </button>
                  </div>
                </>
              )}
            </>
          )}
          {index > 0 && (
            <details key={String(preview)} open={preview}>
              <summary>{designing ? 'Handoff preview' : 'Exact handoff message'}</summary>
              <pre>{steps[index - 1].request.preview}</pre>
            </details>
          )}
        </aside>
      </div>
      {preview && (
        <details>
          <summary>Activity · {done.length} accepted</summary>
          <ol>
            {done.map((id) => (
              <li key={id}>{drafts.get(id)?.title} accepted</li>
            ))}
          </ol>
        </details>
      )}
    </fieldset>
  );
}
