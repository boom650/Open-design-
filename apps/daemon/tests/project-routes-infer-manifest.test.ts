import express from 'express';
import { mkdtempSync, rmSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerProjectFileRoutes } from '../src/project-routes.js';
import {
  ensureProject,
  resolveProjectDir,
  sanitizeName,
  writeProjectFile,
} from '../src/projects.js';
import { validateArtifactManifestInput } from '../src/artifact-manifest.js';

// Inline manifest inference on the project-files JSON write route.
// Inference is opt-in via `inferManifestIfMissing: true` so the generic
// route remains safe for UI manual saves; agent-driven artifact promotes
// set the flag to recover a sidecar when the client couldn't construct
// a manifest itself.

describe('POST /api/projects/:id/files inline manifest inference', () => {
  let tempDir: string;
  let server: http.Server | null = null;
  let baseUrl = '';

  beforeEach(async () => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), 'od-infer-manifest-'));

    const app = express();
    app.use(express.json());
    registerProjectFileRoutes(app, {
      db: {} as any,
      http: {
        sendApiError: (res: any, status: number, code: string, message: string) =>
          res.status(status).json({ error: { code, message } }),
        sendMulterError: (res: any, err: any) =>
          res.status(400).json({ error: { code: 'BAD_REQUEST', message: String(err) } }),
      },
      paths: { PROJECTS_DIR: tempDir },
      uploads: {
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

  it('writes an inferred sidecar when the flag is set and the extension is renderable', async () => {
    const projectId = 'proj-infer-html';
    const resp = await fetch(`${baseUrl}/api/projects/${projectId}/files`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'output.html',
        content: '<html></html>',
        inferManifestIfMissing: true,
      }),
    });
    expect(resp.status).toBe(200);

    const dir = resolveProjectDir(tempDir, projectId);
    const manifest = JSON.parse(await readFile(path.join(dir, 'output.html.artifact.json'), 'utf8'));
    expect(manifest.kind).toBe('html');
    expect(manifest.entry).toBe('output.html');
    expect(manifest.metadata?.inferred).toBe(true);
  });

  it('skips sidecar creation when the flag is set but the extension is not renderable', async () => {
    const projectId = 'proj-infer-zip';
    const resp = await fetch(`${baseUrl}/api/projects/${projectId}/files`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'bundle.zip',
        content: Buffer.from('PK').toString('base64'),
        encoding: 'base64',
        inferManifestIfMissing: true,
      }),
    });
    expect(resp.status).toBe(200);

    const dir = resolveProjectDir(tempDir, projectId);
    await expect(stat(path.join(dir, 'bundle.zip'))).resolves.toBeDefined();
    await expect(stat(path.join(dir, 'bundle.zip.artifact.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('does not write a sidecar when the flag is omitted, even for renderable files', async () => {
    // UI manual-save path: FileWorkspace and FileViewer POST without
    // setting inferManifestIfMissing, so a manual save of an HTML file
    // must not produce a stray inferred sidecar.
    const projectId = 'proj-no-flag';
    const resp = await fetch(`${baseUrl}/api/projects/${projectId}/files`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'manual.html', content: '<html></html>' }),
    });
    expect(resp.status).toBe(200);

    const dir = resolveProjectDir(tempDir, projectId);
    await expect(stat(path.join(dir, 'manual.html'))).resolves.toBeDefined();
    await expect(stat(path.join(dir, 'manual.html.artifact.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('ignores the flag when an explicit artifactManifest is provided', async () => {
    const projectId = 'proj-explicit';
    const resp = await fetch(`${baseUrl}/api/projects/${projectId}/files`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'report.html',
        content: '<html></html>',
        inferManifestIfMissing: true,
        artifactManifest: {
          version: 1,
          kind: 'html',
          renderer: 'html',
          title: 'report.html',
          entry: 'report.html',
          status: 'complete',
          exports: ['html'],
          metadata: { identifier: 'r1' },
        },
      }),
    });
    expect(resp.status).toBe(200);

    const dir = resolveProjectDir(tempDir, projectId);
    const manifest = JSON.parse(await readFile(path.join(dir, 'report.html.artifact.json'), 'utf8'));
    expect(manifest.metadata?.identifier).toBe('r1');
    expect(manifest.metadata?.inferred).toBeUndefined();
  });

  it('places the inferred sidecar beside a nested source path', async () => {
    // Finding 2 regression: writeProjectFile accepts nested paths like
    // reports/output.html. The sidecar must land at the same nested path
    // (reports/output.html.artifact.json), not at the project root.
    const projectId = 'proj-nested';
    const resp = await fetch(`${baseUrl}/api/projects/${projectId}/files`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'reports/output.html',
        content: '<html></html>',
        inferManifestIfMissing: true,
      }),
    });
    expect(resp.status).toBe(200);

    const dir = resolveProjectDir(tempDir, projectId);
    const manifest = JSON.parse(
      await readFile(path.join(dir, 'reports', 'output.html.artifact.json'), 'utf8'),
    );
    expect(manifest.entry).toBe('reports/output.html');
    expect(manifest.metadata?.inferred).toBe(true);
    await expect(stat(path.join(dir, 'output.html.artifact.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
