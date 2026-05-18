import { mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { reconcileMissingArtifactManifests } from '../src/projects.js';

const tmpDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tmpDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function makeDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'od-reconcile-'));
  tmpDirs.push(dir);
  return dir;
}

describe('reconcileMissingArtifactManifests', () => {
  it('writes an inferred sidecar for an html file produced inside the run window', async () => {
    const dir = await makeDir();
    const windowStart = Date.now();
    await writeFile(path.join(dir, 'social-media-matrix-tracker.html'), '<html></html>');

    await reconcileMissingArtifactManifests(dir, windowStart);

    const raw = await readFile(path.join(dir, 'social-media-matrix-tracker.html.artifact.json'), 'utf8');
    const manifest = JSON.parse(raw);
    expect(manifest.kind).toBe('html');
    expect(manifest.entry).toBe('social-media-matrix-tracker.html');
    expect(manifest.metadata?.inferred).toBe(true);
  });

  it('leaves an existing sidecar untouched', async () => {
    const dir = await makeDir();
    const windowStart = Date.now();
    const htmlPath = path.join(dir, 'report.html');
    const manifestPath = path.join(dir, 'report.html.artifact.json');
    await writeFile(htmlPath, '<html></html>');
    await writeFile(manifestPath, JSON.stringify({ marker: 'preexisting' }));

    await reconcileMissingArtifactManifests(dir, windowStart);

    const raw = await readFile(manifestPath, 'utf8');
    expect(JSON.parse(raw)).toEqual({ marker: 'preexisting' });
  });

  it('skips files whose mtime predates the run window', async () => {
    const dir = await makeDir();
    const stalePath = path.join(dir, 'old.html');
    await writeFile(stalePath, '<html></html>');
    const past = new Date(Date.now() - 60_000);
    await utimes(stalePath, past, past);
    const windowStart = Date.now() - 10_000;

    await reconcileMissingArtifactManifests(dir, windowStart);

    await expect(stat(path.join(dir, 'old.html.artifact.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('skips files with unrenderable extensions', async () => {
    const dir = await makeDir();
    const windowStart = Date.now();
    await writeFile(path.join(dir, 'bundle.zip'), 'PK');

    await reconcileMissingArtifactManifests(dir, windowStart);

    await expect(stat(path.join(dir, 'bundle.zip.artifact.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('infers manifests for markdown and svg files', async () => {
    const dir = await makeDir();
    const windowStart = Date.now();
    await writeFile(path.join(dir, 'notes.md'), '# hi');
    await writeFile(path.join(dir, 'logo.svg'), '<svg/>');

    await reconcileMissingArtifactManifests(dir, windowStart);

    const md = JSON.parse(await readFile(path.join(dir, 'notes.md.artifact.json'), 'utf8'));
    const svg = JSON.parse(await readFile(path.join(dir, 'logo.svg.artifact.json'), 'utf8'));
    expect(md.kind).toBe('markdown-document');
    expect(svg.kind).toBe('svg');
  });

  it('does not write a sidecar for sidecar JSON files themselves', async () => {
    const dir = await makeDir();
    const windowStart = Date.now();
    await writeFile(path.join(dir, 'orphan.html.artifact.json'), '{}');

    await reconcileMissingArtifactManifests(dir, windowStart);

    await expect(stat(path.join(dir, 'orphan.html.artifact.json.artifact.json'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });
});
