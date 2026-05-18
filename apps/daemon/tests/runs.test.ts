import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';

import { createChatRunService } from '../src/runs.js';

describe('chat run service shutdown', () => {
  it('retains structured error details on failed run status bodies', async () => {
    const runs = createRuns();
    const run = runs.create({ projectId: 'project-1', conversationId: 'conv-1' });

    const wait = runs.wait(run);
    runs.emit(run, 'error', {
      message: 'Agent stalled without emitting any new output for 1s.',
      error: {
        code: 'AGENT_EXECUTION_FAILED',
        message: 'Agent stalled without emitting any new output for 1s.',
        retryable: true,
      },
    });
    runs.finish(run, 'failed', 1, null);

    expect(runs.statusBody(run)).toMatchObject({
      status: 'failed',
      errorCode: 'AGENT_EXECUTION_FAILED',
      error: 'Agent stalled without emitting any new output for 1s.',
    });
    await expect(wait).resolves.toMatchObject({
      status: 'failed',
      errorCode: 'AGENT_EXECUTION_FAILED',
      error: 'Agent stalled without emitting any new output for 1s.',
    });
  });

  it('filters active runs by conversation within the same project', () => {
    const runs = createRuns();
    const runA = runs.create({ projectId: 'project-1', conversationId: 'conv-a' });
    const runB = runs.create({ projectId: 'project-1', conversationId: 'conv-b' });
    runA.status = 'running';
    runB.status = 'running';

    expect(
      runs.list({ projectId: 'project-1', conversationId: 'conv-b', status: 'active' }),
    ).toEqual([runB]);
  });

  it('cancels active runs and terminates their child process during daemon shutdown', async () => {
    const runs = createRuns();
    const child = new FakeChildProcess({ closeOn: 'SIGTERM' });
    const run = runs.create({ projectId: 'project-1', conversationId: 'conv-1' });
    run.status = 'running';
    (run as any).child = child;

    const wait = runs.wait(run);
    await runs.shutdownActive({ graceMs: 10 });

    expect(child.signals).toEqual(['SIGTERM']);
    expect(run.status).toBe('canceled');
    expect(run.cancelRequested).toBe(true);
    expect(run.signal).toBe('SIGTERM');
    await expect(wait).resolves.toMatchObject({ status: 'canceled', signal: 'SIGTERM' });
    expect(run.events.at(-1)).toMatchObject({
      event: 'end',
      data: { status: 'canceled', signal: 'SIGTERM' },
    });
  });

  it('escalates to SIGKILL when a child ignores the shutdown SIGTERM grace window', async () => {
    const runs = createRuns();
    const child = new FakeChildProcess({ closeOn: 'SIGKILL' });
    const run = runs.create();
    run.status = 'running';
    (run as any).child = child;

    await runs.shutdownActive({ graceMs: 1 });

    expect(child.signals).toEqual(['SIGTERM', 'SIGKILL']);
    expect(run.status).toBe('canceled');
  });

  it('uses adapter abort before process signals for ACP-style runs', async () => {
    const runs = createRuns();
    const child = new FakeChildProcess({ closeOn: 'SIGTERM' });
    const abort = vi.fn();
    const run = runs.create();
    run.status = 'running';
    (run as any).child = child;
    (run as any).acpSession = { abort };

    await runs.shutdownActive({ graceMs: 10 });

    expect(abort).toHaveBeenCalledTimes(1);
    expect(child.signals).toEqual(['SIGTERM']);
    expect(run.status).toBe('canceled');
  });
});

describe('chat run service finish hook', () => {
  it('invokes onFinish with the run and the terminal status', () => {
    const onFinish = vi.fn();
    const runs = createRuns({ onFinish });
    const run = runs.create({ projectId: 'project-1' });

    runs.finish(run, 'succeeded', 0, null);

    expect(onFinish).toHaveBeenCalledTimes(1);
    expect(onFinish).toHaveBeenCalledWith(run, 'succeeded');
  });

  it('publishes succeeded only after onFinish resolves', async () => {
    let resolveHook: (value?: unknown) => void = () => {};
    const onFinish = vi.fn(
      () => new Promise((resolve) => {
        resolveHook = resolve;
      }),
    );
    const runs = createRuns({ onFinish });
    const run = runs.create({ projectId: 'project-1' });
    const wait = runs.wait(run);

    runs.finish(run, 'succeeded', 0, null);

    expect(run.status).toBe('queued');
    resolveHook();
    await expect(wait).resolves.toMatchObject({ status: 'succeeded' });
    expect(run.status).toBe('succeeded');
  });

  it('downgrades the run to failed when onFinish rejects', async () => {
    // Finding 3 regression: an artifact-reconcile failure must NOT leave
    // the run in 'succeeded' state with a missing sidecar.
    const onFinish = vi.fn(async () => {
      throw new Error('reconcile boom');
    });
    const runs = createRuns({ onFinish });
    const run = runs.create({ projectId: 'project-1' });
    const wait = runs.wait(run);

    runs.finish(run, 'succeeded', 0, null);

    await expect(wait).resolves.toMatchObject({
      status: 'failed',
      errorCode: 'ARTIFACT_RECONCILE_FAILED',
      error: 'reconcile boom',
    });
    expect(run.status).toBe('failed');
    expect(run.events.at(-1)).toMatchObject({
      event: 'end',
      data: { status: 'failed' },
    });
  });

  it('emits an SSE error frame with the reconcile code before the terminal end frame', async () => {
    // Finding 6 regression: hook-failure path used to set run.error and
    // jump straight to publishTerminal, so live subscribers saw only
    // `end { status: 'failed' }` with no concrete code/message — every
    // other failure path goes through fail()->emit('error', ...) first.
    const onFinish = vi.fn(async () => {
      throw new Error('reconcile boom');
    });
    const runs = createRuns({ onFinish });
    const run = runs.create({ projectId: 'project-1' });
    const wait = runs.wait(run);

    runs.finish(run, 'succeeded', 0, null);
    await wait;

    const errorEvents = (run.events as any[]).filter((r) => r.event === 'error');
    const endEvents = (run.events as any[]).filter((r) => r.event === 'end');
    expect(errorEvents).toHaveLength(1);
    expect(endEvents).toHaveLength(1);
    expect(errorEvents[0].data).toMatchObject({
      error: { code: 'ARTIFACT_RECONCILE_FAILED', message: 'reconcile boom' },
    });
    expect(errorEvents[0].id).toBeLessThan(endEvents[0].id);
  });

  it('skips onFinish on non-success terminal statuses', () => {
    const onFinish = vi.fn();
    const runs = createRuns({ onFinish });
    const run = runs.create({ projectId: 'project-1' });

    runs.finish(run, 'failed', 1, null);

    expect(onFinish).not.toHaveBeenCalled();
    expect(run.status).toBe('failed');
  });

  it('no-ops a cancel that races a pending async onFinish', async () => {
    // Finding 5 regression: while onFinish is awaited the run is still
    // non-terminal, so a cancel() that happens during that window could
    // publish 'canceled' and then the eventual onFinish resolution would
    // also publish 'succeeded'. The `finishing` latch makes the second
    // finish() call a no-op so first-wins.
    let resolveHook: (value?: unknown) => void = () => {};
    const onFinish = vi.fn(
      () => new Promise((resolve) => {
        resolveHook = resolve;
      }),
    );
    const runs = createRuns({ onFinish });
    const run = runs.create({ projectId: 'project-1' });
    run.status = 'running';
    const wait = runs.wait(run);

    runs.finish(run, 'succeeded', 0, null);
    expect(run.finishing).toBe(true);
    expect(run.status).toBe('running');

    runs.cancel(run);
    expect(run.cancelRequested).toBe(true);
    expect(run.status).toBe('running');

    resolveHook();
    await expect(wait).resolves.toMatchObject({ status: 'succeeded' });
    expect(run.status).toBe('succeeded');
    const endEvents = (run.events as any[]).filter((r) => r.event === 'end');
    expect(endEvents).toHaveLength(1);
    expect(endEvents[0].data).toMatchObject({ status: 'succeeded' });
  });
});

describe('chat run service active-by-project lookup', () => {
  it('exposes the active run for a project and stops returning it after finish', () => {
    // Finding 4 regression: the project-files route derives the owning
    // run server-side because in-tree callers (registry.ts:
    // writeProjectTextFile, artifact-create.ts) never sent a
    // `createdByRunId` field — `pendingArtifactWrites` stayed empty and
    // the reconcile pass never ran.
    const runs = createRuns();
    expect(runs.getActiveByProject('project-1')).toBeNull();

    const run = runs.create({ projectId: 'project-1' });
    expect(runs.getActiveByProject('project-1')).toBe(run);

    runs.finish(run, 'succeeded', 0, null);
    expect(runs.getActiveByProject('project-1')).toBeNull();
  });

  it('returns null for runs without a projectId or unknown ids', () => {
    const runs = createRuns();
    runs.create({});
    expect(runs.getActiveByProject('')).toBeNull();
    expect(runs.getActiveByProject('nope')).toBeNull();
  });

  it('prefers the running run over a queued sibling on the same project', () => {
    // Earlier last-wins behavior promoted whichever run was created most
    // recently. That broke concurrent runs: a queued B created mid-
    // execution of running A captured A's later sidecar-less writes,
    // and A's writes never reconciled at finish.
    const runs = createRuns();
    const first = runs.create({ projectId: 'project-1' });
    first.status = 'running';
    const second = runs.create({ projectId: 'project-1' });
    expect(runs.getActiveByProject('project-1')).toBe(first);

    runs.finish(first, 'succeeded', 0, null);
    expect(runs.getActiveByProject('project-1')).toBe(second);
  });

  it('keeps run A as the active owner when run B is queued mid-execution', async () => {
    // Finding 8 regression: with the map-based last-wins policy, B
    // displaced A the moment B was created, so A's manifest-less writes
    // after that point queued onto B and A's onFinish reconcile saw an
    // empty pendingArtifactWrites — the original bug, untouched.
    const runs = createRuns();
    const runA = runs.create({ projectId: 'project-1' });
    runA.status = 'running';

    const runB = runs.create({ projectId: 'project-1' });
    expect(runs.getActiveByProject('project-1')).toBe(runA);

    runs.finish(runA, 'succeeded', 0, null);
    expect(runs.getActiveByProject('project-1')).toBe(runB);

    runs.finish(runB, 'succeeded', 0, null);
    expect(runs.getActiveByProject('project-1')).toBeNull();
  });

  it('skips a run whose succeeded finalize is mid-flight', async () => {
    // The `finishing` latch is set before the async onFinish hook is
    // awaited. The run is not yet terminal during that window but it is
    // no longer eligible to own further writes — the next write must
    // queue onto the successor run, not the one finalizing.
    let resolveHook: (value?: unknown) => void = () => {};
    const onFinish = vi.fn(
      () => new Promise((resolve) => {
        resolveHook = resolve;
      }),
    );
    const runs = createRuns({ onFinish });
    const runA = runs.create({ projectId: 'project-1' });
    runA.status = 'running';
    const wait = runs.wait(runA);

    runs.finish(runA, 'succeeded', 0, null);
    expect(runA.finishing).toBe(true);
    expect(runA.status).toBe('running');

    const runB = runs.create({ projectId: 'project-1' });
    expect(runs.getActiveByProject('project-1')).toBe(runB);

    resolveHook();
    await wait;
  });

  it('returns a queued run when no running run exists for the project', () => {
    // Edge case for the prefer-running rule: with no running candidate
    // the queued run still wins (must not silently return null).
    const runs = createRuns();
    const run = runs.create({ projectId: 'project-1' });
    expect(run.status).toBe('queued');
    expect(runs.getActiveByProject('project-1')).toBe(run);
  });
});

function createRuns(extra: Record<string, unknown> = {}) {
  return createChatRunService({
    createSseResponse: () => ({
      send: vi.fn(() => true),
      end: vi.fn(),
      cleanup: vi.fn(),
    }),
    createSseErrorPayload: (code: string, message: string) => ({ error: { code, message } }),
    shutdownGraceMs: 10,
    ttlMs: 60_000,
    ...extra,
  });
}

class FakeChildProcess extends EventEmitter {
  exitCode: number | null = null;
  signalCode: string | null = null;
  killed = false;
  signals: string[] = [];

  constructor(private readonly options: { closeOn: 'SIGTERM' | 'SIGKILL' }) {
    super();
  }

  kill(signal: string): boolean {
    this.killed = true;
    this.signals.push(signal);
    if (signal === this.options.closeOn) {
      this.signalCode = signal;
      queueMicrotask(() => {
        this.emit('exit', null, signal);
        this.emit('close', null, signal);
      });
    }
    return true;
  }
}
