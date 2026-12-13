import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AnalysisCache } from '../src/analysis-cache';
import { maxIndexMetadataBytes } from '../src/index-budget';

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
    // Fill the manifest without hitting the separate per-URI limit.
    const small = Array.from({length: 10}, (_, n) => record('file:///' + n + '.c'));
    assert.deepEqual(await cache.save(small), { saved: true });
    const file = path.join(dir, 'manifest.json'), first = JSON.parse(await readFile(file, 'utf8'));
    for (const e of first.entries) delete e.compressedDigest;
    first.previous = first.generation;
    const room = maxIndexMetadataBytes - Buffer.byteLength(JSON.stringify(first));
    const padding = 'a'.repeat(Math.floor((room - 20) / small.length));
    const large = small.map(item => record(item.raw.uri + padding));
    assert.deepEqual(await cache.save(large), { saved: true });
    const saved = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(saved.entries.length, large.length);
    assert.ok(saved.entries.every((e: {compressedDigest?: string}) => !e.compressedDigest));
    assert.ok((await AnalysisCache.open(dir, 'test')).matches(large.map(item => item.raw.uri)));
    // Leave room for the last required record, but not an oversized insertion.
    const overflow = record('file:///overflow/' + padding + 'z'.repeat(4096));
    const withOverflow = [...large.slice(0, -1), overflow, large.at(-1)!];
    assert.deepEqual(await cache.save(withOverflow), { saved: true, skipped: 1, limitReached: true });
    const stored = JSON.parse(await readFile(file, 'utf8'));
    assert.deepEqual(stored.entries.map((e: { uri: string }) => e.uri.length), large.map(item => item.raw.uri.length));
    assert.equal(stored.entries.at(-1).uri, large.at(-1)!.raw.uri);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
