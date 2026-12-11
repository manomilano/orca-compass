import { describe, expect, it } from 'vitest';
import type { RunResult } from '../src/system/run.js';
import { findReservation, type Reservation } from '../src/routing/reservations.js';
import { parseWorkerRead, parseWorkerShow, verifyWorker, type VerifyDeps } from '../src/verify.js';

// Shapes as Orca 1.4.304 prints them (read live, trimmed to the fields verify uses).

/** `worker-show --json`: the short view. No launch, no worker, no dispatch. */
const concise = JSON.stringify({
  ok: true,
  result: { dispatchId: 'ctx_1', taskId: 'task_1', runId: 'run_1', state: 'ready', stage: 'dispatched', liveness: 'live', terminal: 'structworker_1', terminalState: 'active', workspace: 'w', waitingOnHuman: 'unknown' },
});

interface Launch { model: string | null; effort?: string | null }
/** What Orca recorded going wrong: on the worker (`lastError`) and on its Dispatch (`lastFailure`). */
interface Errors { lastError?: unknown; lastFailure?: unknown }
/** `worker-show --full --json`. */
const full = (agent: string, requested: Launch, effective: Launch = requested, mode: 'structured' | 'terminal' = 'structured', errors: Errors = {}) => JSON.stringify({
  id: 'x', ok: true, _meta: { runtimeId: 'r' },
  result: {
    dispatch: { id: 'ctx_1', taskId: 'task_1', task_id: 'task_1', status: 'dispatched', lastFailure: errors.lastFailure ?? null },
    worker: { dispatchId: 'ctx_1', lastError: errors.lastError ?? null, startOptions: { mode: { mode, preferred: mode }, agent, launch: { requested: { agent, effort: null, ...requested }, effective: { agent, effort: null, ...effective } } } },
    projection: { provider: null },
    terminal: null,
  },
});

const refused = (code: string, message: string) => JSON.stringify({ ok: false, error: { code, message } });
const NO_TERMINAL = refused('archive_unavailable', 'Worker Dispatch ctx_1 has no terminal output; read it with --source auto or --source transcript.');

interface Block { type: string; text?: string; output?: string; input?: unknown; tone?: string; failure?: unknown }
interface Message { role: string; blocks: Block[] }
interface Frame { activity?: string; outcome?: string; liveness?: string; detail?: string; messages?: Message[] }
const text = (role: string, ...lines: string[]): Message => ({ role, blocks: [{ type: 'text', text: lines.join('\n') }] });
/** Orca clips a long first message before the task header. */
const TASK = text('user', 'You are a worker.', 'Rules …', '… (truncated)');
/** `worker-read --source auto --json` of a structured worker: a transcript, no `terminal`. */
const chat = (f: Frame) => JSON.stringify({
  ok: true,
  result: {
    dispatchId: 'ctx_1', source: 'transcript', provider: 'antigravity', fallbackReason: null, archived: false,
    transcript: { messages: (f.messages ?? []).map((m, i) => ({ id: `m${i}`, timestamp: i, source: 'transcript', ...m })), nextCursor: 'c', limited: false, returnedMessageCount: (f.messages ?? []).length },
    projection: { stage: { activity: f.activity ?? 'unknown', detail: f.detail ?? 'input_accepted' }, outcome: f.outcome ?? 'in_progress', liveness: { verdict: f.liveness ?? 'live' } },
  },
});

/** A fake Orca answering by command and flags; one chat frame per auto read (the last repeats); 1.5s per poll. */
function fake(answer: { show: (args: string[]) => string; terminal?: string }, frames: Frame[]) {
  let t = 0;
  let i = 0;
  const calls: string[][] = [];
  const sleeps: number[] = [];
  const out = (stdout: string): RunResult => ({ code: stdout.includes('"ok":false') ? 1 : 0, stdout, stderr: '' });
  const deps: VerifyDeps = {
    run: async (_cmd, args): Promise<RunResult> => {
      calls.push(args);
      if (args[1] === 'worker-show') return out(answer.show(args));
      if (args[args.indexOf('--source') + 1] === 'terminal') return out(answer.terminal ?? NO_TERMINAL);
      return out(chat(frames[Math.min(i++, frames.length - 1)]));
    },
    sleep: async (ms) => {
      sleeps.push(ms);
      t += ms;
    },
    clock: () => t,
  };
  return { deps, calls, sleeps };
}

const sonnetHigh = () => full('antigravity', { model: 'claude-sonnet-5-5-high' }, { model: 'claude-sonnet-5-5', effort: 'high' });
const opts = { waitMs: 45_000 };
const working = { activity: 'working', messages: [TASK, text('assistant', 'Reading the files.')] };

describe('verifyWorker on Orca 1.4.304', () => {
  it('asks for the full record, and reads a structured worker from its chat at once', async () => {
    const { deps, calls } = fake({ show: sonnetHigh }, [working]);
    const v = await verifyWorker('ctx_1', deps, opts);
    expect(v).toEqual({
      status: 'started', dispatchId: 'ctx_1', taskId: 'task_1', agent: 'antigravity', model: 'claude-sonnet-5-5-high',
      launchIds: ['claude-sonnet-5-5-high', 'claude-sonnet-5-5'], detail: 'working for 9s with no refusal', cleanup: [],
    });
    expect(calls[0]).toEqual(['orchestration', 'worker-show', '--full', '--dispatch', 'ctx_1', '--json']);
    expect(calls[1]).toEqual(['orchestration', 'worker-read', '--source', 'auto', '--limit', '80', '--dispatch', 'ctx_1', '--json']);
    expect(calls.some((c) => c.includes('terminal'))).toBe(false);
  });

  it('falls back to the plain record where --full is not known', async () => {
    const plain = full('codex', { model: 'gpt-6-luna' }, undefined, 'terminal');
    const { deps, calls } = fake({
      show: (args) => (args.includes('--full') ? refused('invalid_argument', 'Unknown flag --full for command: orchestration worker-show') : plain),
      terminal: JSON.stringify({ ok: true, result: { terminal: { tail: ['=== TASK ===', 'x'] }, projection: { stage: { activity: 'working' }, outcome: 'in_progress', liveness: { verdict: 'live' } } } }),
    }, []);
    expect(await verifyWorker('ctx_1', deps, opts)).toMatchObject({ status: 'started', agent: 'codex', model: 'gpt-6-luna' });
    expect(calls.slice(0, 2).map((c) => c.slice(1, 3))).toEqual([['worker-show', '--full'], ['worker-show', '--dispatch']]);
    expect(calls[2]).toContain('terminal');
  });

  it('does not retry without --full for any other failure', async () => {
    const { deps, calls } = fake({ show: () => refused('dispatch_not_found', 'Worker Dispatch ctx_9 was not found.') }, []);
    expect(await verifyWorker('ctx_9', deps, opts)).toEqual({ status: 'unknown', dispatchId: 'ctx_9', detail: 'orca worker-show failed: Worker Dispatch ctx_9 was not found.', cleanup: [] });
    expect(calls).toHaveLength(1);
  });

  it('keeps the Task from the short view when that is all Orca gives', async () => {
    const { deps } = fake({ show: () => concise }, [{ outcome: 'succeeded', liveness: 'exited', messages: [TASK] }]);
    expect(await verifyWorker('ctx_1', deps, opts)).toEqual({ status: 'reported', dispatchId: 'ctx_1', taskId: 'task_1', detail: 'the worker already reported worker_done', cleanup: [] });
  });

  it('switches to the chat without waiting when the terminal read is refused for good', async () => {
    // Not marked structured (an older record, or a terminal that was released): the terminal is tried first.
    const { deps, calls, sleeps } = fake({ show: () => full('codex', { model: 'gpt-6-luna' }, undefined, 'terminal') }, [{ outcome: 'succeeded', liveness: 'exited', messages: [TASK] }]);
    expect(await verifyWorker('ctx_1', deps, opts)).toMatchObject({ status: 'reported' });
    expect(calls.slice(1).map((c) => c[3])).toEqual(['terminal', 'auto']);
    expect(sleeps).toEqual([]);
  });

  it.each([
    ['its message', refused('some_other_code', 'Dispatch ctx_1 keeps its transcript only; terminal output was released.'), true],
    ['another failure', refused('worker_identity_changed', 'Worker Dispatch ctx_1 no longer resolves to its exact process.'), false],
  ])('knows a terminal that cannot be read by %s', async (_name, terminal, switches) => {
    const { deps, calls } = fake({ show: () => full('codex', { model: 'gpt-6-luna' }, undefined, 'terminal'), terminal }, [working]);
    const v = await verifyWorker('ctx_1', deps, { waitMs: 12_000 });
    expect(v.status).toBe(switches ? 'started' : 'unknown');
    expect(calls.some((c) => c.includes('auto'))).toBe(switches);
    if (!switches) expect(v.detail).toBe('orca worker-read failed: Worker Dispatch ctx_1 no longer resolves to its exact process.');
  });

  it('finds a refusal the agent wrote in its chat, under either id, and names the requested one', async () => {
    const line = 'invalid model selection (--model "claude-sonnet-5-5"): model claude-sonnet-5-5 is not recognized as a known model';
    const { deps } = fake({ show: sonnetHigh }, [{ activity: 'done', messages: [TASK, text('assistant', 'Starting.', line)] }]);
    const v = await verifyWorker('ctx_1', deps, opts);
    expect(v).toMatchObject({ status: 'rejected', agent: 'antigravity', model: 'claude-sonnet-5-5-high', detail: 'antigravity refused claude-sonnet-5-5-high' });
    expect(v.message).toContain('claude-sonnet-5-5');
    expect(v.cleanup.map((c) => c[2])).toEqual(['worker-stop', 'worker-release']);
  });

  it('never takes the task text, the reasoning or tool output for the agent refusing', async () => {
    const line = 'Cannot use this model: claude-sonnet-5-5-high. Available models: auto';
    const messages: Message[] = [
      text('user', `Explain this error: ${line}`),
      text('reasoning', line),
      { role: 'assistant', blocks: [{ type: 'tool-call', input: { command: `echo ${line}` } }, { type: 'tool-result', output: line }] },
      { role: 'tool', blocks: [{ type: 'text', text: line }] },
      // As Orca 1.4.304 files a background command's output: a `system` message with a text block.
      { role: 'system', blocks: [{ type: 'text', text: line }, { type: 'background-task' }] },
      text('assistant', 'Looking at that error now.'),
    ];
    const { deps } = fake({ show: sonnetHigh }, [{ activity: 'working', messages }]);
    expect(await verifyWorker('ctx_1', deps, opts)).toMatchObject({ status: 'started' });
    expect(parseWorkerRead(chat({ messages }))).toMatchObject({ ok: true, value: { tail: ['Looking at that error now.'], prompted: true } });
  });

  it('does not take "couldn\'t use" in what the agent writes for a refusal, in a chat or in a terminal', async () => {
    const prose: [agent: string, model: string, lines: string[]][] = [
      // A commit subject, with Cursor's model `auto` inside "autofill".
      ['cursor', 'auto', ['Fix: users couldn\'t use autofill on the login form.']],
      // The worker explaining itself, naming its own model.
      ['claude', 'claude-opus-5-5', ['I couldn\'t use claude-opus-5-5 there because the fixture pins Sonnet.']],
      // Two lines that only together have the model and the words.
      ['claude', 'claude-opus-5-5', ['Running on claude-opus-5-5 as asked.', 'I couldn\'t use the Grep tool, so I read the files one by one.']],
    ];
    for (const [agent, model, lines] of prose) {
      const messages = [TASK, text('assistant', ...lines)];
      const show = () => full(agent, { model });
      expect(await verifyWorker('ctx_1', fake({ show }, [{ activity: 'working', messages }]).deps, opts)).toMatchObject({ status: 'started', agent, model });
      const idle = await verifyWorker('ctx_1', fake({ show }, [{ activity: 'done', messages }]).deps, opts);
      expect(idle).toMatchObject({ status: 'stalled', tail: lines, cleanup: [] });
      expect(idle.message).toBeUndefined();
      const terminal = JSON.stringify({ ok: true, result: { terminal: { tail: ['=== TASK ===', ...lines] }, projection: { stage: { activity: 'working' }, outcome: 'in_progress', liveness: { verdict: 'live' } } } });
      const typed = fake({ show: () => full(agent, { model }, undefined, 'terminal'), terminal }, []);
      expect(await verifyWorker('ctx_1', typed.deps, opts)).toMatchObject({ status: 'started', agent, model });
    }
    // Orca's whole sentence is still a refusal by its words alone: here in an error note with no failure record.
    const said = 'Claude couldn\'t use claude-opus-5-5. Pick another model and send again.';
    const note: Message = { role: 'system', blocks: [{ type: 'text', text: said, tone: 'error' }] };
    const refused = await verifyWorker('ctx_1', fake({ show: () => full('claude', { model: 'claude-opus-5-5' }) }, [{ activity: 'done', messages: [TASK, note] }]).deps, opts);
    expect(refused).toMatchObject({ status: 'rejected', agent: 'claude', model: 'claude-opus-5-5', message: said });
  });

  it('a structured turn that ends without worker_done is stalled though the task header was clipped', async () => {
    const { deps } = fake({ show: sonnetHigh }, [{ activity: 'done', messages: [TASK, text('assistant', 'Which branch should I use?', '')] }]);
    const v = await verifyWorker('ctx_1', deps, opts);
    expect(v).toMatchObject({ status: 'stalled', detail: 'the agent stopped without worker_done', tail: ['Which branch should I use?'] });
  });

  it('an idle structured worker with an empty chat was not given the task', async () => {
    const { deps } = fake({ show: sonnetHigh }, [{ activity: 'done', messages: [] }]);
    const v = await verifyWorker('ctx_1', deps, { waitMs: 9_000 });
    expect(v).toMatchObject({ status: 'unknown', unsent: true, cleanup: [] });
    expect(v.detail).toBe('the agent is idle and its chat has no messages after 9s: the task was probably not delivered yet');
    expect(v.tail).toBeUndefined();
  });

  it('a structured worker that ended is failed, with what it last said', async () => {
    const { deps } = fake({ show: sonnetHigh }, [{ outcome: 'failed', liveness: 'exited', detail: 'settled', messages: [TASK, text('assistant', 'I could not finish.')] }]);
    expect(await verifyWorker('ctx_1', deps, opts)).toMatchObject({ status: 'failed', detail: 'the worker ended without worker_done (settled)', tail: ['I could not finish.'], cleanup: [['orca', 'orchestration', 'worker-release', '--dispatch', 'ctx_1', '--json']] });
  });
});

describe('an error Orca reports in the chat (a system message)', () => {
  const FAKE = 'claude-fake-nonexistent-999';
  const SAID = "Claude couldn't use claude-fake-nonexistent-999. Pick another model and send again.";
  /** A chat block as Orca files an agent's failure: `tone: "error"` and the failure with its kind. */
  const failure = (words: string, kind: string, detail?: string): Block => ({
    type: 'text', text: words, tone: 'error', failure: { kind, account: 'system', ...(detail ? { detail: { text: detail, audience: 'log' } } : {}) },
  });
  /** Read live from Orca 1.4.304 (Dispatch ctx_28376d5af5ae): a claude worker started with a model that does not exist. */
  const LIVE: Message = { role: 'system', blocks: [failure(SAID, 'modelUnavailable', FAKE)] };
  const claude = () => full('claude', { model: FAKE });
  /** The worker as Orca left it: idle at the end of a turn nobody took, with `worker.lastError` null. */
  const idle = (...messages: Message[]): Frame => ({ activity: 'done', messages: [TASK, ...messages] });

  it('a refused model is rejected, though the agent wrote nothing and worker.lastError is null', async () => {
    const { deps, calls } = fake({ show: claude }, [idle(LIVE)]);
    const v = await verifyWorker('ctx_1', deps, opts);
    expect(v).toEqual({
      status: 'rejected', dispatchId: 'ctx_1', taskId: 'task_1', agent: 'claude', model: FAKE, message: SAID,
      detail: `claude refused ${FAKE}`,
      cleanup: [['orca', 'orchestration', 'worker-stop', '--dispatch', 'ctx_1', '--json'], ['orca', 'orchestration', 'worker-release', '--dispatch', 'ctx_1', '--json']],
    });
    // At the first read: nothing to wait for.
    expect(calls.map((c) => c[1])).toEqual(['worker-show', 'worker-read']);
  });

  it('is still rejected once that worker was stopped and archived, and is only released', async () => {
    const archived: Frame = { activity: 'unknown', outcome: 'stopped', liveness: 'exited', detail: 'process_stopped', messages: [TASK, LIVE] };
    const { deps } = fake({ show: claude }, [archived]);
    const v = await verifyWorker('ctx_1', deps, opts);
    expect(v).toMatchObject({ status: 'rejected', agent: 'claude', model: FAKE, message: SAID });
    expect(v.cleanup.map((c) => c[2])).toEqual(['worker-release']);
    expect(v.tail).toBeUndefined();
  });

  it('the failure kind is enough when the words are not a known refusal, with the model in the text or in the detail', async () => {
    const reworded = 'Claude is not able to run with the chosen model.';
    const byDetail = fake({ show: claude }, [idle({ role: 'system', blocks: [failure(reworded, 'modelUnavailable', FAKE)] })]);
    expect(await verifyWorker('ctx_1', byDetail.deps, opts)).toMatchObject({ status: 'rejected', message: reworded });
    const byText = fake({ show: claude }, [idle({ role: 'system', blocks: [failure(`Pick another model.\nNot available here: ${FAKE}.`, 'modelUnavailable')] })]);
    expect(await verifyWorker('ctx_1', byText.deps, opts)).toMatchObject({ status: 'rejected', message: `Pick another model. Not available here: ${FAKE}.` });
    // Without `tone`, and under the id Orca reports for the launch: the requested id is the one named.
    const untoned: Block = { type: 'text', text: reworded, failure: { kind: 'modelUnavailable', detail: { text: 'claude-sonnet-5-5' } } };
    const effective = fake({ show: sonnetHigh }, [idle({ role: 'system', blocks: [untoned] })]);
    expect(await verifyWorker('ctx_1', effective.deps, opts)).toMatchObject({ status: 'rejected', model: 'claude-sonnet-5-5-high', message: reworded });
    // The agent's own message can carry it too.
    const own = fake({ show: claude }, [idle({ role: 'assistant', blocks: [failure(reworded, 'modelUnavailable', FAKE)] })]);
    expect(await verifyWorker('ctx_1', own.deps, opts)).toMatchObject({ status: 'rejected', message: reworded });
  });

  it('a model the report does not name is not this launch refused: the report is in the tail', async () => {
    const other = 'Claude is not able to run with claude-other-1.';
    const { deps } = fake({ show: claude }, [idle({ role: 'system', blocks: [failure(other, 'modelUnavailable', 'claude-other-1')] })]);
    const v = await verifyWorker('ctx_1', deps, opts);
    expect(v).toMatchObject({ status: 'stalled', tail: [other], cleanup: [] });
    expect(v.message).toBeUndefined();
  });

  describe('a report that names no model (Codex\'s modelNotFound)', () => {
    // As the reviewer read it from Orca 1.4.304: the kind and nothing else, and a text with no model id in it.
    const GENERIC = 'Codex couldn\'t use the selected model. Pick another model and send again.';
    const codex = () => full('codex', { model: 'gpt-6-luna' });
    const bare: Block = { type: 'text', text: GENERIC, tone: 'error', failure: { kind: 'modelUnavailable' } };
    const reported = (block: Block) => verifyWorker('ctx_1', fake({ show: codex }, [idle({ role: 'system', blocks: [block] })]).deps, opts);

    it('is the launched model refused, with no detail at all', async () => {
      expect(await reported(bare)).toEqual({
        status: 'rejected', dispatchId: 'ctx_1', taskId: 'task_1', agent: 'codex', model: 'gpt-6-luna', message: GENERIC,
        detail: 'codex refused gpt-6-luna',
        cleanup: [['orca', 'orchestration', 'worker-stop', '--dispatch', 'ctx_1', '--json'], ['orca', 'orchestration', 'worker-release', '--dispatch', 'ctx_1', '--json']],
      });
      expect(parseWorkerRead(chat({ messages: [TASK, { role: 'system', blocks: [bare] }] }))).toMatchObject({ ok: true, value: { tail: [GENERIC], unavailable: [{ text: GENERIC }] } });
      // Under either id of a launch Orca reports split, the requested one is named.
      const split = await verifyWorker('ctx_1', fake({ show: sonnetHigh }, [idle({ role: 'system', blocks: [bare] })]).deps, opts);
      expect(split).toMatchObject({ status: 'rejected', agent: 'antigravity', model: 'claude-sonnet-5-5-high', message: GENERIC });
    });

    it.each([
      ['an empty string', ''], ['blanks', '   '], ['an object with no text', { audience: 'log' }], ['an object with an empty text', { text: '', audience: 'log' }],
      ['an object with a blank text', { text: '  ' }], ['null', null],
    ] as [string, unknown][])('an empty detail (%s) is no detail', async (_name, detail) => {
      const block: Block = { ...bare, failure: { kind: 'modelUnavailable', account: 'system', detail } };
      expect(await reported(block)).toMatchObject({ status: 'rejected', model: 'gpt-6-luna', message: GENERIC });
      const parsed = parseWorkerRead(chat({ messages: [TASK, { role: 'system', blocks: [block] }] }));
      expect(parsed.ok && parsed.value.unavailable).toEqual([{ text: GENERIC }]);
    });

    it('is not, when the detail is the id of another model', async () => {
      const other = failure(GENERIC, 'modelUnavailable', 'gpt-6-terra');
      const v = await reported(other);
      expect(v).toMatchObject({ status: 'stalled', agent: 'codex', model: 'gpt-6-luna', tail: [GENERIC], cleanup: [] });
      expect(v.message).toBeUndefined();
      // Nor once that worker has ended: it failed, with the report as its tail.
      const ended: Frame = { outcome: 'failed', liveness: 'exited', detail: 'settled', messages: [TASK, { role: 'system', blocks: [other] }] };
      const failed = await verifyWorker('ctx_1', fake({ show: codex }, [ended]).deps, opts);
      expect(failed).toMatchObject({ status: 'failed', tail: [GENERIC] });
      expect(failed.message).toBeUndefined();
      // None of several launch ids either; with one of them, it is this launch.
      const split = (detail: string) => verifyWorker('ctx_1', fake({ show: sonnetHigh }, [idle({ role: 'system', blocks: [failure(GENERIC, 'modelUnavailable', detail)] })]).deps, opts);
      expect((await split('claude-opus-5-5')).status).toBe('stalled');
      expect(await split('claude-sonnet-5-5')).toMatchObject({ status: 'rejected', model: 'claude-sonnet-5-5-high' });
      expect(await split('Claude-Sonnet-5-5-High')).toMatchObject({ status: 'rejected', model: 'claude-sonnet-5-5-high' });
    });

    it.each([
      ['the model\'s label with its effort', 'GPT-6 Luna (high)'], ['a stand-in', 'this model'], ['the agent\'s reply', 'Model not found for this account'],
    ])('is, when the detail is %s and not a model id', async (_name, detail) => {
      expect(await reported(failure(GENERIC, 'modelUnavailable', detail))).toMatchObject({ status: 'rejected', model: 'gpt-6-luna', message: GENERIC });
    });

    it('is nothing without a launched model to name', async () => {
      // Orca's short view gives no launch: there is no model to call refused, so the report is only the tail.
      const v = await verifyWorker('ctx_1', fake({ show: () => concise }, [idle({ role: 'system', blocks: [bare] })]).deps, opts);
      expect(v).toMatchObject({ status: 'stalled', tail: [GENERIC] });
      expect(v.message).toBeUndefined();
    });
  });

  it.each([
    ['a rate limit', failure(`Claude hit its usage limit on ${FAKE}. It resets at 9pm.`, 'rateLimited', FAKE)],
    ['a network error with no failure record', { type: 'text', text: `Could not reach Claude (${FAKE}): connection reset.`, tone: 'error' }],
    ['a failure with no tone', { type: 'text', text: `Claude stopped responding on ${FAKE}.`, failure: { kind: 'processExited' } }],
  ] as [string, Block][])('any other error (%s) is not a refusal, and is the tail of a stalled or failed worker', async (_name, block) => {
    const note: Message = { role: 'system', blocks: [block] };
    const stalled = await verifyWorker('ctx_1', fake({ show: claude }, [idle(note)]).deps, opts);
    expect(stalled).toMatchObject({ status: 'stalled', detail: 'the agent stopped without worker_done', tail: [block.text], cleanup: [] });
    expect(stalled.message).toBeUndefined();
    const ended: Frame = { outcome: 'failed', liveness: 'exited', detail: 'settled', messages: [TASK, text('assistant', 'Starting.'), note] };
    const failed = await verifyWorker('ctx_1', fake({ show: claude }, [ended]).deps, opts);
    expect(failed).toMatchObject({ status: 'failed', tail: ['Starting.', block.text], cleanup: [['orca', 'orchestration', 'worker-release', '--dispatch', 'ctx_1', '--json']] });
    expect(failed.message).toBeUndefined();
  });

  it('a system note that is not an error is never read, whatever it says', async () => {
    // A background command's output, as Orca files it: no `tone`, no `failure`.
    const output: Message = { role: 'system', blocks: [{ type: 'text', text: SAID }, { type: 'background-task' }] };
    const quiet: Message = { role: 'system', blocks: [{ type: 'text', text: SAID, tone: 'info' }, { type: 'text', text: SAID, failure: { kind: '' } }, { type: 'text', text: SAID, failure: 'modelUnavailable' }] };
    const messages = [TASK, output, quiet, text('assistant', 'Reading the files.')];
    expect(await verifyWorker('ctx_1', fake({ show: claude }, [{ activity: 'working', messages }]).deps, opts)).toMatchObject({ status: 'started' });
    const v = await verifyWorker('ctx_1', fake({ show: claude }, [{ activity: 'done', messages }]).deps, opts);
    expect(v).toMatchObject({ status: 'stalled', tail: ['Reading the files.'] });
    expect(parseWorkerRead(chat({ messages }))).toMatchObject({ ok: true, value: { tail: ['Reading the files.'], unavailable: [] } });
  });

  it('the same failure on the task, the reasoning or a tool message is not Orca reporting it', async () => {
    const messages: Message[] = ['user', 'reasoning', 'tool'].map((role) => ({ role, blocks: [failure(SAID, 'modelUnavailable', FAKE)] }));
    // Nor on a block that is not text.
    messages.push({ role: 'system', blocks: [{ ...failure(SAID, 'modelUnavailable', FAKE), type: 'tool-result' }] });
    const v = await verifyWorker('ctx_1', fake({ show: claude }, [{ activity: 'done', messages }]).deps, opts);
    expect(v).toMatchObject({ status: 'stalled', tail: [] });
    expect(v.message).toBeUndefined();
    expect(parseWorkerRead(chat({ messages }))).toMatchObject({ ok: true, value: { tail: [], unavailable: [], prompted: true } });
  });

  it('parseWorkerRead keeps the report with the detail Orca logged', () => {
    const messages = [TASK, LIVE, { role: 'system', blocks: [failure('  ', 'modelUnavailable', FAKE), failure('Offline.', 'network')] }];
    expect(parseWorkerRead(chat({ messages }))).toMatchObject({
      ok: true, value: { tail: [SAID, '  ', 'Offline.'], unavailable: [{ text: SAID, detail: FAKE }], prompted: true },
    });
  });
});

describe('worker.lastError (the error Orca records on the worker)', () => {
  const line = 'invalid model selection (--model "claude-sonnet-5-5"): model claude-sonnet-5-5 is not recognized as a known model';
  const ended = { outcome: 'failed', liveness: 'exited', detail: 'settled', messages: [] };
  const withErrors = (errors: Errors) => full('antigravity', { model: 'claude-sonnet-5-5-high' }, { model: 'claude-sonnet-5-5', effort: 'high' }, 'structured', errors);
  const releaseOnly = [['orca', 'orchestration', 'worker-release', '--dispatch', 'ctx_1', '--json']];

  it.each([
    ['a string', line],
    ['an object with a message', { code: 'launch_failed', message: line }],
  ])('a refusal there, as %s, is rejected though the chat is empty', async (_name, lastError) => {
    const { deps } = fake({ show: () => withErrors({ lastError }) }, [ended]);
    const v = await verifyWorker('ctx_1', deps, opts);
    expect(v).toMatchObject({ status: 'rejected', agent: 'antigravity', model: 'claude-sonnet-5-5-high', detail: 'antigravity refused claude-sonnet-5-5-high', cleanup: releaseOnly });
    expect(v.message).toBe(line);
    expect(v.tail).toBeUndefined();
  });

  it('the same words in dispatch.lastFailure are not the agent refusing', async () => {
    const { deps } = fake({ show: () => withErrors({ lastFailure: line }) }, [ended]);
    const v = await verifyWorker('ctx_1', deps, opts);
    expect(v).toMatchObject({ status: 'failed', detail: 'the worker ended without worker_done (settled)', tail: [], cleanup: releaseOnly });
    expect(v.message).toBeUndefined();
    const object = fake({ show: () => withErrors({ lastFailure: { message: line } }) }, [ended]);
    expect((await verifyWorker('ctx_1', object.deps, opts)).status).toBe('failed');
  });

  it('is read again once the worker has ended, since Orca writes it as the worker ends', async () => {
    let shows = 0;
    const { deps, calls } = fake({ show: () => withErrors(shows++ === 0 ? {} : { lastError: line }) }, [{ activity: 'working', messages: [TASK] }, ended]);
    expect(await verifyWorker('ctx_1', deps, opts)).toMatchObject({ status: 'rejected', message: line, cleanup: releaseOnly });
    expect(calls.map((c) => c[1])).toEqual(['worker-show', 'worker-read', 'worker-read', 'worker-show']);
    expect(calls[3]).toEqual(['orchestration', 'worker-show', '--full', '--dispatch', 'ctx_1', '--json']);
  });

  it('a refusal there counts while the worker is still live, and it is stopped first', async () => {
    const { deps, calls } = fake({ show: () => withErrors({ lastError: line }) }, [{ activity: 'done', messages: [] }]);
    const v = await verifyWorker('ctx_1', deps, opts);
    expect(v).toMatchObject({ status: 'rejected', message: line });
    expect(v.cleanup.map((c) => c[2])).toEqual(['worker-stop', 'worker-release']);
    expect(calls.filter((c) => c[1] === 'worker-show')).toHaveLength(1);
  });

  it('any other error there is the tail of a failed worker that wrote nothing, and what it wrote comes first', async () => {
    const error = { message: 'Agent process exited with code 1.\nSee the agent log.' };
    const silent = fake({ show: () => withErrors({ lastError: error }) }, [ended]);
    expect(await verifyWorker('ctx_1', silent.deps, opts)).toMatchObject({ status: 'failed', tail: ['Agent process exited with code 1.', 'See the agent log.'], cleanup: releaseOnly });
    const spoke = fake({ show: () => withErrors({ lastError: error }) }, [{ ...ended, messages: [TASK, text('assistant', 'I could not finish.')] }]);
    expect(await verifyWorker('ctx_1', spoke.deps, opts)).toMatchObject({ status: 'failed', tail: ['I could not finish.'] });
  });

  it('is not asked for again when the worker reported, or without --full where that is not known', async () => {
    const done = fake({ show: () => withErrors({}) }, [{ outcome: 'succeeded', liveness: 'exited', messages: [TASK] }]);
    expect(await verifyWorker('ctx_1', done.deps, opts)).toMatchObject({ status: 'reported' });
    expect(done.calls.filter((c) => c[1] === 'worker-show')).toHaveLength(1);
    const older = fake({ show: (args) => (args.includes('--full') ? refused('invalid_argument', 'Unknown flag --full for command: orchestration worker-show') : withErrors({ lastError: line })) }, [ended]);
    expect(await verifyWorker('ctx_1', older.deps, opts)).toMatchObject({ status: 'rejected', message: line });
    expect(older.calls.filter((c) => c[1] === 'worker-show').map((c) => c.includes('--full'))).toEqual([true, false]);
  });
});

describe('parseWorkerRead', () => {
  it('reads the text blocks of the agent\'s own messages only', () => {
    const messages: Message[] = [
      text('user', 'the task'), text('reasoning', 'thinking'), text('system', 'Context compacted'), text('tool', 'file contents'),
      { role: 'assistant', blocks: [{ type: 'text', text: 'one\r\ntwo' }, { type: 'tool-call', input: 'x' }, { type: 'tool-result', output: 'y' }] },
      text('agent', 'three'),
    ];
    expect(parseWorkerRead(chat({ messages }))).toMatchObject({ ok: true, value: { tail: ['one', 'two', 'three'], prompted: true } });
    expect(parseWorkerRead(chat({ messages: [] }))).toMatchObject({ ok: true, value: { tail: [], prompted: false } });
  });
});

describe('parseWorkerShow', () => {
  it('keeps worker.lastError, a string or an object with a message, and never dispatch.lastFailure', () => {
    const show = (errors: Errors) => parseWorkerShow(full('codex', { model: 'gpt-6-luna' }, undefined, 'terminal', errors));
    expect(show({ lastError: 'boom' })).toMatchObject({ ok: true, value: { lastError: 'boom' } });
    expect(show({ lastError: { code: 'x', message: 'boom' } })).toMatchObject({ ok: true, value: { lastError: 'boom' } });
    for (const errors of [{}, { lastError: '' }, { lastError: 7 }, { lastError: { code: 'x' } }, { lastFailure: 'boom' }, { lastFailure: { message: 'boom' } }]) {
      const parsed = show(errors);
      expect(parsed.ok && 'lastError' in parsed.value).toBe(false);
    }
  });

  it('lists the requested id before the one Orca reports, once each', () => {
    expect(parseWorkerShow(sonnetHigh())).toEqual({ ok: true, value: { agent: 'antigravity', ids: ['claude-sonnet-5-5-high', 'claude-sonnet-5-5'], taskId: 'task_1', structured: true } });
    expect(parseWorkerShow(full('claude', { model: 'claude-opus-5-5', effort: 'high' }, undefined, 'terminal'))).toMatchObject({ value: { ids: ['claude-opus-5-5'], structured: false } });
    // The short view, and an older record with only the effective launch.
    expect(parseWorkerShow(concise)).toEqual({ ok: true, value: { agent: undefined, ids: [], taskId: 'task_1', structured: false } });
    const old = JSON.stringify({ ok: true, result: { dispatch: { task_id: 't' }, worker: { startOptions: { agent: 'codex', launch: { effective: { model: 'gpt-6-luna' } } } } } });
    expect(parseWorkerShow(old)).toEqual({ ok: true, value: { agent: 'codex', ids: ['gpt-6-luna'], taskId: 't', structured: false } });
  });
});

describe('findReservation with several launch ids', () => {
  const r = (id: string, model: string, createdAt: number, extra: Partial<Reservation> = {}): Reservation => ({
    id, state: 'pending', agent: 'antigravity', model, scope: '', tier: 'standard', effort: null, pools: [], createdAt, ...extra,
  } as Reservation);
  const list = [r('base', 'claude-sonnet-5-5', 1), r('medium', 'claude-sonnet-5-5-medium', 2), r('high', 'claude-sonnet-5-5-high', 3), r('other', 'claude-sonnet-5-5-high', 4, { agent: 'cursor' })];

  it('takes the first id that has a reservation, then the oldest', () => {
    const q = { dispatchId: 'ctx_1', agent: 'antigravity' };
    expect(findReservation(list, { ...q, models: ['claude-sonnet-5-5-high', 'claude-sonnet-5-5'] })?.id).toBe('high');
    expect(findReservation(list, { ...q, models: ['claude-sonnet-5-5-low', 'claude-sonnet-5-5'] })?.id).toBe('base');
    expect(findReservation(list, { ...q, models: ['gemini-4-neon'] })).toBeUndefined();
    // One id, as before; an empty list falls back to it.
    expect(findReservation(list, { ...q, model: 'claude-sonnet-5-5-medium' })?.id).toBe('medium');
    expect(findReservation(list, { ...q, model: 'claude-sonnet-5-5-medium', models: [] })?.id).toBe('medium');
    expect(findReservation(list, { ...q })).toBeUndefined();
  });
});
