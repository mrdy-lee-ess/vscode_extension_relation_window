import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, symlink, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chooseInputs, expandAdditions } from '../src/build-index-scope';

const good = { files:['a.c','out/gen.h'], target:'bin/a', basis:'map', decision:'restored', unresolved:0,blocked:0 } as const;
test('limit to a successful output only, keep the old mode and require consent per inferred output', () => {
  assert.deepEqual(chooseInputs(good,{}),['a.c','out/gen.h']);
  assert.equal(chooseInputs(good,{workspace:true}),undefined);
  assert.equal(chooseInputs({...good,decision:'candidate'},{}),undefined);
  assert.equal(chooseInputs({...good,blocked:1},{}),undefined);
  assert.equal(chooseInputs({...good,unresolved:1},{}),undefined);
  const inferred = {...good,basis:'inferred'} as const;
  assert.equal(chooseInputs(inferred,{}),undefined);
  assert.equal(chooseInputs(inferred,{accept:'bin/b'}),undefined);
  assert.deepEqual(chooseInputs(inferred,{accept:'bin/a'}),good.files);
});
test('a malformed record cannot narrow or escape a root', () => {
  for (const name of ['../bad.c','/abs.c','src/../a.c','a\\b.h','node_modules/test.c','.git/src/a.c','file:///a.c','a.txt'])
    assert.equal(chooseInputs({...good,files:[name]},{}),undefined,name);
});
test('literal folders, editor additions and generated files respect scope, deduplicate and avoid symlinks',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'dyn-local-'));
  t.after(()=>rm(root,{force:true,recursive:true}));
  await mkdir(path.join(root,'[src]'));
  for (const f of ['a.c','a.h','z.txt','denied.c']) await writeFile(path.join(root,'[src]',f),'');
  await symlink(path.join(root,'[src]'),path.join(root,'link'),'dir');
  await symlink(path.join(root,'[src]/a.h'),path.join(root,'[src]/escaped.h'));
  const allow=(name:string)=>!name.endsWith('denied.c');
  assert.deepEqual(await expandAdditions(root,['[src]','[src]/a.c','link','link/a.c','../out.c'],allow),['[src]/a.c','[src]/a.h']);
  await rm(path.join(root,'[src]/a.c'));
  assert.deepEqual(await expandAdditions(root,['[src]','[src]/a.c'],allow),['[src]/a.h']);
});
