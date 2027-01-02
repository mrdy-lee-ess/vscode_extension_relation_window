import { isUtf8 } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { explicitLink, matchCompilers, readCompilerLines, sameCompilerOptions, usesDefaultMake, type Compilation } from './observed-compiler';
import { preprocessBuild, type PreprocessJob } from './automatic-preprocessing';
import { estimateCommands, estimated } from './command-recovery';
import { linkedObjects } from './build-archive';
import { scanBuildInputs, type InputWindow, type ObservedInputs } from './build-input-discovery';

export type BuildRequest = InputWindow & {
  selectedMap?:string; variant?:string; legacyCache?:string; defaultMake?:boolean;
  event: 'success' | 'restore' | 'files'; command?: string; cache?: string; commands?:string[]; ninjaCommands?:string[]; preprocessorPath?:string;
};
type Summary = Omit<ObservedInputs,'units'|'matched'> & {libraryFiles?:string[]; compilation?:Compilation[]};
type CommandEvidence = {invocation?:string; variant?:string; equivalentInvocations?:string[]};
type Snapshot = Summary & CommandEvidence & {
  // Parallel to compilation. Each ID addresses files followed by libraryFiles.
  // An empty array is evidence of no local headers. Null means no evidence.
  headerIds?:(number[]|null)[];
  target: string; basis:'map'|'inferred'|'link'; fingerprint:string; objects:string[]; hashes?:string[]; saved:number;
};
type History = { active:string; records:Snapshot[]; commands:Record<string,string> };
type Target = { file:string; objects:Set<string>; basis:Snapshot['basis']; missing?:boolean; libraries?:Set<string> };
export type HeaderIndexRef = {cache:string; target:string; key:string; unavailable?:number[]};
export type BuildObservation = Summary & CommandEvidence & {
  navigationOnly?:'selected-map'|'filtered-headers'|'previous';
  pendingHeaderEvidence?:boolean;
  headerIndex?:HeaderIndexRef;
  commandAudit?:ReturnType<typeof auditCommands>;
  conditionInputs?:[string,string][];
  decision:'captured'|'retained'|'reused'|'restored'|'candidate'; target?:string;
  basis?:Snapshot['basis']; saved?:number; reason:string; changedSince?:string[]; rebuilt?:string[]; builtInputs?:[string,string][]; optionsChanged?:string[]; unverified?:string[];
};
const digest = (input:Buffer|string) => createHash('sha256').update(input).digest('hex');
const maxBytes = 16 * 1024 * 1024;
const empty:Summary = {files:[],external:0,remapped:0,unresolved:0,blocked:0};

function load(cache?:string):History {
  if (cache) try {
    if (statSync(cache).size > maxBytes) throw Error('Large build cache');
    const data = JSON.parse(readFileSync(cache,'utf8'));
    if ((data.version === 1 || data.version === 2) && data.digest === digest(JSON.stringify(data.history))) {
      const history:History=data.history;
      // v1 could accept a shadowed header or an unrelated Make flag. Keep
      // observed commands and input revisions, but never reuse old guesses.
      if(data.version===1) for(const record of history.records) {
        for(const row of record.compilation??[]) if(estimated(row)) clearEstimate(row);
      }
      return history;
    }
  } catch { /* A missing or damaged snapshot never establishes membership. */ }
  return {active:'', records:[], commands:{}};
}
function clearEstimate(row:Compilation) {
  delete row.argv; delete row.origin; delete row.cwd;
  delete row.emitted; delete row.tables; delete row.lineOrigin; delete row.macroConditions;
}
function save(cache:string|undefined,history:History) {
  if (!cache) return;
  // Limit by size as well as by record count. Large command lists must
  // not disable incremental builds for all other targets.
  let body:string;
  for (;;) {
    body=JSON.stringify({version:2,history,digest:digest(JSON.stringify(history))});
    if (Buffer.byteLength(body)<=maxBytes) break;
    const discard=history.records.length-1-(history.records.at(-1)?.target===history.active?1:0);
    if (discard<0) {
      if (history.records[0]?.headerIds) { delete history.records[0].headerIds; continue; }
      if (!history.records[0]?.compilation) throw Error('Build cache limit');
      delete history.records[0].compilation;
      delete history.records[0].equivalentInvocations;
    } else {
      const [old]=history.records.splice(discard,1);
      for (const [key,target] of Object.entries(history.commands)) if (target===old.target) delete history.commands[key];
    }
  }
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
  const outputs=text.matchAll(/^OUTPUT\((.+?)\s+\S+\)\s*$/gm);
  const declared=outputs.next().value?.[1];
  if (!declared || !outputs.next().done) return;
  const dir = path.dirname(map);
  // Relative OUTPUT is usually relative to the linker's cwd. Accept a sibling
  // of the MAP only if the *entire* declared path suffix agrees.
  const suffix=path.normalize(declared).replace(/^(?:\.\.[\\/])+/,'');
  const candidates=new Set([path.resolve(dir,declared)]);
  if (!path.isAbsolute(declared)) {
    const sibling=path.join(dir,path.basename(declared));
    if (sibling.endsWith(path.sep+suffix)) candidates.add(sibling);
  }
  const matches=[...candidates].filter(p=>artifacts.has(p));
  if (matches.length!==1) return;
  const file=matches[0];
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
  const {objects,fingerprint,hashes,headerIds,...summary} = record;
  return {...summary,decision,reason};
}

function equivalents(old:Snapshot|undefined, next:Snapshot) {
  if (!old?.invocation || !next.invocation || old.target!==next.target ||
      old.basis==='inferred' || next.basis==='inferred' ||
      (old.variant??old.invocation)!==(next.variant??next.invocation) ||
      !old.compilation?.length || old.compilation.length!==next.compilation?.length) return;
  const prior=new Map(old.compilation.map(row=>[row.object,row]));
  for (const row of next.compilation) {
    const before=prior.get(row.object);
    if (!before?.stamp || !row.stamp || before.source!==row.source || before.cwd===undefined || before.cwd!==row.cwd ||
        !before.argv?.length || !row.argv?.length || estimated(before) || estimated(row) ||
        !sameCompilerOptions(before.argv,row.argv)) return;
  }
  const aliases=[old.invocation,...old.equivalentInvocations??[]].filter(id=>id!==next.invocation);
  return aliases.length ? aliases.slice(0,16) : undefined;
}

// A command can move to a different target while the old one remains on disk.
function pruneBindings(history:History) {
  for (const record of history.records) {
    if (record.invocation && history.commands[record.invocation]!==record.target) delete record.invocation;
    if (!record.equivalentInvocations) continue;
    record.equivalentInvocations=record.equivalentInvocations.filter(id=>history.commands[id]===record.target);
    if (!record.equivalentInvocations.length) delete record.equivalentInvocations;
  }
}

function headerData(record:Snapshot, unavailable?:number[]) {
  if (!record.headerIds || record.headerIds.length!==record.compilation?.length) return;
  const ids=record.headerIds, missing=new Set(unavailable);
  const files=[...record.files,...record.libraryFiles??[]];
  const units=record.compilation.flatMap(({source,object},i)=>{
    const headers=ids[i];
    return headers && !missing.has(i) ? [{source,object,headers}] : [];
  });
  if (units.length) return {target:record.target,files,units};
}

// The extension carries a handle only. The engine reads the same atomic
// history as the observer and rejects a newer snapshot under the same path.
function headerRef(cache:string|undefined, record:Snapshot, rows=record.compilation):HeaderIndexRef|undefined {
  if (!cache || !record.headerIds || !rows) return;
  const unavailable=rows.flatMap((row,i)=>row.stamp ? [] : [i]);
  const data=headerData(record,unavailable);
  if (data) return {cache,target:record.target,key:digest(JSON.stringify(data)),unavailable};
}

export function readBuildHeaders(ref:HeaderIndexRef) {
  const record=load(ref.cache).records.find(item=>item.target===ref.target);
  const data=record && headerData(record,ref.unavailable);
  return data && digest(JSON.stringify(data))===ref.key ? data : undefined;
}

// Revalidate just this compilation. A prior clean build cannot vouch for
// a later edit to the including C, an earlier header or a replaced object.
export function readHeaderUnit(root:string, ref:HeaderIndexRef, source:string, object:string, header:string) {
  const record=load(ref.cache).records.find(item=>item.target===ref.target);
  const data=record && headerData(record,ref.unavailable);
  if (!data || !record?.hashes || digest(JSON.stringify(data))!==ref.key) return;
  const unit=data.units.find(item=>item.source===source && item.object===object);
  const row=record.compilation?.find(item=>item.source===source && item.object===object);
  if (!unit || !row?.stamp || row.inputOverrides?.length) return;
  const headers=unit.headers.map(id=>data.files[id]);
  if (!headers.includes(header)) return;
  try {
    const base=realpathSync(root), hashes=record.hashes;
    const local=(name:string)=>{
      const file=path.resolve(base,name);
      if (!file.startsWith(base+path.sep) || realpathSync(file)!==file) throw Error('Build input moved');
      return file;
    };
    const file=local(object);
    if (objectStamp(file)!==row.stamp) return;
    for (const id of [data.files.indexOf(source),...unit.headers]) {
      const input=local(data.files[id]);
      if (statSync(input).size>maxBytes || digest(readFileSync(input))!==hashes[id]) return;
    }
    return {row,headers};
  } catch { return; }
}

// Older snapshots have the union only. On the first successful no-op build
// accept original depfiles only if every source and object still matches.
function restoreHeaderIds(request:BuildRequest, record:Snapshot, inputs:string[]) {
  if (!record.compilation?.length) return;
  const objects=new Set(record.compilation.map(row=>path.resolve(request.root,row.object)));
  const scan=scanBuildInputs({...request,until:record.saved},()=>objects);
  const ids=new Map(inputs.map((name,id)=>[name,id]));
  if (scan.unresolved || scan.blocked || scan.units.length!==objects.size ||
      scan.files.length!==ids.size || scan.files.some(name=>!ids.has(name))) return;
  const units=new Map(scan.units.map(unit=>[unit.object,unit]));
  if (record.compilation.some(row=>units.get(row.object)?.source!==row.source)) return;
  record.headerIds=record.compilation.map(row=>[...new Set(units.get(row.object)!.headers)].map(name=>ids.get(name)!));
}

// These hashes describe disk contents at observation time. They cannot prove
// which bytes the compiler saw or whether a change affected the final program.
function fingerprints(root:string, names:string[], local:ReadonlySet<string>, textHashes:[string,string][]) {
  let bytes = 0;
  const hashes:string[] = [];
  for (const name of names) {
    const file=path.join(root,name);
    if (!local.has(file)) { hashes.push(''); continue; }
    try {
      const size=statSync(file).size;
      if (size>maxBytes || (bytes+=size)>64*1024*1024) return;
      const data=readFileSync(file);
      const hash=digest(data);
      hashes.push(hash);
      // The index uses decoded editor text, while disk drift compares raw bytes.
      const plain=isUtf8(data) && !(data[0]===0xef && data[1]===0xbb && data[2]===0xbf);
      textHashes.push([name,plain ? hash : digest(data.toString('utf8').replace(/^\uFEFF/,''))]);
    } catch { return; }
  }
  return hashes;
}

// Never carry flags across an object replacement, even at the same path and mtime.
function objectStamp(name:string,artifacts?:Map<string,number>) {
  if (artifacts && !artifacts.has(name)) return '';
  const stat=statSync(name);
  return stat.size<=maxBytes ? stat.mtimeMs+'-'+digest(readFileSync(name)) : '';
}

// Start from the local dependency pairs, not the command stream. One source
// can produce multiple objects, including members of a linked archive.
function auditCommands(expected:Pick<Compilation,'source'|'object'>[], rows:Compilation[],
    fresh?: (object:string)=>boolean) {
  if (!expected.length) return;
  const byObject=new Map(rows.map(row=>[row.object,row]));
  const missing:{source:string;object:string;fresh:boolean}[]=[];
  let rebuilt=0,freshMatched=0,estimates=0;
  for (const {source,object} of expected) {
    const row=byObject.get(object), built=fresh?.(object)??false;
    if (built) rebuilt++;
    if (!row?.stamp || row.source!==source || !row.argv?.length) missing.push({source,object,fresh:built});
    else if (estimated(row)) estimates++;
    else if (built) freshMatched++;
  }
  return {expected:expected.length,matched:expected.length-missing.length-estimates,...(estimates?{estimated:estimates}:{}),fresh:rebuilt,freshMatched,missing};
}

export function observeBuild(request:BuildRequest & {preprocessorPath?:undefined}):BuildObservation;
export function observeBuild(request:BuildRequest):BuildObservation|Promise<BuildObservation>;
export function observeBuild(request:BuildRequest):BuildObservation|Promise<BuildObservation> {
  const history = load(request.legacyCache??request.cache);
  pruneBindings(history);
  if (!request.preprocessorPath) for (const record of history.records) {
    for (const row of record.compilation??[]) if (row.lineOrigin==='local' || row.headerInputDigest || row.macroConditions || estimated(row)) {
      if (estimated(row)) { delete row.argv; delete row.origin; delete row.cwd; }
      delete row.macroConditions;
      delete row.emitted;
      delete row.tables;
      delete row.lineOrigin;
      delete row.headerInputDigest;
    }
  }
  const find = (name:string) => history.records.find(r=>r.target===name);
  const last = find(history.active);
  const retain = (reason:string) => view(last,'retained',reason);
  if (request.event==='files' && last) return retain('File activity only · exit status unknown');
  const root = path.resolve(request.root);
  const relative = (file:string) => path.relative(root,file).split(path.sep).join('/');
  const fresh = (t:number) => t >= request.since && t < request.until+1;
  const alias = request.command && history.commands[request.command];
  const candidate=alias ? find(alias) : undefined;
  const known = request.event==='restore' ? last : candidate && request.command &&
    (candidate.invocation===request.command || candidate.equivalentInvocations?.includes(request.command)) ? candidate : undefined;
  let selected:Target|undefined, reuse:Snapshot|undefined, reason='', fingerprint='';
  let inventory=new Map<string,number>();
  let local:ReadonlySet<string>=new Set(), nonC:ReadonlySet<string>=new Set();
  const startupMap = request.event==='restore' && !last ? request.selectedMap : undefined;
  // Include older .d paths for the selected output only. This is a source
  // inventory, never an inferred command, a successful build or a cache write.
  const observed = scanBuildInputs(startupMap ? {...request,since:0} : request, (artifacts,files,other) => {
    inventory=artifacts;
    nonC=other;
    local=files;
    if (request.event==='files') return;
    if (startupMap) {
      if (artifacts.has(startupMap) && /\.map$/i.test(startupMap)) {
        const linked=mappedTarget(root,startupMap,artifacts);
        if (linked && linked.objects.size && !linked.missing) {
          selected=linked;
          return new Set([...linked.objects,...linked.libraries ?? []]);
        }
      }
      reason='Selected MAP has no matching local output';
      return new Set();
    }
    const changed = [...artifacts].filter(([name,mtime])=>request.event==='success' && fresh(mtime) && !/\.i$/i.test(name)).map(([f])=>f);
    const outputs = new Set(changed.filter(f=>/\.(?:elf|axf|out)$/i.test(f)));
    const options:Target[] = [];
    for (const file of changed.filter(f=>/\.map$/i.test(f))) {
      const linked = mappedTarget(root,file,artifacts);
      if (!linked || !fresh(artifacts.get(linked.file)!)) continue;
      outputs.delete(linked.file);
      if ([...linked.objects].some(p=>!/\.[sS]\.o$/.test(p))) options.push(linked);
    }
    for (const file of outputs) {
      const linked=explicitLink(request.commands??[], file, artifacts, root);
      if (linked) { options.push({file,objects:linked,basis:'link'}); continue; }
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
  const textHashes:[string,string][]=[];
  const verifiedInputs=(rows:Compilation[]|undefined,clean:boolean) =>
    clean && rows?.some(row=>row.emitted || row.macroConditions || row.headerInputDigest) ? textHashes : undefined;
  if (reuse) {
    const inputs=[...reuse.files,...reuse.libraryFiles ?? []];
    if (inputs.some(name=>!local.has(path.join(root,name)))) return retain('Saved input missing or no longer local');
    const restore = request.event==='restore';
    const hashes = fingerprints(root,inputs,local,textHashes);
    const mixed = new Set(reuse.compilation?.flatMap(row=>row.inputOverrides?.map(([name])=>name)??[]));
    const changedSince = hashes && reuse.hashes
      ? inputs.filter((name,i)=>mixed.has(name) || hashes[i]!==reuse!.hashes![i]) : undefined;
    const info = view(reuse,restore ? 'restored' : 'reused',
      changedSince===undefined ? 'Output verified · disk comparison unavailable' :
      changedSince.length ? 'Output unchanged · disk contents differ from last observation' :
      restore ? 'Last successful output verified' : 'No new build inputs');
    const unverified:string[]=[];
    const compilation=reuse.compilation?.map(row=>{
      if (row.stamp && row.stamp===objectStamp(path.join(root,row.object),inventory)) return row;
      unverified.push(row.source);
      return {source:row.source,object:row.object,stamp:''};
    });
    if (!restore || request.legacyCache) {
      if (!restore && !reuse.headerIds && changedSince?.length===0 && !unverified.length) restoreHeaderIds(request,reuse,inputs);
      history.active=reuse.target;
      save(request.cache,history);
    }
    const conditionInputs=verifiedInputs(compilation,changedSince?.length===0 && !unverified.length);
    // The saved table includes a row even for an unmatched dependency pair.
    const commandAudit=reuse.basis!=='inferred' && reuse.compilation && compilation ? auditCommands(reuse.compilation,compilation) : undefined;
    if (unverified.length || !commandAudit || commandAudit.matched!==commandAudit.expected) delete info.equivalentInvocations;
    return {...info,compilation,changedSince,unverified,rebuilt:[],conditionInputs,commandAudit,
      headerIndex:headerRef(request.cache,reuse,compilation)};
  }
  if (!selected) {
    if (!last) return {...summary,decision:'candidate',reason};
    const previous=retain(reason);
    if (request.event==='restore' && last.basis!=='inferred' &&
        [...last.files,...last.libraryFiles??[]].every(name=>local.has(path.join(root,name))))
      previous.navigationOnly='previous';
    return previous;
  }
  const target=relative(selected.file), previous=find(target);
  const found=new Set(matched), sources=new Set([...local].filter(f=>f.endsWith('.c')).map(f=>path.parse(f).name));
  // A disappearing .d must not shrink the denominator, including local archive members.
  const missing = previous?.objects.some(name=>!found.has(name) &&
    (selected!.objects.has(path.join(root,name)) || selected!.libraries?.has(path.join(root,name))));
  const linkedFiles=[...selected.objects,...selected.libraries??[]];
  const incomplete=linkedFiles.some(object=>{
    if (found.has(relative(object))) return false;
    const stem=path.parse(object).name;
    return !/\.(s|asm|cc|cpp|cxx)$/i.test(stem) && (!nonC.has(stem) || sources.has(stem));
  });
  const completeObjects=!incomplete && !selected.missing && !missing && matched.length>0 &&
    units.length===matched.length && !summary.blockedSources && !summary.unresolved && !!summary.files.length;
  if (completeObjects && startupMap) {
    const linkedAt=Math.min(inventory.get(startupMap)!,inventory.get(selected.file)!);
    if (linkedFiles.every(file=>inventory.get(file)!<=linkedAt) &&
        units.every(u=>u.dep && inventory.get(u.dep.file)!<=linkedAt))
      return {...summary,target,basis:'map',decision:'candidate',navigationOnly:'selected-map',
        reason:'Selected MAP and dependency files for navigation only. Build options unverified.'};
  }
  if (!completeObjects || !fingerprint || summary.blocked) {
    const onlyHeaders=!startupMap && completeObjects && !!fingerprint && !!summary.blocked && selected.basis!=='inferred';
    if (last) {
      // These dependencies belong to the new scan, never to the retained snapshot.
      const sameBuild=last.basis!=='inferred' && last.target===target && last.invocation===request.command;
      return {...retain('Incomplete dependency evidence'),blocked:summary.blocked,blockedExamples:summary.blockedExamples,
        ...(onlyHeaders && sameBuild ? {pendingHeaderEvidence:true} : {})};
    }
    if (onlyHeaders)
      return {...summary,target,basis:selected.basis,invocation:request.command,variant:request.variant,decision:'candidate',navigationOnly:'filtered-headers',
        reason:'Some dependency headers are outside the configured scope. Navigation only.'};
    return {...summary,decision:'candidate',reason:'Incomplete dependency evidence'};
  }
  const inputs=[...summary.files,...summary.libraryFiles??[]];
  const fileIds=new Map(inputs.map((name,id)=>[name,id]));
  const headerIds:NonNullable<Snapshot['headerIds']>=[];
  const hashes=fingerprints(root,inputs,local,textHashes);
  const lines=readCompilerLines(inventory,request.since);
  const jobs:PreprocessJob[]=[];
  const current=new Map(inputs.map((n,i)=>[n,hashes?.[i]]));
  const priorInputs=[...previous?.files??[],...previous?.libraryFiles??[]];
  const prior=new Map(priorInputs.map((n,i)=>[n,previous?.hashes?.[i]]));
  const priorHeaders=new Map(previous?.compilation?.map((row,i)=>[row.object,previous?.headerIds?.[i]]));
  const byObject=new Map(previous?.compilation?.map(c=>[c.object,c]));
  const matches=matchCompilers(root,units,inventory,request.commands??[],request.ninjaCommands);
  const commands=matches?.found;
  const rebuilt:string[]=[], optionsChanged:string[]=[], unverified:string[]=[];
  const pending=new Set<string>(), compiled=new Set<string>();
  const versions=new Map<string,string>();
  const times=new Map<string,number>();
  const newer=(name:string,time:number)=>{
    if (!times.has(name)) times.set(name,statSync(path.join(root,name)).mtimeMs);
    return times.get(name)!>time;
  };
  summary.compilation=units.map(u=>{
    const file=path.join(root,u.object), stamp=objectStamp(file,inventory);
    const old=byObject.get(u.object),command=commands?.get(u.object);
    const headers=new Set(u.headers), deps=[u.source,...headers], built=fresh(inventory.get(file)!);
    const reuseObject=!built && stamp && old?.stamp===stamp && old.source===u.source;
    // File IDs can shift after an incremental link. Compare the actual names
    // before accepting a changed depfile for an unchanged object.
    const priorIds=priorHeaders.get(u.object);
    const sameHeaders=priorIds===undefined ? !u.dep :
      priorIds && priorIds.length===headers.size && priorIds.every(id=>headers.has(priorInputs[id]));
    headerIds.push(stamp && (built || (reuseObject && sameHeaders)) ? Array.from(headers,name=>fileIds.get(name)!) : null);
    const row:Compilation=reuseObject ? {...old} : {source:u.source,object:u.object,stamp};
    const exceptions=new Map(old?.inputOverrides);
    delete row.inputOverrides;
    if (built) rebuilt.push(u.source);
    else if (!reuseObject) unverified.push(u.source);
    if (hashes) for (const name of deps) {
      const disk=current.get(name)!;
      // A save during linking can be newer than the fresh object. An
      // unchanged sibling keeps its own last observed header version.
      const priorVersion=exceptions.get(name)??prior.get(name);
      const version=!built && priorVersion!==undefined ? priorVersion :
        newer(name,inventory.get(file)!) ? '' : disk;
      if (version!==disk) pending.add(name);
      if (built) compiled.add(name);
      if (!versions.has(name)) versions.set(name,version);
      else if (versions.get(name)!==version) (row.inputOverrides??=[]).push([name,version]);
    }
    if (reuseObject || !stamp || !command || (!built && (command.origin==='terminal'||command.origin==='process'))) return row;
    const cwd=relative(command.cwd!);
    const agrees=old?.argv && old.source===u.source && old.cwd===cwd && sameCompilerOptions(old.argv,command.argv);
    // Old metadata cannot override a later, different live compile.
    if (previous && old && command.time!==undefined && command.time<=previous.saved && !agrees) {
      // A newly recorded Ninja object can confirm its own direct rule after
      // a missing command. A database or an unrelated log cannot do this.
      if (old.argv || !built || old.source!==u.source || command.origin!=='ninja' || u.ninjaCwd!==command.cwd) return row;
    }
    row.cwd=cwd;
    row.argv=command.argv;
    row.origin=command.origin;
    if (built && hashes) row.emitted=lines(file,command.argv,t=>deps.every(name=>!newer(name,t)),row);
    if (request.preprocessorPath && built && hashes && !row.emitted && deps.every(name=>!pending.has(name))) {
      jobs.push({row,inputs:deps,mounted:u.mountedSource,time:inventory.get(file)!});
    }
    if (old?.argv && !agrees) optionsChanged.push(u.source);
    return row;
  });
  if (hashes) inputs.forEach((name,i)=>{hashes[i]=versions.get(name)??hashes[i];});
  const record:Snapshot = {...summary,target,invocation:request.command,variant:request.variant,objects:matched,hashes,headerIds,basis:selected.basis,fingerprint,saved:request.until};
  history.active=target;
  history.records=[record,...history.records.filter(r=>r.target!==target)].slice(0,32);
  if (request.command) history.commands[request.command]=target;
  const publish=():BuildObservation=>{
    if (!unverified.length) record.equivalentInvocations=equivalents(previous,record);
    for (const [key,file] of Object.entries(history.commands)) {
      if (!find(file) || (file===target && key!==request.command && !record.equivalentInvocations?.includes(key)))
        delete history.commands[key];
    }
    pruneBindings(history);
    save(request.cache,history);
    reason=record.basis==='link'?'Observed link command and compiler dependencies':
      record.basis==='map' ? 'Linker MAP and compiler dependencies' : 'Inferred from observed objects without a linker MAP';
    if (!hashes) reason+=' · disk comparison unavailable';
    const builtInputs:[string,string][]=[];
    for (const name of compiled) {
      const hash=current.get(name);
      if(hash && !pending.has(name)) builtInputs.push([name,hash]);
    }
    const conditionInputs=verifiedInputs(record.compilation,!!hashes && !pending.size && !unverified.length);
    const commandAudit=record.basis==='inferred' || !record.compilation ? undefined :
      auditCommands(units,record.compilation,object=>fresh(inventory.get(path.join(root,object))!));
    return {...view(record,'captured',reason),rebuilt,builtInputs,optionsChanged,unverified,conditionInputs,commandAudit,
      headerIndex:headerRef(request.cache,record),
      changedSince:hashes?[...pending]:undefined};
  };
  if (request.preprocessorPath && selected.basis!=='inferred' && hashes && !pending.size && !unverified.length) {
    if (matches && summary.compilation.some(r=>!r.argv)) {
      const repeat=request.command && previous?.invocation===request.command && previous.hashes &&
        inputs.length===prior.size && inputs.every(name=>prior.get(name)===current.get(name));
      const candidates=estimateCommands(root,units,summary.compilation,matches.known,inventory,fresh,byObject,!!repeat);
      jobs.push(...candidates);
    }
    const defaultMake=request.defaultMake??usesDefaultMake(request.command??'');
    if (jobs.length) return preprocessBuild(root,request.preprocessorPath,jobs,defaultMake).then(()=>{
      for (const {row} of jobs) {
        if (!estimated(row)) continue;
        // Compare the complete proposal, including any per-file flag recovered by CPP.
        const prior=byObject.get(row.object)?.argv;
        if ((!row.emitted && !row.macroConditions) || prior && (prior.length!==row.argv?.length ||
            prior.some((arg,i)=>arg!==row.argv![i]))) {
          clearEstimate(row);
        }
      }
      return publish();
    });
  }
  return publish();
}
