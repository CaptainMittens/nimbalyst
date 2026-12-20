import { BrowserWindow, dialog, type IpcMainInvokeEvent } from 'electron';
import { randomUUID } from 'node:crypto';
import {
  AUTOMATION_CHANNEL,
  acceptedContext,
  automationRequest,
  type HandoffRequest,
  type WorkflowStep,
  type HandoffWatch,
  HANDOFF_CHANNEL,
  handoffContext,
  planningContext,
  handoffPrompt,
  handoffRequest,
  type HandoffSession,
  type HandoffResult,
} from '../../../../shared/commandCenterHandoff';
import { safeHandle } from '../../../utils/ipcRegistry';
import { resolveSenderRequestedWorkspace } from '../../../window/windowState';
import { getRunSheetSession } from '../../runSheet/runSheetService';
import { readProjectRunSheets } from '../../runSheet/runSheetDiscovery';
import { isQueuePaused } from '../queuePause';
import { getAuthState } from '../../StytchAuthService';
import { onSessionStop, sessionStopGeneration, stoppedSince } from '../sessionStopGeneration';
import { workflowStore, type SavedWorkflow } from './handoffWorkflowStore';
import { workflowNodes, workflowConflict, type WorkflowLayout } from '../../../../shared/visualWorkflow';

export interface HandoffAdmission {
  session: { workspacePath: string; provider: string };
  provenance: {
    actor: 'human';
    origin: 'session-orchestration';
    originSessionId: string;
    messageKind: 'instruction';
  };
  assertCurrent: () => void;
  onAdmitted: () => void;
}

const pending = new Set<string>();
const changed = {
  success: false,
  message: 'A session, queue or task changed. Refresh and review the handoff again.',
};

function account() {
  const auth = getAuthState();
  return auth.isAuthenticated ? auth.user?.user_id : null;
}

function prepare(event: IpcMainInvokeEvent, request: HandoffRequest) {
  const { workspacePath, source, target, task } = request;
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win) return null;
  const owner = account();
  const generations = [source.id, target.id, ...(task ? [task.coordinatorSessionId] : [])].map(
    (id) => [id, sessionStopGeneration(id)] as const,
  );
  const authorized = () =>
    !win.isDestroyed() &&
    !event.sender.isDestroyed() &&
    owner === account() &&
    resolveSenderRequestedWorkspace(event, workspacePath) === workspacePath;
  const current = () => authorized() && generations.every(([id, generation]) => !stoppedSince(id, generation));
  const load = async (id: string) => {
    const row = await getRunSheetSession(id, workspacePath);
    return row &&
      current() &&
      row.id === id &&
      row.workspacePath === workspacePath &&
      !row.isArchived &&
      row.sessionType !== 'workstream'
      ? row
      : null;
  };
  const matches = async (person: HandoffSession) => {
    const row = await load(person.id);
    return (
      !!row &&
      row.title === person.title &&
      row.provider === person.provider &&
      row.worktreeId === person.worktreeId
    );
  };
  const validSessions = async () => current() && (await matches(source)) && (await matches(target));
  async function inspect() {
    if (!(await validSessions())) return null;
    if (!task) return { context: null, checkout: null };
    const coordinator = await load(task.coordinatorSessionId);
    if (!coordinator) return null;
    const { sheets } = await readProjectRunSheets(
      coordinator.worktreePath || workspacePath,
      [{ id: coordinator.id }],
      new Map(),
    );
    const context = sheets[0] && handoffContext(sheets[0].markdown, task, source.id);
    return context && current()
      ? { context, markdown: sheets[0].markdown, checkout: [coordinator.worktreeId, coordinator.worktreePath] }
      : null;
  }
  return { win, event, request, current, authorized, inspect, validSessions };
}

type Prepared = NonNullable<ReturnType<typeof prepare>>;
const cancelled = { success: false, cancelled: true, message: 'Cancelled.' };

async function confirm(prepared: Prepared, automatic?: boolean, workflow?: string) {
  const {
    win,
    request: { workspacePath, source, target, preview },
  } = prepared;
  const paused = isQueuePaused(target.id);
  const action =
    automatic === undefined ? 'Queue handoff' : automatic ? 'Allow automatic handoff' : 'Schedule handoff';
  const confirmation = await dialog.showMessageBox(win, {
    type: 'question',
    message: action + ' for ' + target.title + '?',
    detail: [
      workspacePath,
      target.provider + ' · ' + target.id,
      workflow,
      automatic === undefined
        ? null
        : automatic
        ? 'On task acceptance, queue this exact message once without another confirmation.'
        : 'On task acceptance, wait for your approval in Command Center.',
      automatic !== undefined && !workflow ? 'Closing this window cancels waiting handoffs.' : null,
      paused
        ? 'This queue is paused. The prompt will wait until the queue resumes.'
        : 'The receiving session may start immediately and use its own tools and permissions.',
      source.worktreeId !== target.worktreeId
        ? 'These sessions use different checkouts. Files will not be copied.'
        : null,
      preview,
    ]
      .filter(Boolean)
      .join('\n\n'),
    buttons: ['Cancel', action],
    defaultId: 0,
    cancelId: 0,
  });
  return confirmation.response === 1;
}

export function registerCommandCenterHandoff(
  enqueue: (
    event: IpcMainInvokeEvent,
    id: string,
    prompt: string,
    admission: HandoffAdmission,
  ) => Promise<unknown>,
) {
  async function deliver(
    prepared: Prepared,
    validate: () => Promise<boolean>,
    automatic = false,
    claim?: () => void,
    stillScheduled?: () => boolean,
  ): Promise<HandoffResult> {
    const {
      event,
      request: { workspacePath, source, target, preview },
    } = prepared;
    if (pending.has(target.id)) return changed;
    const paused = isQueuePaused(target.id);
    const current = () =>
      prepared.current() && paused === isQueuePaused(target.id) && (stillScheduled?.() ?? true);
    pending.add(target.id);
    let admitted = false;
    try {
      if (!automatic) {
        if (!(await validate()) || !current()) return changed;
        if (!(await confirm(prepared))) return cancelled;
      }
      if (!(await validate()) || !current()) return changed;
      claim?.();
      await enqueue(event, target.id, preview, {
        session: { workspacePath, provider: target.provider },
        provenance: {
          actor: 'human',
          origin: 'session-orchestration',
          originSessionId: source.id,
          messageKind: 'instruction',
        },
        assertCurrent: () => {
          if (!current()) throw new Error('Handoff is no longer current');
        },
        onAdmitted: () => {
          admitted = true;
        },
      });
      return {
        success: true,
        message: 'Queued for ' + target.title + '.' + (paused ? ' The queue is paused.' : ''),
      };
    } catch {
      // A failure after the store committed must not invite a duplicate send.
      return admitted
        ? {
            success: true,
            uncertain: true,
            message: 'Handoff saved. Check the receiving session because delivery could not be confirmed.',
          }
        : { success: false, message: 'Could not confirm the handoff. Check the receiving queue before retrying.' };
    } finally {
      pending.delete(target.id);
    }
  }
  safeHandle(HANDOFF_CHANNEL, async (event, raw: unknown): Promise<HandoffResult> => {
    const input = handoffRequest.safeParse(raw);
    if (!input.success)
      return { success: false, message: 'Choose another session and provide a task or handoff note.' };
    const prepared = prepare(event, input.data);
    if (!prepared) return changed;
    return deliver(prepared, async () => {
      const live = await prepared.inspect();
      return !!live && handoffPrompt(input.data, live.context) === input.data.preview;
    });
  });
  registerWatches(deliver);
}

// A workflow advances on accepted Planning tasks, never on mere queue activity.
function registerWatches(
  deliver: (
    prepared: Prepared,
    validate: () => Promise<boolean>,
    automatic: boolean,
    claim?: () => void,
    stillScheduled?: () => boolean,
  ) => Promise<HandoffResult>,
) {
  interface Watch {
    plan: SavedWorkflow;
    sessions: Prepared[];
    storage?: ReturnType<typeof workflowStore>;
    state: HandoffWatch['state'];
    message: string;
    checking: boolean;
    readyIds?: string[];
  }
  const watches = new Map<string, Watch>();
  const arming = new Set<string>();
  const owners = new WeakSet<Electron.WebContents>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let unsubscribe: (() => void) | undefined;
  const active = (w: Watch) => w.state !== 'queued' && w.state !== 'stopped';
  const current = (w: Watch) => w.sessions[w.plan.index];
  const attached = (w: Watch) => watches.get(w.plan.id) === w;
  const key = ({ request: r }: WorkflowStep) =>
    JSON.stringify([r.workspacePath, r.task?.coordinatorSessionId, r.task?.stepId, r.target.id]);
  const storageError = {
    success: false,
    message: 'Could not access private workflow storage. Check Scheduled handoffs before retrying.',
  };
  const interrupted = 'Delivery was interrupted. Check the receiving queue before scheduling again.';

  function item(w: Watch): HandoffWatch {
    const { plan } = w;
    const { request, identity, automatic } = plan.steps[plan.index];
    return {
      id: plan.id,
      workspacePath: request.workspacePath,
      source: request.source.title,
      destination: request.target.title,
      mode: request.mode,
      task: identity,
      automatic,
      state: w.state,
      message: w.message,
      persistent: !!w.storage,
      position: plan.index + 1,
      total: plan.steps.length,
      ...(plan.graph && {
        layout: plan.graph.layout,
        titles: plan.graph.titles,
        acceptedIds: plan.graph.acceptedIds,
        queuedIds: plan.graph.queuedIds,
        readyIds: w.state === 'ready' ? w.readyIds : [],
      }),
      steps: plan.steps.map(({ request: r, identity, automatic }) => ({
        task: identity,
        stepId: r.task!.stepId,
        coordinatorSessionId: r.task!.coordinatorSessionId,
        source: r.source.title,
        sourceId: r.source.id,
        destination: r.target.title,
        destinationId: r.target.id,
        mode: r.mode,
        automatic,
      })),
    };
  }
  function stopIdleTimer() {
    if (timer && !Array.from(watches.values()).some(active)) {
      clearInterval(timer);
      timer = undefined;
      unsubscribe?.();
      unsubscribe = undefined;
    }
  }
  function detach(w: Watch) {
    watches.delete(w.plan.id);
    stopIdleTimer();
  }
  function saveState(w: Watch, state: 'stopped' | 'queued' | 'waiting', message: string) {
    w.state = state;
    w.message = message;
    w.plan.state = state;
    w.plan.message = message;
    try {
      w.storage?.save(w.plan);
    } catch {
      w.state = 'stopped';
      w.message =
        'Could not save workflow status. Check the receiving queue and cancel this workflow before restarting.';
      try {
        w.storage?.remove(w.plan.id);
      } catch {
        console.error('Could not disable saved workflow', w.plan.id);
      }
    }
    stopIdleTimer();
  }
  function track(w: Watch) {
    const sender = current(w).event.sender;
    if (!owners.has(sender)) {
      owners.add(sender);
      sender.once('destroyed', () => {
        for (const watch of watches.values()) if (current(watch).event.sender === sender) detach(watch);
      });
    }
    watches.set(w.plan.id, w);
    if (!timer && active(w)) {
      timer = setInterval(() => {
        for (const watch of watches.values()) void check(watch);
      }, 5000);
      timer.unref?.();
      unsubscribe = onSessionStop((id) => {
        for (const watch of watches.values()) {
          if (!watch.storage || !active(watch)) continue;
          if (
            watch.plan.steps.some(({ request: r }) =>
              [r.source.id, r.target.id, r.task?.coordinatorSessionId].includes(id),
            )
          )
            saveState(watch, 'stopped', 'A session in this workflow was stopped. Check the receiving queue.');
        }
      });
    }
  }
  function restore(event: IpcMainInvokeEvent, path: string) {
    const owner = account();
    if (owner === undefined || resolveSenderRequestedWorkspace(event, path) !== path) return changed;
    const storage = workflowStore(owner, path);
    for (const plan of storage.load()) {
      const existing = watches.get(plan.id);
      if (existing && current(existing).authorized()) continue;
      if (existing) detach(existing);
      const sessions = plan.steps.map((s) => prepare(event, s.request));
      if (sessions.some((s) => !s?.authorized())) return changed;
      // A crash anywhere between reserving a delivery and recording its
      // outcome cannot safely be retried. Leave an explicit receipt instead.
      if (plan.state === 'claimed') {
        plan.state = 'stopped';
        plan.message = interrupted;
        storage.save(plan);
      }
      track({
        plan,
        storage,
        sessions: sessions.filter((s): s is Prepared => !!s),
        state: plan.state,
        message: plan.message,
        checking: false,
      });
    }
    return { success: true };
  }
  async function read(prepared: Prepared) {
    const live = await prepared.inspect();
    const trigger = live?.context?.trigger;
    if (
      !trigger ||
      handoffPrompt(prepared.request, acceptedContext(trigger.identity)) !== prepared.request.preview
    )
      return null;
    return { ...trigger, criteria: JSON.stringify([live.checkout, trigger.criteria]) };
  }
  async function inspect(w: Watch) {
    const { steps, index } = w.plan;
    const live = await Promise.all(w.sessions.map(read));
    if (!attached(w) || !active(w) || !w.sessions.every((s) => s.current())) return null;
    for (const [i, value] of live.entries()) {
      if (!value || value.criteria !== steps[i].criteria) return null;
      if (i < index && !value.ready) return null;
      if (i > index && value.accepted) return null;
    }
    return live[index];
  }
  async function send(w: Watch) {
    const prepared = current(w);
    if (pending.has(prepared.request.target.id))
      return { success: false, message: 'Another handoff is in progress.' };
    w.state = 'sending';
    const result = await deliver(
      prepared,
      async () => !!(await inspect(w))?.ready,
      w.plan.steps[w.plan.index].automatic,
      () => {
        // Persist before admission, including for an immediately dispatchable queue.
        w.storage?.save({ ...w.plan, state: 'claimed' });
      },
      () => attached(w) && active(w) && w.sessions.every((s) => s.current()),
    );
    if (!attached(w) || !active(w)) return result;
    if (result.cancelled) w.state = 'ready';
    else if (!result.success || result.uncertain) saveState(w, 'stopped', result.message);
    else if (w.plan.index + 1 < w.plan.steps.length) {
      w.plan.index++;
      saveState(w, 'waiting', result.message + ' Waiting for the next task.');
    } else saveState(w, 'queued', result.message);
    return result;
  }
  // Read one Planning snapshot for the entire fork, including every input to a join.
  // A queued prompt is a receipt, never proof that its task has been accepted.
  async function snapshot(sessions: Prepared[], layout: WorkflowLayout, graph?: SavedWorkflow['graph']) {
    const nodes = workflowNodes(layout);
    if (nodes.length !== sessions.length + 1) return null;
    const first = sessions[0];
    const live = await first.inspect();
    if (!live?.markdown || !(await Promise.all(sessions.slice(1).map((s) => s.validSessions()))).every(Boolean))
      return null;
    const coordinatorSessionId = first.request.task!.coordinatorSessionId;
    const lookup = planningContext(live.markdown);
    const people = [first.request.source, ...sessions.map((s) => s.request.target)];
    const contexts = nodes.map(({ id }, i) => lookup({ coordinatorSessionId, stepId: id }, people[i].id)?.trigger);
    const acceptedIds: string[] = [];
    const eligible: string[] = [];
    const requirements = new Map<string, string[]>();
    const titles: string[] = [];
    const queued = new Set(graph?.queuedIds);
    for (const [i, node] of nodes.entries()) {
      const t = contexts[i];
      if (!t || (!graph && !t.canArm)) return null;
      requirements.set(node.id, t.required);
      titles.push(t.title);
      if (i) {
        const r = sessions[i - 1].request;
        const parent = nodes.findIndex((n) => n.id === node.parents[0]);
        if (
          parent < 0 ||
          r.task?.stepId !== node.parents[0] ||
          r.source.id !== people[parent].id ||
          handoffPrompt(r, acceptedContext(contexts[parent]!.identity)) !== r.preview
        )
          return null;
        const open = node.parents.every((id) => acceptedIds.includes(id)) && t.prerequisitesReady;
        if (queued.has(node.id)) {
          if (!open) return null;
        } else {
          if (t.accepted) return null;
          if (open && t.canArm) eligible.push(node.id);
        }
      }
      if (t.ready) acceptedIds.push(node.id);
    }
    const criteria = JSON.stringify([live.checkout, contexts.map((t) => [t!.identity, t!.criteria])]);
    if (
      workflowConflict(nodes, requirements) ||
      (graph && criteria !== graph.criteria) ||
      !sessions.every((s) => s.current())
    )
      return null;
    return { nodes, titles, criteria, eligible, acceptedIds, contexts };
  }

  async function advance(w: Watch, approval?: string): Promise<HandoffResult> {
    const graph = w.plan.graph!;
    const valid = () => attached(w) && active(w) && w.sessions.every((s) => s.current());
    const live = await snapshot(w.sessions, graph.layout, graph);
    if (!attached(w) || !active(w)) return changed;
    if (!live || !valid()) {
      saveState(w, 'stopped', changed.message);
      return changed;
    }
    const tasks = live.nodes.slice(1);
    const automatic = (id: string) => w.plan.steps[tasks.findIndex((t) => t.id === id)].automatic;
    if (approval && (!live.eligible.includes(approval) || automatic(approval))) return changed;
    graph.acceptedIds = live.acceptedIds;
    const ready = live.eligible.filter((id) => !automatic(id));
    const dispatch = approval ? [approval] : live.eligible.filter(automatic);
    for (const id of dispatch) {
      const index = tasks.findIndex((t) => t.id === id);
      const prepared = w.sessions[index];
      if (pending.has(prepared.request.target.id)) {
        if (approval) return changed;
        continue;
      }
      w.plan.index = index;
      w.state = 'sending';
      const result = await deliver(
        prepared,
        async () => {
          const fresh = await snapshot(w.sessions, graph.layout, graph);
          return valid() && !!fresh?.eligible.includes(id);
        },
        !approval,
        () => w.storage!.save({ ...w.plan, state: 'claimed' }),
        valid,
      );
      if (!attached(w) || !active(w)) return result;
      if (result.cancelled) {
        w.state = 'ready';
        return result;
      }
      if (!result.success || result.uncertain) {
        saveState(w, 'stopped', result.message);
        return result;
      }
      graph.queuedIds.push(id);
      saveState(w, 'waiting', result.message);
      if (!active(w)) return result;
    }
    w.readyIds = ready.filter((id) => !graph.queuedIds.includes(id));
    if (live.acceptedIds.length === live.nodes.length) {
      saveState(w, 'queued', 'All paths accepted.');
    } else {
      const next = w.readyIds[0] ?? tasks.find((t) => !graph.queuedIds.includes(t.id))?.id;
      if (next) w.plan.index = tasks.findIndex((t) => t.id === next);
      w.state = w.readyIds.length ? 'ready' : 'waiting';
      const mainDone = live.nodes.every((n) => n.independent || live.acceptedIds.includes(n.id));
      w.message =
        (mainDone ? 'Required tasks complete. ' : '') +
        (w.readyIds.length
          ? 'Ready for approval'
          : mainDone
          ? 'Waiting for break-offs.'
          : 'Waiting for task acceptance or prerequisites.');
    }
    return { success: true, message: w.message };
  }
  async function check(w: Watch) {
    if (!active(w) || w.checking || w.state === 'sending') return;
    w.checking = true;
    try {
      if (!current(w).authorized()) {
        detach(w);
        return;
      }
      if (w.plan.graph) {
        await advance(w);
        return;
      }
      const live = await inspect(w);
      if (!attached(w) || !active(w)) return;
      if (!current(w).authorized()) {
        detach(w);
        return;
      }
      if (!live) {
        saveState(w, 'stopped', changed.message);
        return;
      }
      if (live.ready && w.plan.steps[w.plan.index].automatic) {
        await send(w);
        return;
      }
      w.state = live.ready ? 'ready' : 'waiting';
      w.message = live.ready
        ? 'Ready for approval'
        : live.accepted
        ? 'Waiting for prerequisites'
        : 'Waiting for acceptance';
    } catch {
      if (attached(w) && active(w)) saveState(w, 'stopped', changed.message);
    } finally {
      w.checking = false;
    }
  }
  async function arm(
    event: IpcMainInvokeEvent,
    steps: WorkflowStep[],
    persistent: boolean,
    layout?: WorkflowLayout,
    titles?: string[],
  ) {
    const owner = account();
    const { workspacePath, task } = steps[0].request;
    if (!task || owner === undefined || (!persistent && (steps.length > 1 || layout))) return changed;
    const seen = new Set<string>();
    const sessions: Prepared[] = [];
    for (const [i, { request }] of steps.entries()) {
      if (
        !request.task ||
        request.includeEvidence ||
        request.workspacePath !== workspacePath ||
        request.task.coordinatorSessionId !== task.coordinatorSessionId ||
        (!layout &&
          (seen.has(request.task.stepId) || (i > 0 && request.source.id !== steps[i - 1].request.target.id)))
      )
        return changed;
      seen.add(request.task.stepId);
      const s = prepare(event, request);
      if (!s?.current()) return changed;
      sessions.push(s);
    }
    if (!restore(event, workspacePath).success) return changed;
    // A task already receiving work via a different route must not be armed twice.
    const destinationKeys = (route?: WorkflowLayout) =>
      route
        ? workflowNodes(route)
            .slice(1)
            .map((n) => JSON.stringify([workspacePath, task.coordinatorSessionId, n.id]))
        : [];
    const keys = [...steps.map(key), ...destinationKeys(layout)];
    if (
      keys.some((k) => arming.has(k)) ||
      Array.from(watches.values()).some(
        (w) =>
          active(w) &&
          (w.plan.steps.some((s) => keys.includes(key(s))) ||
            (w.plan.steps[0].request.workspacePath === workspacePath &&
              w.plan.steps[0].request.task?.coordinatorSessionId === task.coordinatorSessionId &&
              destinationKeys(w.plan.graph?.layout).some((k) => keys.includes(k)))),
      )
    )
      return { success: false, message: 'This task already has a scheduled handoff to that session.' };
    keys.forEach((k) => arming.add(k));
    try {
      const approved: SavedWorkflow['steps'] = [];
      const initial = layout ? await snapshot(sessions, layout) : null;
      if (
        layout &&
        (!initial ||
          !titles ||
          titles.length !== initial.titles.length ||
          initial.titles.some((title, i) => title !== titles[i]))
      )
        return changed;
      for (const [i, session] of sessions.entries()) {
        if (initial) {
          const parent = initial.contexts[initial.nodes.findIndex((n) => n.id === session.request.task!.stepId)]!;
          approved.push({ ...steps[i], identity: parent.identity, criteria: parent.criteria });
          continue;
        }
        const before = await read(session);
        if (!before?.canArm || steps.slice(i + 1).some((s) => before.required.includes(s.request.task!.stepId)))
          return changed;
        approved.push({ ...steps[i], identity: before.identity, criteria: before.criteria });
      }
      for (const [i, session] of sessions.entries()) {
        const detail = persistent
          ? 'Saved workflow · ' +
            (i + 1) +
            ' of ' +
            steps.length +
            '. Resume when this project reopens on this device. All steps must be confirmed before saving.'
          : undefined;
        if (!session.current()) return changed;
        const node = initial?.nodes[i + 1];
        const route =
          node && initial
            ? [
                detail,
                'After ' + node.parents.join(' + ') + ' → ' + initial.titles[i + 1] + ' (' + node.id + ')',
                node.independent ? 'Break-off · finishes independently' : 'Required path',
              ].join('\n')
            : detail;
        if (!(await confirm(session, steps[i].automatic, route))) return cancelled;
      }
      if (initial && layout) {
        const fresh = await snapshot(sessions, layout);
        if (!fresh || fresh.criteria !== initial.criteria) return changed;
      }
      const latest = layout ? [] : await Promise.all(sessions.map(read));
      if (
        latest.some((x, i) => !x?.canArm || x.criteria !== approved[i].criteria) ||
        !sessions.every((s) => s.current())
      )
        return changed;
      const plan: SavedWorkflow = {
        id: randomUUID(),
        owner,
        steps: approved,
        graph:
          initial && layout
            ? { layout, criteria: initial.criteria, titles: initial.titles, queuedIds: [], acceptedIds: [] }
            : undefined,
        index: 0,
        state: 'waiting',
        message: 'Waiting for acceptance',
      };
      const storage = persistent ? workflowStore(owner, workspacePath) : undefined;
      storage?.save(plan);
      track({ plan, sessions, storage, state: 'waiting', message: plan.message, checking: false });
      return {
        success: true,
        message: 'Scheduled for ' + steps[0].request.target.title + '. Manage it in Scheduled handoffs.',
      };
    } finally {
      keys.forEach((k) => arming.delete(k));
    }
  }
  safeHandle(AUTOMATION_CHANNEL, async (event, raw: unknown) => {
    const parsed = automationRequest.safeParse(raw);
    if (!parsed.success) return changed;
    const input = parsed.data;
    try {
      if (input.action === 'restore') return restore(event, input.workspacePath);
      if (input.action === 'arm')
        return await arm(
          event,
          [{ request: input.request, automatic: input.automatic }, ...(input.next ?? [])],
          !!input.persistent,
          input.layout,
          input.titles,
        );
      if (input.action === 'list') {
        const items: HandoffWatch[] = [];
        for (const w of watches.values()) {
          if (current(w).event.sender !== event.sender) continue;
          if (!current(w).authorized()) detach(w);
          else items.push(item(w));
        }
        return { success: true, items };
      }
      const w = watches.get(input.id);
      if (!w || current(w).event.sender !== event.sender || !current(w).authorized() || w.state === 'sending')
        return changed;
      if (input.action === 'cancel') {
        w.storage?.remove(w.plan.id);
        detach(w);
        return { success: true, message: 'Removed.' };
      }
      if (w.plan.graph) {
        if (w.state !== 'ready' || w.checking || !input.stepId || !w.readyIds?.includes(input.stepId))
          return changed;
        w.checking = true;
        try {
          return await advance(w, input.stepId);
        } catch {
          if (attached(w) && active(w)) saveState(w, 'stopped', changed.message);
          return changed;
        } finally {
          w.checking = false;
        }
      }
      if (w.state !== 'ready' || w.plan.steps[w.plan.index].automatic || w.checking) return changed;
      return await send(w);
    } catch {
      return storageError;
    }
  });
}
