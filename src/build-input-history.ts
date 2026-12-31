import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { linkedObjects } from './build-archive';
import { scanBuildInputs, type InputWindow, type ObservedInputs } from './build-input-discovery';

export type BuildRequest = InputWindow & {
  event: 'success' | 'restore' | 'files'; command?: string; cache?: string;
};
type Summary = Omit<ObservedInputs,'units'|'matched'> & {libraryFiles?:string[]};
type Snapshot = Summary & {
  target: string; basis:'map'|'inferred'; fingerprint:string; objects:string[]; hashes?:string[]; saved:number;
};
type History = { active:string; records:Snapshot[]; commands:Record<string,string> };
type Target = { file:string; objects:Set<string>; basis:Snapshot['basis']; missing?:boolean; libraries?:Set<string> };
export type BuildObservation = Summary & {
  decision:'captured'|'retained'|'reused'|'restored'|'candidate'; target?:string;
  basis?:Snapshot['basis']; saved?:number; reason:string; changedSince?:string[];
};
const digest = (input:Buffer|string) => createHash('sha256').update(input).digest('hex');
const maxBytes = 16 * 1024 * 1024;
const empty:Summary = {files:[],external:0,remapped:0,unresolved:0,blocked:0};

function load(cache?:string):History {
  if (cache) try {
    if (statSync(cache).size > maxBytes) throw Error('Large build cache');
    const data = JSON.parse(readFileSync(cache,'utf8'));
    if (data.version === 1 && data.digest === digest(JSON.stringify(data.history))) return data.history;
  } catch { /* A missing or damaged snapshot never establishes membership. */ }
  return {active:'', records:[], commands:{}};
}
function save(cache:string|undefined,history:History) {
  if (!cache) return;
  const body = JSON.stringify({version:1,history,digest:digest(JSON.stringify(history))});
  if (Buffer.byteLength(body)>maxBytes) throw Error('Build cache limit');
  mkdirSync(path.dirname(cache),{recursive:true});
  const temp = cache+'.'+randomUUID();
  try {
    writeFileSync(temp,body,{flag:'wx',mode:0o600});
    renameSync(temp,cache);
  } finally { try { unlinkSync(temp); } catch { /* Already published. */ } }
}

// Output paths are resolved only against the workspace inventory, never opened from MAP text.
function mappedTarget(root:string, map:string, artifacts:Map<string,number>):Target|undefined {
  if (statSync(map).size > 32*1024*1024) return;
  const text = readFileSync(map,'utf8');
  const declared = /^OUTPUT\((.+?)\s+\S+\)\s*$/m.exec(text)?.[1];
  if (!declared) return;
  const dir = path.dirname(map);
  const file = [path.resolve(dir,declared),path.join(dir,path.basename(declared))].find(p=>artifacts.has(p));
  if (!file) return;
  const objects = new Set<string>();
  let missing = false;
  for (const [,input] of text.matchAll(/^LOAD (.+?\.(?:o|obj))\s*$/gmi)) {
    const object = path.isAbsolute(input) ? path.normalize(input) :
      path.resolve(path.dirname(file),path.relative(path.dirname(declared),input));
    if (artifacts.has(object)) objects.add(object);
    else if (object.startsWith(root+path.sep)) missing=true;
  }
  const libraries=linkedObjects(text,path.resolve(dir,path.relative(path.dirname(declared),'.')),artifacts);
  return {file,objects,basis:'map',missing,libraries};
}
function view(record:Snapshot|undefined, decision:BuildObservation['decision'],reason:string):BuildObservation {
  if (!record) return {...empty,decision:'candidate',reason};
  const {objects,fingerprint,hashes,...summary} = record;
  return {...summary,decision,reason};
}

// These hashes describe disk contents at observation time. They cannot prove
// which bytes the compiler saw or whether a change affected the final program.
function fingerprints(root:string, names:string[], local:ReadonlySet<string>) {
  let bytes = 0;
  const hashes:string[] = [];
  for (const name of names) {
    const file=path.join(root,name);
    if (!local.has(file)) { hashes.push(''); continue; }
    try {
      const size=statSync(file).size;
      if (size>maxBytes || (bytes+=size)>64*1024*1024) return;
      hashes.push(digest(readFileSync(file)));
    } catch { return; }
  }
  return hashes;
}

export function observeBuild(request:BuildRequest):BuildObservation {
  const history = load(request.cache);
  const find = (name:string) => history.records.find(r=>r.target===name);
  const last = find(history.active);
  const retain = (reason:string) => view(last,'retained',reason);
  if (request.event==='files' && last) return retain('File activity only · exit status unknown');
  const root = path.resolve(request.root);
  const relative = (file:string) => path.relative(root,file).split(path.sep).join('/');
  const fresh = (t:number) => t >= request.since && t < request.until+1;
  const alias = request.command && history.commands[request.command];
  const known = request.event==='restore' ? last : alias ? find(alias) : undefined;
  let selected:Target|undefined, reuse:Snapshot|undefined, reason='', fingerprint='';
  let local:ReadonlySet<string>=new Set(), nonC:ReadonlySet<string>=new Set();
  const observed = scanBuildInputs(request, (artifacts,files,other) => {
    nonC=other;
    local=files;
    if (request.event==='files') return;
    const changed = [...artifacts].filter(([,mtime])=>request.event==='success' && fresh(mtime)).map(([f])=>f);
    const outputs = new Set(changed.filter(f=>/\.(?:elf|axf|out)$/i.test(f)));
    const options:Target[] = [];
    for (const file of changed.filter(f=>/\.map$/i.test(f))) {
      const linked = mappedTarget(root,file,artifacts);
      if (!linked || !fresh(artifacts.get(linked.file)!)) continue;
      outputs.delete(linked.file);
      if ([...linked.objects].some(p=>!/\.[sS]\.o$/.test(p))) options.push(linked);
    }
    for (const file of outputs) {
      // Where a link manifest is unavailable, only propose observed siblings.
      // Never silently combine all .d files in the workspace or present this as link evidence.
      const dir = path.dirname(file), peers = new Set<string>();
      for (const r of history.records) {
        const old = path.join(root,r.target);
        if (r.basis==='inferred' && path.dirname(old)===dir && old!==file) peers.add(path.parse(old).name);
      }
      const prior = new Set(history.records.filter(r=>r.basis==='inferred' &&
        path.dirname(path.join(root,r.target))===dir).flatMap(r=>r.objects));
      const objects = new Set<string>();
      for (const [name,time] of artifacts) {
        if (name.startsWith(dir+path.sep) && /\.(o|obj)$/i.test(name) && !peers.has(path.parse(name).name)
            && (fresh(time) || prior.has(relative(name)))) objects.add(name);
      }
      const stem=path.parse(file).name;
      const programs=[...objects].filter(o=>path.parse(o).name===stem);
      if (programs.length===1) options.push({file,objects,basis:'inferred'});
    }
    if (options.length===1) {
      selected=options[0];
      if (statSync(selected.file).size<=128*1024*1024) fingerprint=digest(readFileSync(selected.file));
      return new Set([...selected.objects,...selected.libraries ?? []]);
    }
    if (options.length>1) reason='Multiple outputs changed';
    else if (changed.length) reason='Cannot bind changed artifacts to one output';
    else if (known) {
      const file = path.join(root,known.target);
      if (artifacts.has(file) && statSync(file).size<=128*1024*1024 && digest(readFileSync(file))===known.fingerprint)
        reuse=known;
      else reason='Saved output missing or replaced';
    } else reason='No matching successful build';
    // Keep first-stage observations available for compile-only builds.
    if (!last && request.event==='success' && changed.length && !options.length) return;
    return new Set();
  });
  const {units,matched,...base}=observed;
  const summary:Summary=base;
  if (selected?.libraries?.size) {
    const direct=new Set(units.filter(unit=>selected!.objects.has(path.join(root,unit.object)))
      .flatMap(unit=>[unit.source,...unit.headers]));
    const additional=summary.files.filter(name=>!direct.has(name));
    if (additional.length) {
      summary.libraryFiles=additional;
      summary.files=summary.files.filter(name=>direct.has(name));
    }
  }
  if (request.event==='files') return {...summary, decision:'candidate',reason:'Exit status unknown'};
  if (reuse) {
    const inputs=[...reuse.files,...reuse.libraryFiles ?? []];
    if (inputs.some(name=>!local.has(path.join(root,name)))) return retain('Saved input missing or no longer local');
    const restore = request.event==='restore';
    if (!restore) {
      history.active=reuse.target;
      save(request.cache,history);
    }
    const hashes = fingerprints(root,inputs,local);
    const changedSince = hashes && reuse.hashes ? inputs.filter((_,i)=>hashes[i]!==reuse!.hashes![i]) : undefined;
    const info = view(reuse,restore ? 'restored' : 'reused',
      changedSince===undefined ? 'Output verified · disk comparison unavailable' :
      changedSince.length ? 'Output unchanged · disk contents differ from last observation' :
      restore ? 'Last successful output verified' : 'No new build inputs');
    return {...info,changedSince};
  }
  if (!selected) return last ? retain(reason) : {...summary,decision:'candidate',reason};
  const target=relative(selected.file), previous=find(target);
  const missing = previous?.objects.some(name=>selected!.objects.has(path.join(root,name)) && !matched.includes(name));
  // A previous list can detect a disappearing .d, but the first link needs an independent check too.
  const found=new Set(matched), sources=new Set([...local].filter(f=>f.endsWith('.c')).map(f=>path.parse(f).name));
  const incomplete=[...selected.objects].some(object=>{
    if (found.has(relative(object))) return false;
    const stem=path.parse(object).name;
    return !/\.(s|asm|cc|cpp|cxx)$/i.test(stem) && (!nonC.has(stem) || sources.has(stem));
  });
  if (incomplete || selected.missing || missing || !fingerprint || !matched.length || !summary.files.length || summary.unresolved || summary.blocked) {
    if (last) return retain('Incomplete dependency evidence');
    return {...summary,decision:'candidate',reason:'Incomplete dependency evidence'};
  }
  const record:Snapshot = {...summary,target,objects:matched,hashes:fingerprints(root,[...summary.files,...summary.libraryFiles ?? []],local),basis:selected.basis,fingerprint,saved:request.until};
  history.active=target;
  history.records=[record,...history.records.filter(r=>r.target!==target)].slice(0,32);
  if (request.command) history.commands[request.command]=target;
  for (const [key,file] of Object.entries(history.commands)) if (!find(file)) delete history.commands[key];
  save(request.cache,history);
  return view(record,'captured',record.basis==='map' ? 'Linker MAP and compiler dependencies' : 'Inferred from observed objects without a linker MAP');
}
