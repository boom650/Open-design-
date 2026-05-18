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

  it('skips onFinish on non-success terminal statuses', () => {
    const onFinish = vi.fn();
    const runs = createRuns({ onFinish });
    const run = runs.create({ projectId: 'project-1' });

    runs.finish(run, 'failed', 1, null);

    expect(onFinish).not.toHaveBeenCalled();
    expect(run.status).toBe('failed');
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
