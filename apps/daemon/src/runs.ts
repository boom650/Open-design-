// @ts-nocheck
import { randomUUID } from 'node:crypto';

export const TERMINAL_RUN_STATUSES = new Set(['succeeded', 'failed', 'canceled']);

function readString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function extractErrorDetails(data) {
  const payload = data && typeof data === 'object' ? data : {};
  const nested = payload.error && typeof payload.error === 'object' ? payload.error : {};
  return {
    error: readString(nested.message) ?? readString(payload.message),
    errorCode: readString(nested.code) ?? readString(payload.code),
  };
}

export function createChatRunService({
  createSseResponse,
  createSseErrorPayload,
  maxEvents = 2_000,
  ttlMs = 30 * 60 * 1000,
  shutdownGraceMs = 3_000,
  onFinish = null,
}) {
  const runs = new Map();

  const create = (meta = {}) => {
    const now = Date.now();
    const projectId = typeof meta.projectId === 'string' && meta.projectId ? meta.projectId : null;
    const run = {
      id: randomUUID(),
      projectId,
      conversationId: typeof meta.conversationId === 'string' && meta.conversationId ? meta.conversationId : null,
      assistantMessageId: typeof meta.assistantMessageId === 'string' && meta.assistantMessageId ? meta.assistantMessageId : null,
      clientRequestId: typeof meta.clientRequestId === 'string' && meta.clientRequestId ? meta.clientRequestId : null,
      agentId: typeof meta.agentId === 'string' && meta.agentId ? meta.agentId : null,
      // Plan §3.A1 / spec §11.5. The applied plugin snapshot id pins
      // every prompt fragment and tool gate to a frozen view so replay
      // is byte-equal across plugin upgrades. Runs are in-memory in
      // v1 — the id lives on the run object plus on the
      // `applied_plugin_snapshots` row (FK back via run_id).
      appliedPluginSnapshotId:
        typeof meta.appliedPluginSnapshotId === 'string' && meta.appliedPluginSnapshotId
          ? meta.appliedPluginSnapshotId
          : null,
      pluginId:
        typeof meta.pluginId === 'string' && meta.pluginId ? meta.pluginId : null,
      status: 'queued',
      createdAt: now,
      updatedAt: now,
      events: [],
      nextEventId: 1,
      clients: new Set(),
      waiters: new Set(),
      child: null,
      acpSession: null,
      exitCode: null,
      signal: null,
      error: null,
      errorCode: null,
      cancelRequested: false,
      // One-way latch set on entry to finish(), before any async onFinish
      // hook is awaited. A racing cancel()/shutdownActive() during that
      // async window must not publish a second terminal event — the run
      // really did succeed; reconcile-after-success owns the finalize.
      finishing: false,
      // Tracks writes made during this run whose caller did NOT supply an
      // `artifactManifest`. Drained at finish('succeeded'); see the
      // onFinish hook in server.ts for the materialize loop.
      pendingArtifactWrites: [],
    };
    runs.set(run.id, run);
    return run;
  };

  const get = (id) => runs.get(id) ?? null;

  // Server-side resolution of the run currently owning manifest-less writes
  // for a project. The project-files route attributes sidecar-less writes
  // through this lookup because in-tree callers (registry.ts:
  // writeProjectTextFile, artifact-create.ts) never send a client id.
  //
  // Scan at query time instead of maintaining a Map: a queued run B created
  // mid-execution of a running run A must NOT displace A as the owner, or
  // A's subsequent writes get queued onto B and A's sidecars never reconcile
  // at finish. Bias 'running' over 'queued' so the actually-executing run
  // wins, and break ties by oldest createdAt so a freshly-queued sibling
  // can't steal ownership from an older queued run either. O(n) over the
  // in-memory runs map, bounded by ttl-based cleanup; fine for a desktop app.
  const getActiveByProject = (projectId) => {
    if (typeof projectId !== 'string' || !projectId) return null;
    let chosen = null;
    for (const run of runs.values()) {
      if (run.projectId !== projectId) continue;
      if (TERMINAL_RUN_STATUSES.has(run.status)) continue;
      if (run.finishing) continue;
      if (!chosen) {
        chosen = run;
        continue;
      }
      const chosenIsRunning = chosen.status === 'running';
      const candidateIsRunning = run.status === 'running';
      if (candidateIsRunning && !chosenIsRunning) {
        chosen = run;
      } else if (candidateIsRunning === chosenIsRunning && run.createdAt < chosen.createdAt) {
        chosen = run;
      }
    }
    return chosen;
  };

  const scheduleCleanup = (run) => {
    setTimeout(() => {
      if (TERMINAL_RUN_STATUSES.has(run.status)) runs.delete(run.id);
    }, ttlMs).unref?.();
  };

  const emit = (run, event, data) => {
    if (event === 'error') {
      const details = extractErrorDetails(data);
      if (details.error) run.error = details.error;
      if (details.errorCode) run.errorCode = details.errorCode;
    }
    const id = run.nextEventId++;
    const record = { id, event, data, timestamp: Date.now() };
    run.events.push(record);
    if (run.events.length > maxEvents) run.events.splice(0, run.events.length - maxEvents);
    run.updatedAt = Date.now();
    for (const sse of run.clients) sse.send(event, data, id);
    return record;
  };

  const statusBody = (run) => ({
    id: run.id,
    projectId: run.projectId,
    conversationId: run.conversationId,
    assistantMessageId: run.assistantMessageId,
    agentId: run.agentId,
    appliedPluginSnapshotId: run.appliedPluginSnapshotId ?? null,
    pluginId: run.pluginId ?? null,
    status: run.status,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    exitCode: run.exitCode,
    signal: run.signal,
    error: run.error ?? null,
    errorCode: run.errorCode ?? null,
  });

  const publishTerminal = (run, status, code, signal) => {
    run.status = status;
    run.exitCode = code;
    run.signal = signal;
    run.updatedAt = Date.now();
    emit(run, 'end', { code, signal, status });
    for (const sse of run.clients) sse.end();
    run.clients.clear();
    for (const waiter of run.waiters) waiter(statusBody(run));
    run.waiters.clear();
    scheduleCleanup(run);
  };

  // Invariant: a run only publishes 'succeeded' once onFinish has resolved.
  // If onFinish rejects, the run finalizes as 'failed' with the hook's error
  // surfaced as the run error — this is what prevents a half-finalized
  // run (file on disk, no sidecar registered) from being observed as
  // success by SSE subscribers or status-body waiters.
  //
  // The `finishing` latch is set BEFORE dispatching the async hook so that
  // a racing cancel()/shutdownActive() during the await window is a no-op
  // rather than a second publishTerminal that fights the eventual
  // onFinish resolution. First call wins; we accept that a cancel
  // arriving inside the success window loses (the run actually did
  // succeed; reconcile-after-success is just adding the sidecar).
  const finish = (run, status, code: number | null = null, signal: string | null = null) => {
    if (TERMINAL_RUN_STATUSES.has(run.status) || run.finishing) return;
    run.finishing = true;
    if (status !== 'succeeded' || typeof onFinish !== 'function') {
      publishTerminal(run, status, code, signal);
      return;
    }
    const handleHookFailure = (err) => {
      const message = err && err.message ? String(err.message) : String(err);
      run.error = message;
      run.errorCode = 'ARTIFACT_RECONCILE_FAILED';
      // Mirror fail()'s contract: live SSE subscribers see the concrete
      // error frame before the terminal `end` event. Without this, a
      // hook-failure path produced only `end { status: 'failed' }` and
      // clients had no code/message to surface.
      emit(run, 'error', createSseErrorPayload('ARTIFACT_RECONCILE_FAILED', message));
      publishTerminal(run, 'failed', 1, null);
    };
    let result;
    try {
      result = onFinish(run, status);
    } catch (err) {
      handleHookFailure(err);
      return;
    }
    if (result && typeof result.then === 'function') {
      result.then(
        () => publishTerminal(run, status, code, signal),
        (err) => handleHookFailure(err),
      );
      return;
    }
    publishTerminal(run, status, code, signal);
  };

  const fail = (run, code, message, init = {}) => {
    emit(run, 'error', createSseErrorPayload(code, message, init));
    finish(run, 'failed', 1, null);
  };

  const start = (run, starter) => {
    void starter(run).catch((err) => {
      fail(run, 'AGENT_EXECUTION_FAILED', err instanceof Error ? err.message : String(err));
    });
    return run;
  };

  const stream = (run, req, res) => {
    const sse = createSseResponse(res);
    const lastEventId = Number(req.get('Last-Event-ID') || req.query.after || 0);
    for (const record of run.events) {
      if (!Number.isFinite(lastEventId) || record.id > lastEventId) {
        sse.send(record.event, record.data, record.id);
      }
    }
    if (TERMINAL_RUN_STATUSES.has(run.status)) {
      sse.end();
      return;
    }
    run.clients.add(sse);
    res.on('close', () => {
      run.clients.delete(sse);
      sse.cleanup();
    });
  };

  const list = ({ projectId, conversationId, status } = {}) => Array.from(runs.values()).filter((run) => {
    if (typeof projectId === 'string' && projectId && run.projectId !== projectId) return false;
    if (typeof conversationId === 'string' && conversationId && run.conversationId !== conversationId) return false;
    if (status === 'active') return !TERMINAL_RUN_STATUSES.has(run.status);
    if (typeof status === 'string' && status) return run.status === status;
    return true;
  });

  const waitForChildExit = (child, timeoutMs) => {
    if (!child) return Promise.resolve(true);
    if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
    return new Promise((resolve) => {
      let settled = false;
      const done = (exited) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.off?.('close', onClose);
        child.off?.('exit', onClose);
        resolve(exited);
      };
      const onClose = () => done(true);
      const timer = setTimeout(() => done(false), timeoutMs);
      timer.unref?.();
      child.once?.('close', onClose);
      child.once?.('exit', onClose);
    });
  };

  const killChild = (run, signal) => {
    if (!run.child || run.child.exitCode !== null || run.child.signalCode !== null) return false;
    try {
      return run.child.kill(signal);
    } catch {
      return false;
    }
  };

  const cancel = (run) => {
    if (!TERMINAL_RUN_STATUSES.has(run.status)) {
      run.cancelRequested = true;
      run.updatedAt = Date.now();
      // Prefer RPC-level abort for agents that support it (pi, ACP adapters).
      // abort() sends the graceful shutdown signal; cancel() owns the
      // SIGTERM fallback so that a misbehaving session can't leave the
      // child alive indefinitely.
      if (run.acpSession?.abort) {
        run.acpSession.abort();
        const graceMs = Number(process.env.PI_ABORT_GRACE_MS) || 3000;
        setTimeout(() => {
          if (run.child && !run.child.killed) run.child.kill('SIGTERM');
        }, graceMs).unref();
      } else if (run.child && !run.child.killed) {
        run.child.kill('SIGTERM');
      } else {
        finish(run, 'canceled', null, 'SIGTERM');
      }
    }
  };

  const shutdownActive = async ({ graceMs = shutdownGraceMs } = {}) => {
    const activeRuns = Array.from(runs.values()).filter((run) => !TERMINAL_RUN_STATUSES.has(run.status));
    await Promise.all(activeRuns.map(async (run) => {
      run.cancelRequested = true;
      run.updatedAt = Date.now();
      if (run.acpSession?.abort) {
        try {
          run.acpSession.abort();
        } catch {
          // Process signals below are the shutdown fallback.
        }
      }
      killChild(run, 'SIGTERM');
      finish(run, 'canceled', null, 'SIGTERM');
      if (run.child && !(await waitForChildExit(run.child, graceMs))) {
        killChild(run, 'SIGKILL');
        await waitForChildExit(run.child, 500);
      }
    }));
  };

  const wait = (run) => {
    if (TERMINAL_RUN_STATUSES.has(run.status)) return Promise.resolve(statusBody(run));
    return new Promise((resolve) => run.waiters.add(resolve));
  };

  return {
    create,
    start,
    get,
    getActiveByProject,
    list,
    stream,
    cancel,
    shutdownActive,
    wait,
    emit,
    finish,
    fail,
    statusBody,
    isTerminal(status) {
      return TERMINAL_RUN_STATUSES.has(status);
    },
  };
}
