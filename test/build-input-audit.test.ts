import { test } from 'node:test';
import assert from 'node:assert/strict';
import { auditScope } from '../src/build-input-audit';

test('pinned and compiled sources may overlap without changing membership', () => {
  const a = auditScope(['app.c','cfg.h','ports/table.c','cfg.h'],
    ['app.c','reference.c'], ['app.c','notes.c'], ['cfg.h'], true);
  assert.deepEqual(a.analysis, ['app.c','notes.c','ports/table.c','reference.c']);
  assert.deepEqual(a.manualOnly, ['reference.c']);
  assert.deepEqual(a.blocked, ['cfg.h']);
  assert.deepEqual(a.missing, ['cfg.h','ports/table.c']);
  assert.deepEqual(a.unobserved, ['notes.c']);
  assert.equal(a.replaceAllowed, false);
});

test('a partial set cannot evict other sources', () => {
  const a = auditScope(['a.c'], [], ['a.c','b.c'], [], false);
  assert.equal(a.replaceAllowed, false);
  assert.deepEqual(a.analysis, ['a.c','b.c']);
  assert.deepEqual(a.unobserved, ['b.c']);
  assert.equal(auditScope([], [], ['a.c'], [], true).replaceAllowed, false);
  assert.equal(auditScope(['a.c'], [], ['a.c'], [], true).replaceAllowed, true);
});
