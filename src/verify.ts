import type { Runner } from './system/run.js';
import { findRejection, refusalText } from './routing/rejection.js';

// Watches a worker Orca just started and says whether its agent accepted the model. Orca does not check:
// worker-start reports the requested model as effective, and an agent that refuses it either exits (cursor,
// grok, antigravity) or prints the refusal and idles at its prompt without worker_done (codex, claude),
// which Orca shows as a live worker with nothing to do. In a structured (chat) worker the agent may never
// speak: Orca then reports the refusal itself, as an error note in the chat.

export type VerifyStatus = 'started' | 'reported' | 'rejected' | 'stalled' | 'failed' | 'unknown';

export interface Verdict {
  status: VerifyStatus;
  dispatchId: string;
  taskId?: string;
  agent?: string;
  /** The model id the worker was started with (what `--model` was given). */
  model?: string;
  /**
   * Every id Orca knows the launch by, `model` first, when there is more than one: Orca can report a launch
   * of `x-high` as model `x` with effort `high`.
   */
  launchIds?: string[];
  /** The agent's refusal, with `rejected`. */
  message?: string;
  /** What was seen, in one line. */
  detail: string;
  /** The last lines of the worker's output (its terminal, or its chat for a structured worker), with `stalled`, `failed` and `unknown`. */
  tail?: string[];
  /** With `unknown`: the agent sat idle and the task never showed in its terminal or chat, so the prompt was probably not sent yet. */
  unsent?: true;
  /** Orca commands that clean up the worker before a replacement starts, in order. */
  cleanup: string[][];
}

export interface VerifyOptions {
  /** Give up after this long, ms. */
  waitMs: number;
  /** An agent working this long without a refusal has accepted the model, ms. */
  workingMs?: number;
  pollMs?: number;
}

export interface VerifyDeps {
  run: Runner;
  sleep: (ms: number) => Promise<void>;
  clock: () => number;
}

interface Launch {
  agent?: string;
  /** The ids the launch is known by, the requested one first. */
  ids: string[];
  taskId?: string;
  /** A structured (chat session) worker: it has no terminal to read. */
  structured: boolean;
  /** The error Orca recorded for this worker (`worker.lastError`): what ended it, in the agent's or Orca's words. */
  lastError?: string;
}

/** Orca's report, in a structured worker's chat, of a model the agent could not use (`failure.kind: "modelUnavailable"`). */
interface Unavailable {
  /** What Orca wrote in the chat. */
  text: string;
  /**
   * What it logged with the failure (`failure.detail.text`), when it logged anything. In Orca 1.4.304 that is
   * the model id for a model the agent does not have, and can be the model's label ("GPT-6 Luna (high)"), a
   * stand-in ("this model") or the agent's own reply; Codex's `modelNotFound` logs nothing.
   */
  detail?: string;
}

interface Observation {
  activity?: string;
  outcome?: string;
  liveness?: string;
  stage?: string;
  /** The worker's output: its terminal, or what its agent wrote and what Orca reported going wrong in its chat. */
  tail: string[];
  /** The models Orca reported the agent could not use, from a chat. */
  unavailable: Unavailable[];
  /** The task reached the agent: Orca's header is in its terminal, or its chat has a message. */
  prompted: boolean;
}

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string; code?: string };

function orcaResult(stdout: string, code: number | null, error?: string): Parsed<any> {
  try {
    const data = JSON.parse(stdout);
    if (data?.ok === true) return { ok: true, value: data.result ?? {} };
    const e = data?.error;
    const name = typeof e?.code === 'string' ? { code: e.code as string } : {};
    return { ok: false, error: typeof e === 'string' ? e : e?.message ?? e?.code ?? 'orca reported an error', ...name };
  } catch {
    return { ok: false, error: error ?? (code === 0 ? 'orca printed no JSON' : `orca exited with code ${code}`) };
  }
}

const str = (x: unknown): string | undefined => (typeof x === 'string' && x !== '' ? x : undefined);

/**
 * `orca orchestration worker-show --full --json`: the launch (agent, model ids), the Task and the kind of worker.
 * Orca keeps the id it was asked for as `requested` and may report it split as `effective` (`x-high` as model `x`,
 * effort `high`): both name the launch, the requested id first. The worker's own last error is kept; the
 * Dispatch's `lastFailure` is not read: it is Orca's account of the Dispatch, not the agent on its model.
 */
export function parseWorkerShow(stdout: string, code: number | null = 0, error?: string): Parsed<Launch> {
  const r = orcaResult(stdout, code, error);
  if (!r.ok) return r;
  const options = r.value.worker?.startOptions ?? {};
  const requested = options.launch?.requested ?? {};
  const effective = options.launch?.effective ?? {};
  const ids = [str(requested.model), str(effective.model)].filter((id): id is string => id !== undefined);
  const failure = r.value.worker?.lastError;
  const lastError = str(failure) ?? str(failure?.message);
  return {
    ok: true,
    value: {
      agent: str(effective.agent) ?? str(requested.agent) ?? str(options.agent),
      ids: [...new Set(ids)],
      taskId: str(r.value.dispatch?.taskId) ?? str(r.value.dispatch?.task_id) ?? str(r.value.taskId),
      structured: options.mode?.mode === 'structured',
      ...(lastError ? { lastError } : {}),
    },
  };
}

/** The header Orca puts on a worker's prompt. Without it in the terminal, the agent has not been given the task. */
const TASK_HEADER = /===\s*TASK\s*===/;

/** The kind Orca gives a failure it reports on a chat block (`failure.kind`), such as `modelUnavailable`. */
const failureKind = (b: any): string | undefined => str(b?.failure?.kind);

/**
 * The `text` blocks of a structured worker's chat that say how its agent is doing: what the agent itself
 * wrote, and what Orca reported going wrong with it. Orca files such an error as a `system` message whose
 * text block has `tone: "error"` or a `failure` with its kind (1.4.304: a refused model comes this way, with
 * no message of the agent at all). Nothing else is read. The task (a `user` message) can quote anything, the
 * agent's reasoning weighs things it will not say, and tool calls, tool results and the other `system` notes,
 * which carry a command's output, are whatever the worker happened to read: none of them is the agent
 * speaking, or Orca speaking of it.
 */
function chatBlocks(messages: readonly any[]): { text: string; failure?: any }[] {
  const blocks: { text: string; failure?: any }[] = [];
  for (const m of messages) {
    const own = m?.role === 'assistant' || m?.role === 'agent';
    if ((!own && m?.role !== 'system') || !Array.isArray(m.blocks)) continue;
    for (const b of m.blocks) {
      if (b?.type !== 'text' || typeof b.text !== 'string') continue;
      if (own || b.tone === 'error' || failureKind(b) !== undefined) blocks.push(b);
    }
  }
  return blocks;
}

/**
 * Orca's report that the agent could not use the launched model (known by `ids`), in Orca's words: a
 * `modelUnavailable` failure in the worker's own chat. The kind is Orca's own record of the failure, so its
 * wording need not be a known refusal phrase, and it need not name the model: Codex's `modelNotFound` comes
 * with no detail and the text "Codex couldn't use the selected model." Only a report whose detail is another
 * model's id (one word that is none of the launch ids) is not about this launch.
 */
function findUnavailable(ids: readonly string[], reports: readonly Unavailable[]): string | undefined {
  if (ids.length === 0) return undefined;
  const names = (text: string): boolean => ids.some((id) => text.toLowerCase().includes(id.toLowerCase()));
  const otherModel = (detail: string | undefined): boolean => detail !== undefined && !/\s/.test(detail) && !names(detail);
  const report = reports.find((r) => names(r.text) || !otherModel(r.detail));
  return report ? refusalText(report.text.replace(/\s*[\r\n]+\s*/g, ' ').trim()) || undefined : undefined;
}

/**
 * `orca orchestration worker-read --json`: the fleet projection, and the worker's output. A terminal worker
 * has `terminal.tail`; a structured worker (or a released terminal) has `transcript.messages` instead.
 */
export function parseWorkerRead(stdout: string, code: number | null = 0, error?: string): Parsed<Observation> {
  const r = orcaResult(stdout, code, error);
  if (!r.ok) return r;
  const p = r.value.projection ?? {};
  const terminal = r.value.terminal;
  const messages: unknown[] = Array.isArray(r.value.transcript?.messages) ? r.value.transcript.messages : [];
  const blocks = terminal ? [] : chatBlocks(messages);
  const tail: string[] = terminal
    ? (Array.isArray(terminal.tail) ? terminal.tail.filter((l: unknown): l is string => typeof l === 'string') : [])
    : blocks.flatMap((b) => b.text.split(/\r?\n/));
  const unavailable: Unavailable[] = blocks
    .filter((b) => failureKind(b) === 'modelUnavailable' && b.text.trim() !== '')
    .map((b) => {
      const detail = (str(b.failure.detail?.text) ?? str(b.failure.detail))?.trim();
      return { text: b.text, ...(detail ? { detail } : {}) };
    });
  // Orca clips a long chat message, so its task header cannot be relied on there: any message means the chat began.
  const prompted = terminal ? tail.some((l) => TASK_HEADER.test(l)) : messages.length > 0;
  return {
    ok: true,
    value: { activity: p.stage?.activity, outcome: p.outcome, liveness: p.liveness?.verdict, stage: p.stage?.detail, tail, unavailable, prompted },
  };
}

/** Orca refusing `--full` because this version does not have it (older versions print the full record anyway). */
const fullUnknown = (r: { error: string; code?: string }): boolean => r.code === 'invalid_argument' || /unknown (flag|option|argument)/i.test(r.error);

/** Orca saying the worker has no terminal to read: a structured worker, or a terminal that was released. */
const noTerminal = (r: { error: string; code?: string }): boolean => r.code === 'archive_unavailable' || /no terminal output|terminal output was released/i.test(r.error);

const lastLines = (tail: string[], n = 12): string[] => tail.map((l) => l.trimEnd()).filter((l) => l.trim() !== '').slice(-n);

export async function verifyWorker(dispatchId: string, deps: VerifyDeps, opts: VerifyOptions): Promise<Verdict> {
  const waitMs = Math.min(60_000, Math.max(0, opts.waitMs));
  const deadline = deps.clock() + waitMs;
  const remaining = () => Math.max(0, deadline - deps.clock());
  const timeoutDetail = `no verdict within ${waitMs / 1000}s`;
  if (waitMs === 0) return { status: 'unknown', dispatchId, detail: timeoutDetail, cleanup: [] };
  const workingMs = opts.workingMs ?? 8_000;
  const pollMs = opts.pollMs ?? 1_500;
  const orca = (args: string[]) => deps.run('orca', ['orchestration', ...args, '--dispatch', dispatchId, '--json'], { timeoutMs: Math.min(20_000, remaining()) });
  const stop = ['orca', 'orchestration', 'worker-stop', '--dispatch', dispatchId, '--json'];
  const release = ['orca', 'orchestration', 'worker-release', '--dispatch', dispatchId, '--json'];

  // Orca's short view has no launch: ask for the full record, and for the plain one where --full is not known.
  let full = true;
  const show = async (): Promise<Parsed<Launch>> => {
    const shown = await orca(full ? ['worker-show', '--full'] : ['worker-show']);
    const parsed = parseWorkerShow(shown.stdout, shown.code, shown.error);
    if (parsed.ok || !full || !fullUnknown(parsed)) return parsed;
    full = false;
    return show();
  };
  const launch = await show();
  if (!launch.ok) return { status: 'unknown', dispatchId, detail: `orca worker-show failed: ${launch.error}`, cleanup: [] };
  const { agent, ids, taskId } = launch.value;
  const model = ids[0];
  const base = {
    dispatchId, ...(taskId ? { taskId } : {}), ...(agent ? { agent } : {}), ...(model ? { model } : {}),
    ...(ids.length > 1 ? { launchIds: ids } : {}),
  };

  // A structured worker has a chat and no terminal. A terminal worker is read from its terminal, where an
  // agent's refusal is printed, for as long as it has one.
  let source: 'terminal' | 'auto' = launch.value.structured ? 'auto' : 'terminal';
  let tail: string[] = [];
  // A worker that never got as far as a terminal line or a chat message can still have said why: Orca keeps
  // the error that ended it on the worker's record.
  const errorLines = (text: string | undefined): string[] => (text ? text.split(/\r?\n/) : []);
  let workerError = errorLines(launch.value.lastError);
  // Orca's own reports of a model the agent could not use, from the chat.
  let unavailable: Unavailable[] = [];
  const refusal = (): string | undefined => {
    for (const id of ids) {
      const message = findRejection(id, tail) ?? findRejection(id, workerError);
      if (message) return message;
    }
    return findUnavailable(ids, unavailable);
  };
  let failureRead = false;
  let workingSince: number | undefined;
  let doneSince: number | undefined;
  let lastError: string | undefined;
  let promptSeen = false;
  for (;;) {
    if (remaining() === 0) {
      const unsent = !lastError && doneSince !== undefined && !promptSeen;
      const detail = lastError ? `orca worker-read failed: ${lastError}`
        : !unsent ? timeoutDetail
        : source === 'terminal' ? `the agent is idle and the task is not in its terminal after ${waitMs / 1000}s: the prompt was probably not sent yet`
        : `the agent is idle and its chat has no messages after ${waitMs / 1000}s: the task was probably not delivered yet`;
      return { ...base, status: 'unknown', detail, ...(tail.length ? { tail: lastLines(tail) } : {}), ...(unsent ? { unsent: true as const } : {}), cleanup: [] };
    }
    const read = await orca(['worker-read', '--source', source, '--limit', '80']);
    const obs = parseWorkerRead(read.stdout, read.code, read.error);
    const now = deps.clock();
    if (!obs.ok) {
      if (source === 'terminal' && noTerminal(obs)) {
        // Nothing to wait for: read what Orca does have, at once.
        source = 'auto';
        continue;
      }
      lastError = obs.error;
    } else {
      lastError = undefined;
      const o = obs.value;
      // An exited terminal can come back empty: keep the last output that was seen.
      if (o.tail.length > 0) tail = o.tail;
      if (o.unavailable.length > 0) unavailable = o.unavailable;
      promptSeen ||= o.prompted;
      const settled = o.liveness === 'exited' || o.outcome === 'failed';
      let message = refusal();
      if (!message && settled && o.outcome !== 'succeeded' && !failureRead && remaining() > 0) {
        // The record read at the start is from before the worker ended: its error is written as it ends.
        failureRead = true;
        const ended = await show();
        if (ended.ok && ended.value.lastError) {
          workerError = errorLines(ended.value.lastError);
          message = refusal();
        }
      }
      if (message) {
        return { ...base, status: 'rejected', message, detail: `${agent ?? 'the agent'} refused ${model}`, cleanup: settled ? [release] : [stop, release] };
      }
      if (o.outcome === 'succeeded') return { ...base, status: 'reported', detail: 'the worker already reported worker_done', cleanup: [] };
      if (settled) {
        const why = o.stage ? ` (${o.stage.replace(/_/g, ' ')})` : '';
        return { ...base, status: 'failed', detail: `the worker ended without worker_done${why}`, tail: lastLines(tail.length ? tail : workerError), cleanup: [release] };
      }
      workingSince = o.activity === 'working' ? (workingSince ?? now) : undefined;
      if (workingSince !== undefined && now - workingSince >= workingMs) {
        return { ...base, status: 'started', detail: `working for ${Math.round((now - workingSince) / 1000)}s with no refusal`, cleanup: [] };
      }
      // The agent's turn ended without worker_done: a refusal not recognized, an error, or a question in its own prompt.
      // An agent idle with no task in its terminal or chat has not been given the task yet: keep polling,
      // since Orca can deliver the prompt late.
      doneSince = o.activity === 'done' && o.outcome === 'in_progress' ? (doneSince ?? now) : undefined;
      if (doneSince !== undefined && promptSeen && now - doneSince >= 3_000) {
        return { ...base, status: 'stalled', detail: 'the agent stopped without worker_done', tail: lastLines(tail), cleanup: [] };
      }
    }
    await deps.sleep(Math.min(pollMs, remaining()));
  }
}
