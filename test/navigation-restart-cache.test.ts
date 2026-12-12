import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readNavigationSnapshot, writeNavigationSnapshot } from '../src/navigation-restart-cache';
import type { FileAnalysis } from '../src/model';
import { fileCounts } from '../src/resident-analysis';
import { snapshotDependencies } from '../src/snapshot-dependencies';

test('restart facts are bound to the analysis and policy, and optional when damaged or over budget', () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'dynsight-nav-save-'));
  try {
    const file: FileAnalysis = { uri: 'file:///src.c', text: 'void run(){}', symbols: [], references: [], includes: [], issues: [] };
    const snapshot = { file: { ...file, text: '' }, counts: fileCounts(file), dependencies: snapshotDependencies(file), weight: 0, callbacks: true };
    const digest = 'a'.repeat(64);
    assert.equal(writeNavigationSnapshot(directory, digest, snapshot, 4), 0);
    assert.ok(writeNavigationSnapshot(directory, digest, snapshot, 65536) > 0);
    assert.deepEqual(readNavigationSnapshot(directory, digest, file.uri, true), snapshot);
    assert.equal(readNavigationSnapshot(directory, digest, 'file:///other.c', true), undefined);
    assert.equal(readNavigationSnapshot(directory, digest, file.uri, false), undefined);
    assert.equal(readNavigationSnapshot(directory, 'b'.repeat(64), file.uri, true), undefined);
    writeFileSync(path.join(directory, readdirSync(directory)[0]), Buffer.from('incomplete'));
    assert.equal(readNavigationSnapshot(directory, digest, file.uri, true), undefined);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('restored navigation pages retain search results, full function records and source after the old store closes', async () => {
  const { createAnalyzer } = await import('../src/analyzer');
  const { SearchStore } = await import('../src/search-store');
  const { encodeNavigation, isNavigationPacket, recordsFromPacket } = await import('../src/navigation-pages');
  const { capturePublishedNavigation, restorePublishedNavigation } = await import('../src/navigation-restart-cache');
  const directory = mkdtempSync(path.join(os.tmpdir(), 'dynsight-nav-pages-'));
  let store = new SearchStore(path.join(directory, 'first.sqlite'), 'native');
  try {
    const parser = await createAnalyzer('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'node_modules/tree-sitter-c/tree-sitter-c.wasm');
    const input = parser.analyze('file:///src.c', 'void callee(void){}void run(void){'+'callee();'.repeat(700)+'}');
    const packet = encodeNavigation(input, store);
    assert.ok(isNavigationPacket(packet));
    const snapshot = { file: input, counts: fileCounts(input), dependencies: snapshotDependencies(input), weight: 1, callbacks: true };
    const captured = capturePublishedNavigation(snapshot, packet.navigation, store);
    assert.ok(captured?.pages);
    assert.equal(captured.file.symbols.length, 0);
    assert.ok(writeNavigationSnapshot(directory, '1'.repeat(64), captured, 4*1024*1024)>0);
    store.close();
    store = new SearchStore(path.join(directory, 'second.sqlite'), 'native');
    const saved = readNavigationSnapshot(directory, '1'.repeat(64), input.uri, true)!;
    const write = store.write;
    store.write = () => { throw new Error('temporary search database error'); };
    assert.equal(restorePublishedNavigation(saved, input.text, store), undefined);
    store.write = write;
    const output = restorePublishedNavigation(saved, input.text, store);
    assert.ok(output && isNavigationPacket(output));
    for (const field of ['symbols','references','functionArguments','callbackRegistrations'] as const)
      assert.deepEqual(recordsFromPacket(output,field,store), input[field]);
    assert.equal(store.statement('SELECT count(*) AS n FROM rows WHERE folded=?').get('callee')?.n, 1);
    assert.ok(output.navigation.source && !output.text);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});
