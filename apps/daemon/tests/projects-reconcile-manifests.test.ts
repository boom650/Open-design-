import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { materializeInferredArtifactManifest } from '../src/projects.js';

const tmpDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tmpDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function makeDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'od-reconcile-'));
  tmpDirs.push(dir);
  return dir;
}

describe('materializeInferredArtifactManifest', () => {
  it('writes an inferred sidecar for a renderable file', async () => {
    const dir = await makeDir();
    await writeFile(path.join(dir, 'social-media-matrix-tracker.html'), '<html></html>');

    const wrote = await materializeInferredArtifactManifest(dir, 'social-media-matrix-tracker.html');

    expect(wrote).toBe(true);
    const manifest = JSON.parse(
      await readFile(path.join(dir, 'social-media-matrix-tracker.html.artifact.json'), 'utf8'),
    );
    expect(manifest.kind).toBe('html');
    expect(manifest.entry).toBe('social-media-matrix-tracker.html');
    expect(manifest.metadata?.inferred).toBe(true);
  });

  it('writes a sidecar next to a nested renderable file', async () => {
    // Finding 2 regression: readdir(projectDir) was non-recursive, so the
    // previous reconcile helper missed writeProjectFile('reports/output.html').
    const dir = await makeDir();
    const reportsDir = path.join(dir, 'reports');
    await mkdir(reportsDir, { recursive: true });
    await writeFile(path.join(reportsDir, 'nested-output.html'), '<html></html>');

    const wrote = await materializeInferredArtifactManifest(dir, 'reports/nested-output.html');

    expect(wrote).toBe(true);
    const manifest = JSON.parse(
      await readFile(path.join(reportsDir, 'nested-output.html.artifact.json'), 'utf8'),
    );
    expect(manifest.kind).toBe('html');
    expect(manifest.entry).toBe('reports/nested-output.html');
    expect(manifest.metadata?.inferred).toBe(true);
  });

  it('leaves an existing sidecar untouched', async () => {
    const dir = await makeDir();
    const manifestPath = path.join(dir, 'report.html.artifact.json');
    await writeFile(path.join(dir, 'report.html'), '<html></html>');
    await writeFile(manifestPath, JSON.stringify({ marker: 'preexisting' }));

    const wrote = await materializeInferredArtifactManifest(dir, 'report.html');

    expect(wrote).toBe(false);
    expect(JSON.parse(await readFile(manifestPath, 'utf8'))).toEqual({ marker: 'preexisting' });
  });

  it('skips a name that has no underlying file', async () => {
    const dir = await makeDir();

    const wrote = await materializeInferredArtifactManifest(dir, 'never-written.html');

    expect(wrote).toBe(false);
    await expect(stat(path.join(dir, 'never-written.html.artifact.json'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('skips unrenderable extensions', async () => {
    const dir = await makeDir();
    await writeFile(path.join(dir, 'bundle.zip'), 'PK');

    const wrote = await materializeInferredArtifactManifest(dir, 'bundle.zip');

    expect(wrote).toBe(false);
    await expect(stat(path.join(dir, 'bundle.zip.artifact.json'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('does not touch unrelated files in the same directory', async () => {
    // Finding 1 regression: a baseDir / linked-dir project whose run wrote
    // one file must not produce sidecars for the user's README.md, logo.svg,
    // index.html, etc. that happened to be in the same directory.
    const dir = await makeDir();
    await writeFile(path.join(dir, 'README.md'), '# user');
    await writeFile(path.join(dir, 'logo.svg'), '<svg/>');
    await writeFile(path.join(dir, 'index.html'), '<html></html>');
    await writeFile(path.join(dir, 'fresh-output.html'), '<html>new</html>');

    const wrote = await materializeInferredArtifactManifest(dir, 'fresh-output.html');

    expect(wrote).toBe(true);
    await stat(path.join(dir, 'fresh-output.html.artifact.json'));
    await expect(stat(path.join(dir, 'README.md.artifact.json'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(stat(path.join(dir, 'logo.svg.artifact.json'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(stat(path.join(dir, 'index.html.artifact.json'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });
});
