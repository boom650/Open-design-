import express from 'express';
import { mkdtempSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerProjectFileRoutes } from '../src/project-routes.js';
import {
  ensureProject,
  materializeInferredArtifactManifest,
  resolveProjectDir,
  sanitizeName,
  writeProjectFile,
} from '../src/projects.js';
import { validateArtifactManifestInput } from '../src/artifact-manifest.js';
import { createChatRunService } from '../src/runs.js';

// Finding 4 regression: the project-files JSON-write branch must
// attribute sidecar-less writes to the run that owns the project even
// when the client does NOT send a `createdByRunId`. The in-tree callers
// (apps/web/src/providers/registry.ts:writeProjectTextFile and
// apps/daemon/src/artifact-create.ts) never send that field, so the
// previous client-driven lookup left `pendingArtifactWrites` empty and
// the onFinish reconcile silently skipped the missing sidecar.

describe('POST /api/projects/:id/files server-side run derivation', () => {
  let tempDir: string;
  let server: http.Server | null = null;
  let baseUrl = '';
  let runs: ReturnType<typeof createChatRunService>;

  beforeEach(async () => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), 'od-project-files-routes-'));
    runs = createChatRunService({
      createSseResponse: () => ({ send: vi.fn(), end: vi.fn(), cleanup: vi.fn() }),
      createSseErrorPayload: (code: string, message: string) => ({ error: { code, message } }),
      ttlMs: 60_000,
      shutdownGraceMs: 10,
      onFinish: (async (run: any, status: string) => {
        if (status !== 'succeeded') return;
        const pending = Array.isArray(run?.pendingArtifactWrites)
          ? run.pendingArtifactWrites.splice(0)
          : [];
        for (const entry of pending) {
          if (!entry || typeof entry.dir !== 'string' || typeof entry.name !== 'string') continue;
          await materializeInferredArtifactManifest(entry.dir, entry.name);
        }
      }) as any,
    });

    const app = express();
    app.use(express.json());
    registerProjectFileRoutes(app, {
      db: {} as any,
      http: {
        sendApiError: (res: any, status: number, code: string, message: string) =>
          res.status(status).json({ error: { code, message } }),
        sendMulterError: (res: any, err: any) => res.status(400).json({ error: { code: 'BAD_REQUEST', message: String(err) } }),
      },
      paths: { PROJECTS_DIR: tempDir },
      uploads: {
        // The JSON-write branch never invokes the multer middleware
        // beyond the no-file passthrough, so a single-no-op handler is
        // sufficient here.
        upload: { single: () => (_req: any, _res: any, next: any) => next() },
      } as any,
      node: { fs: { promises: { unlink: vi.fn() }, readFile: vi.fn() } } as any,
      projectStore: { getProject: () => null } as any,
      projectFiles: {
        listFiles: vi.fn(),
        searchProjectFiles: vi.fn(),
        readProjectFile: vi.fn(),
        resolveProjectFilePath: vi.fn(),
        parseByteRange: vi.fn(),
        renameProjectFile: vi.fn(),
        deleteProjectFile: vi.fn(),
        writeProjectFile,
        sanitizeName,
        ensureProject,
        resolveProjectDir,
      } as any,
      documents: { buildDocumentPreview: vi.fn() } as any,
      artifacts: { validateArtifactManifestInput } as any,
      design: { runs },
    } as any);

    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve, reject) => {
      server!.once('listening', () => resolve());
      server!.once('error', reject);
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('test listen failed');
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('attributes a manifest-less HTML write to the active run and reconciles on finish', async () => {
    const projectId = 'proj-derivation';
    const run = runs.create({ projectId });

    // Match the real registry.ts:writeProjectTextFile body shape — no
    // `createdByRunId`, no `artifactManifest`. The route must derive the
    // owning run via getActiveByProject(projectId).
    const writeResp = await fetch(`${baseUrl}/api/projects/${projectId}/files`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'output.html', content: '<html></html>' }),
    });
    expect(writeResp.status).toBe(200);

    expect(run.pendingArtifactWrites).toHaveLength(1);
    expect(run.pendingArtifactWrites[0]).toMatchObject({ name: 'output.html' });

    runs.finish(run, 'succeeded', 0, null);
    await runs.wait(run);

    const projectDir = resolveProjectDir(tempDir, projectId);
    const sidecarPath = path.join(projectDir, 'output.html.artifact.json');
    const manifest = JSON.parse(await readFile(sidecarPath, 'utf8'));
    expect(manifest.kind).toBe('html');
    expect(manifest.entry).toBe('output.html');
    expect(manifest.metadata?.inferred).toBe(true);
  });

  it('skips reconcile when the request supplies a manifest of its own', async () => {
    const projectId = 'proj-with-manifest';
    const run = runs.create({ projectId });

    const writeResp = await fetch(`${baseUrl}/api/projects/${projectId}/files`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'report.html',
        content: '<html></html>',
        artifactManifest: {
          kind: 'html',
          renderer: 'html',
          entry: 'report.html',
          exports: ['html'],
          metadata: { identifier: 'r1' },
        },
      }),
    });
    expect(writeResp.status).toBe(200);
    expect(run.pendingArtifactWrites).toHaveLength(0);
  });

  it('does nothing when no run is active for the project', async () => {
    const projectId = 'proj-no-run';

    const writeResp = await fetch(`${baseUrl}/api/projects/${projectId}/files`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'stray.html', content: '<html></html>' }),
    });
    expect(writeResp.status).toBe(200);
    // No assertion needed beyond not throwing — the route's
    // pendingArtifactWrites push is guarded by the active-run lookup.
  });
});
