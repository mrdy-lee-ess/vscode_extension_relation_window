import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createAnalyzer } from '../src/analyzer';
import { contextualizeFacts } from '../src/build-analysis';
import { callbackContexts } from '../src/copilot-context';
import { applyCallbackHints } from '../src/copilot-relations';
import { RelationIndex } from '../src/relations';
import { CallbackOverrideStore, makeCallbackOverride } from '../src/callback-overrides';
import { encodeNavigation } from '../src/navigation-pages';
import { SearchStore } from '../src/search-store';

async function facts() {
  const parser = await createAnalyzer(path.resolve('node_modules/web-tree-sitter/web-tree-sitter.wasm'), path.resolve('node_modules/tree-sitter-c/tree-sitter-c.wasm'));
  const text = 'typedef void(*CB)(void);static void one(void){}static void two(void){}static void run(CB cb){cb();}';
  const raw = parser.analyze('file:///p/ops.h', text);
  return ['a', 'b'].map(key => contextualizeFacts(raw, { profileId: 'A', unitId: key, key, configurationFingerprint: 'config-A',
    prepared: { key, uri: raw.uri, text, maskedText: text, entryEnvironmentFingerprint: key, inactive: [], timeline: [], resolvedIncludes: [] } }));
}
test('AI contexts and hints distinguish header call sites in separate units', async () => {
  const files = await facts(), contexts = callbackContexts(files);
  assert.equal(contexts.length, 2); assert.notEqual(contexts[0].key, contexts[1].key);
  assert.notEqual(contexts[0].fingerprint, contexts[1].fingerprint);
  assert.ok(contexts[0].snippets.every(s => s.location.context === 'a'));
  const index = new RelationIndex(); files.forEach(file => index.update(file));
  const target = files[0].symbols.find(s => s.name === 'one')!;
  applyCallbackHints(index, [{ key: contexts[0].key, callsite: contexts[0].callsite, expression: 'cb', status: 'candidates', cached: false, candidates: [{ targetId: target.id, evidence: [target.location], reason: 'candidate' }] }]);
  assert.ok(index.files.get('a')!.references.some(ref => ref.callKind === 'ai-candidate'));
  assert.ok(!index.files.get('b')!.references.some(ref => ref.callKind === 'ai-candidate'));
});
test('mixed snapshots suppress duplicate basic call sites for contextualized files',async()=>{
  const files=await facts(),parser=await createAnalyzer(path.resolve('node_modules/web-tree-sitter/web-tree-sitter.wasm'),path.resolve('node_modules/tree-sitter-c/tree-sitter-c.wasm'));
  const basic=parser.analyze(files[0].uri,files[0].text);
  const fallback=parser.analyze('file:///p/fallback.c','void fallback(void(*cb)(void)){cb();}');
  const contexts=callbackContexts([basic,...files,fallback]);
  assert.equal(contexts.length,3);assert.equal(contexts.filter(c=>!c.callsite.context).length,1);
  assert.equal(contexts.find(c=>!c.callsite.context)!.callsite.uri,fallback.uri);
});
test('fallback and contextual AI searches do not mix same-header static target identities',async()=>{
  const parser=await createAnalyzer(path.resolve('node_modules/web-tree-sitter/web-tree-sitter.wasm'),path.resolve('node_modules/tree-sitter-c/tree-sitter-c.wasm'));
  const text='typedef void(*CB)(void);struct Ops{CB cb;};static void target(void){}static void config(struct Ops*p){p->cb=target;}static void run(CB cb){cb();}';
  const raw=parser.analyze('file:///p/ops.h',text),contextual=contextualizeFacts(raw,{profileId:'A',unitId:'a',key:'a',configurationFingerprint:'A',prepared:{key:'a',uri:raw.uri,text,maskedText:text,entryEnvironmentFingerprint:'a',inactive:[],timeline:[],resolvedIncludes:[]}});
  const fallback=parser.analyze('file:///p/fallback.c','typedef void(*CB)(void);void fallback(CB cb){cb();}');
  const contexts=callbackContexts([raw,contextual,fallback]);
  for(const value of contexts){assert.ok(value.targets.length>0);assert.ok(value.targets.every(t=>t.id===(value.callsite.context?contextual:raw).symbols.find(s=>s.name==='target')!.id));}
});
test('manual callback overrides require review after a build fingerprint change', async () => {
  const [file] = await facts(), index = new RelationIndex(); index.update(file);
  const call = file.references.find(ref => ref.kind === 'call')!, one = file.symbols.find(s => s.name === 'one')!, two = file.symbols.find(s => s.name === 'two')!;
  const override = makeCallbackOverride(index, call.location, one.id, two.id), store = new CallbackOverrideStore([override]);
  assert.equal(store.resolve(index)[0].status, 'active');
  index.update({ ...file, context: { ...file.context!, configurationFingerprint: 'config-B' } });
  assert.equal(store.resolve(index)[0].status, 'needs-review');
});
test('build metadata cannot bypass the bounded AI source context',async()=>{
  const [file]=await facts(),location=file.symbols[0].location;
  file.context!.prepared.timeline.push({offset:-1,inherited:true,value:{kind:'define',location,conditions:[],macro:{name:'LARGE',body:'x'.repeat(20000),location,conditions:[]}}});
  const context=callbackContexts([file])[0];
  assert.ok(context.build!.macros.every(macro=>macro.body.length<=128));
  assert.equal(context.build!.macrosTruncated,true);
});

for (const paged of [false, true]) test('build navigation retains bounded AI inputs without preprocessing data, paged=' + paged,
  { skip: paged && !SearchStore.supported }, async t => {
    const [file] = await facts(), location = file.symbols[0].location, prepared = file.context!.prepared;
    if (paged) file.text += ' '.repeat(8192);
    file.inactive = prepared.inactive = [{ start: 0, end: 1 }];
    prepared.resolvedIncludes.push({ start: 1, uri: 'file:///p/api.h', key: 'api-a' });
    const define = (name: string, body: string, inherited = true) => prepared.timeline.push({ offset: -1, inherited,
      value: { kind: 'define', location, conditions: [], macro: { name, body, location, conditions: [] } } });
    define('LOCAL', 'not inherited', false);
    if (paged) { define('X'.repeat(65), '1'); define('LARGE', 'x'.repeat(20_000)); }
    const expected = Array.from({ length: 16 }, (_, i) => ({ name: 'FLAG_' + i, body: String(i) }));
    for (const macro of expected) define(macro.name, macro.body);
    if (paged) for (let i = 0; i < 1000; i++) define('OTHER_' + i, String(i));
    prepared.timeline.push({ offset: -1, inherited: true, value: { kind: 'undef', location, conditions: [], name: 'FLAG_0' } });
    const before = callbackContexts([file])[0], size = prepared.timeline.length;
    assert.deepEqual(before.build!.macros, expected);
    assert.equal(before.build!.macrosTruncated, paged);
    // The worker may have paged both of these separately from the source.
    for (const field of ['text', 'maskedText']) Object.defineProperty(prepared, field, {
      enumerable: true, get() { throw new Error('unexpected read of prepared.' + field); }
    });
    const store = paged ? SearchStore.temporary('portable') : undefined, index = new RelationIndex('paged', store);
    t.after(() => { index.dispose(); store?.cleanup(); });
    const packet = structuredClone(encodeNavigation(file, store));
    assert.equal(prepared.timeline.length, size, 'the worker retains the unmodified context');
    assert.deepEqual(packet.context!.prepared.timeline, []);
    assert.equal(packet.context!.prepared.text, '');
    assert.equal(packet.context!.prepared.maskedText, '');
    if (paged) assert.equal(packet.text, '');
    index.update(packet);
    const accepted = index.files.get(file.context!.key)!;
    assert.equal(accepted.text, file.text);
    assert.deepEqual(accepted.inactive, file.inactive);
    assert.deepEqual(accepted.context!.prepared.resolvedIncludes, prepared.resolvedIncludes);
    assert.equal(accepted.context!.prepared.entryEnvironmentFingerprint, prepared.entryEnvironmentFingerprint);
    assert.deepEqual(callbackContexts([accepted])[0], before);
  });

test('a cached callback reply cannot survive a change hidden by the macro summary', async () => {
  const [file] = await facts();
  file.context!.preprocessingFingerprint = 'before';
  const before = callbackContexts([file])[0];
  file.context!.preprocessingFingerprint = 'after';
  const after = callbackContexts([file])[0];
  assert.equal(after.key, before.key);
  assert.deepEqual(after.build!.macros, before.build!.macros);
  assert.notEqual(after.fingerprint, before.fingerprint);
});
