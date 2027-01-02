import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { scanBuildInputs } from '../src/build-input-discovery';

function project(t: TestContext) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'dynsight-inputs-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const since = Date.now() - 1000;
  function put(name: string, data: string | Buffer = '') {
    const file = path.join(root, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, data);
    return file;
  }
  const scan = (exclude?: string[]) => scanBuildInputs({ root, since, until: Date.now() + 1000, exclude });
  return { root, put, scan };
}

test('a nested build uses the object and prerequisites to disambiguate cwd, ignores phony rules and old objects', t => {
  const {put, scan} = project(t);
  for (const f of ['a/app/main.c', 'b/app/main.c', 'b/app/x y.h', 'inc/common.h', 'out/main.o', 'out/old.o']) put(f);
  put('out/main.d', '../../out/main.o: main.c x\\ y.h \\\r\n  ../../inc/common.h ../../inc/common.h\nx\\ y.h:\n');
  put('out/old.d', 'out/old.o: inc/old.c');
  put('inc/old.c');
  utimesSync(put('out/old.o'), 1, 1);
  assert.deepEqual(scan().files, ['b/app/main.c','b/app/x y.h','inc/common.h']);
  put('a/app/x y.h');
  assert.deepEqual(scan().files, []);
  assert.ok(scan().unresolved > 0);
});

test('a repeated foreign source prefix can be inferred from object evidence, never from one SDK basename', t => {
  const {put, scan} = project(t);
  for (const f of ['sdk/a.c','sdk/b.c','sdk/cfg.h','inc/cfg.h','bin/a.o','bin/b.o']) put(f);
  put('bin/a.d', '../bin/a.o: /mount/sdk/a.c /mount/sdk/cfg.h /toolchain/inc/cfg.h');
  assert.deepEqual(scan().files, []);
  put('bin/b.d', '../bin/b.o: /mount/sdk/b.c ../sdk/cfg.h');
  assert.deepEqual(scan().files,['sdk/a.c','sdk/b.c','sdk/cfg.h']);
  assert.equal(scan().remapped, 2);
});

test('missing outputs, link scripts, assembly, symlinks and user restrictions do not expand the C scope', t => {
  const {root, put, scan} = project(t);
  put('foo.c'); put('bar.c'); put('ignored.h'); put('x.o'); put('f.ld'); put('s.o');
  put('x.d', 'x.o: foo.c ignored.h link.h /sdk/ignored.h');
  put('s.d', 's.o: s.S ignored.h');
  put('f.d', 'f.ld: x.lds ignored.h');
  put('none.d', 'none.o: bar.c');
  symlinkSync(path.join(root, 'ignored.h'),path.join(root, 'link.h'));
  const result = scan(['ignored.h']);
  assert.deepEqual(result.files,['foo.c']);
  assert.equal(result.blocked, 1);
  assert.deepEqual(result.blockedExamples, ['ignored.h']);
  assert.ok(result.unresolved > 0);
});

function u32(...values: number[]) {
  const b = Buffer.alloc(values.length * 4);
  values.forEach((v,i) => b.writeUInt32LE(v >>> 0, i*4));
  return b;
}
test('Ninja v4 uses the last dependencies per fresh output, even for generated headers', t => {
  const {put, scan} = project(t);
  const names = ['x.c.o','../x.c','../old.h','generated.h','y.c.o','../y.c'];
  const paths = names.map((name, id) => {
    const block = Buffer.alloc(Math.ceil(name.length/4)*4);
    block.write(name);
    return Buffer.concat([u32(block.length+4),block,u32(~id)]);
  });
  for (const f of ['x.c','old.h','out/generated.h','out/x.c.o','y.c']) put(f);
  utimesSync(put('out/y.c.o'),1,1);
  put('out/.ninja_deps', Buffer.concat([Buffer.from('# ninjadeps\n'),u32(4),...paths,
    u32(0x80000014,0,0,0,1,2, 0x80000014,0,0,0,1,3, 0x80000010,4,0,0,5)]));
  assert.deepEqual(scan().files,['out/generated.h','x.c']);
  put('out/.ninja_deps', Buffer.concat([Buffer.from('# ninjadeps\n'),u32(4,0xffffffff)]));
  assert.deepEqual(scan().files,[]);
  assert.ok(scan().unresolved > 0);
});

test('an output newer than its stored Ninja record is not evidence for the old input', {skip:process.platform === 'win32'}, t => {
  const {put, scan} = project(t);
  put('x.c'); put('x.o');
  put('.ninja_deps', Buffer.concat([Buffer.from('# ninjadeps\n'),u32(4,8),Buffer.from('x.o\0'),u32(~0,8),
    Buffer.from('x.c\0'),u32(~1,0x80000010,0,1,0,1)]));
  assert.deepEqual(scan().files,[]);
  assert.ok(scan().unresolved > 0);
});

test('nested Make outputs resolve normalized parent segments', t => {
  const {put, scan} = project(t);
  put('shared/a.c'); put('out/x.o'); put('out/x.d','../out/x.o: ./../shared/a.c');
  assert.deepEqual(scan().files,['shared/a.c']);
});

test('an excluded metadata folder cannot supply evidence for files elsewhere', t => {
  const {put, scan} = project(t);
  put('a.c'); put('out/x.o'); put('separate/x.d','out/x.o: a.c');
  assert.deepEqual(scan(['separate']).files,[]);
});

test('local header exceptions are literal dependencies and cannot override Exclude or select C sources', t=>{
  const {root,put}=project(t);
  for(const name of ['App/a.c','Other/b.c','lib/[v1].h','lib/v.h','lib/blocked.h','lib/unrelated.h','a.o','b.o']) put(name);
  put('a.d','a.o: App/a.c lib/[v1].h lib/v.h lib/blocked.h');
  put('b.d','b.o: Other/b.c');
  const result=scanBuildInputs({root,since:0,until:Date.now()+1000,include:['App'],exclude:['lib/blocked.h'],
    localHeaders:['lib/[v1].h','lib/blocked.h','lib/unrelated.h','Other/b.c','lib/*.h']});
  assert.deepEqual(result.files,['App/a.c','lib/[v1].h']);
  assert.deepEqual(result.units[0].headers,['lib/[v1].h']);
  assert.equal(result.blockedSources,1);
  assert.equal(result.blocked,3);
});

test('Ninja checks timestamps only for the matching output path, not another object with the same name', t => {
  const {put, scan} = project(t);
  put('x.c'); put('a/x.o');
  const time = BigInt(Date.now()+500)*1000000n;
  put('.ninja_deps',Buffer.concat([Buffer.from('# ninjadeps\n'),u32(4,12),Buffer.from('a/x.o\0\0\0'),u32(~0,8),
    Buffer.from('x.c\0'),u32(~1,0x80000010,0,Number(time & 0xffffffffn),Number(time >> 32n),1)]));
  const newer = new Date(Number(time/1000000n)+100);
  utimesSync(put('b/x.o'),newer,newer);
  assert.deepEqual(scan().files,['x.c']);
  assert.equal(scan().unresolved,0);
});

test('where a source path is independently anchored by the object, prefer its enclosing compilation directory',t=>{
  const {put,scan}=project(t);
  for (const f of ['src/board/a/cfg.h','src/board/b/cfg.h','src/board/b/mod/x.c','obj/src/board/b/mod/x.o']) put(f);
  put('obj/x.d','../../../obj/src/board/b/mod/x.o: ../../../src/board/b/mod/x.c cfg.h');
  assert.deepEqual(scan().files,['src/board/b/cfg.h','src/board/b/mod/x.c']);
});

test('an unresolved rule for a selected object cannot silently disappear',t=>{
  const {root,put}=project(t);
  for (const f of ['a/x.c','b/x.c','obj/x.o']) put(f);
  put('obj/x.d','../obj/x.o: x.c');
  const result=scanBuildInputs({root,since:0,until:Date.now()+1000},()=>new Set([path.join(root,'obj/x.o')]));
  assert.deepEqual(result.files,[]);
  assert.equal(result.unresolved,1);
});
