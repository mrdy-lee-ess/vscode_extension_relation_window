import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AnalysisCache } from '../src/analysis-cache';

test('pinned compressed bytes require the current source, analysis options, and intact private copy', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dynsight-cache-verification-'));
  try {
    const cache = await AnalysisCache.open(dir, 'test');
    const raw = { uri: 'file:///source.c', text: 'void call(void) {}', symbols: [], references: [], issues: [], includes: [] };
    assert.equal((await cache.save([{ raw, derived: raw, skip: true, expandMacros: false }])).saved, true);
    const page = cache.pin(dir)!.get(raw.uri)!;
    assert.equal(cache.verifyPinned(page, raw.text, true, false), true);
    assert.equal(cache.verifyPinned(page, raw.text + ' ', true, false), false);
    assert.equal(cache.verifyPinned(page, raw.text, false, false), false);
    assert.equal(cache.verifyPinned(page, raw.text, true, true), false);
    const bytes = await readFile(page.filename);
    bytes[bytes.length >> 1] ^= 1;
    await writeFile(page.filename, bytes);
    assert.equal(cache.verifyPinned(page, raw.text, true, false), false);
    assert.equal((await cache.save([{ reuse: page }])).saved, false);
    assert.equal((await cache.restore(raw.uri, raw.text, true, false))?.raw.text, raw.text);

    const file = path.join(dir, 'manifest.json'), manifest = JSON.parse(await readFile(file, 'utf8'));
    delete manifest.entries[0].compressedDigest;
    await writeFile(file, JSON.stringify(manifest));
    await writeFile(path.join(dir, 'manifest.backup.json'), JSON.stringify(manifest));
    const old = await AnalysisCache.open(dir, 'test');
    const oldPage = old.pin(dir)!.get(raw.uri)!;
    assert.equal(old.verifyPinned(oldPage, raw.text, true, false), false);
    assert.equal((await old.restore(raw.uri, raw.text, true, false))?.raw.text, raw.text);
    assert.equal((await old.save([{ reuse: oldPage }])).saved, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('republishing an equivalent gzip verifies its logical digest and seals the new compressed bytes', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dynsight-cache-repacked-'));
  try {
    const cache = await AnalysisCache.open(dir, 'test');
    const raw = { uri: 'file:///repacked.c', text: 'int main(void) {}', symbols: [], references: [], issues: [], includes: [] };
    assert.equal((await cache.save([{ raw, derived: raw, skip: false, expandMacros: true }])).saved, true);
    const page = cache.pin(dir)!.get(raw.uri)!;
    const bytes = await readFile(page.filename);
    bytes[4] ^= 1; // Gzip MTIME is independent of its payload.
    await writeFile(page.filename, bytes);
    assert.equal(cache.verifyPinned(page, raw.text, false, true), false);
    assert.equal((await cache.save([{ reuse: page }])).saved, true);
    const fresh = cache.pin(dir)!.get(raw.uri)!;
    assert.notEqual(page.entry.compressedDigest, fresh.entry.compressedDigest);
    assert.equal(cache.verifyPinned(fresh, raw.text, false, true), true);
    assert.deepEqual((await cache.restore(raw.uri, raw.text, false, true))?.raw, raw);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('optional compressed digests leave room for all records when the manifest is almost full', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dynsight-cache-full-manifest-'));
  try {
    const cache = await AnalysisCache.open(dir, 'test');
    function record(uri: string) {
      const raw = { uri, text: '', symbols: [], references: [], issues: [], includes: [] };
      return { raw, derived: raw, skip: true, expandMacros: false };
    }
    const one = record('file:///a.c'), two = record('file:///z.c');
    assert.deepEqual(await cache.save([one, two]), { saved: true });
    const file = path.join(dir, 'manifest.json'), first = JSON.parse(await readFile(file, 'utf8'));
    for (const e of first.entries) delete e.compressedDigest;
    first.previous = first.generation;
    const room = 4 * 1024 * 1024 - Buffer.byteLength(JSON.stringify(first));
    const large = record(one.raw.uri + 'a'.repeat(room - 20));
    assert.deepEqual(await cache.save([large, two]), { saved: true });
    const saved = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(saved.entries.length, 2);
    assert.ok(saved.entries.every((e: {compressedDigest?: string}) => !e.compressedDigest));
    assert.ok((await AnalysisCache.open(dir, 'test')).matches([large.raw.uri, two.raw.uri]));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
