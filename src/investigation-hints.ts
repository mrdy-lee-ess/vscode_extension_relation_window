import type { ContextFile, InvestigationContext } from './investigation-context';

export interface ProjectScope {
  roots?:string[];
  linked?(uri:string):boolean;
  included?(uri:string):boolean;
}

interface FileHint {
  id:string;
  file:string;
  module?:string;
  build?:true;
  linked?:true;
  includes?:{file:string; uncertain:boolean}[];
  symbols?:{symbol?:string; name:string; kind:string; line:number}[];
  operations?:{owner:string; name:string; kind:string; line:number}[];
}

function fileLabel(uri:string,prefixes:string[]) {
  // The most specific root also protects names of nested workspace folders.
  const root=prefixes.find(prefix=>uri.startsWith(prefix));
  if ((!root && prefixes.length) || /[?#]/.test(uri)) return;
  const relative=root ? uri.slice(root.length) : uri.slice(uri.lastIndexOf('/')+1);
  let parts:string[];
  try { parts=relative.split('/').map(decodeURIComponent); } catch { return; }
  if (parts.some(part=>!part || part==='.' || part==='..' || /[\\/\x00-\x1f]/.test(part))) return;
  const file=parts.at(-1)!, parent=parts.at(-2);
  if (!/^[\p{L}\p{N}_][\p{L}\p{M}\p{N}_.-]{0,125}\.[ch]$/iu.test(file)) return;
  const module=parent && /^[\p{L}\p{N}_][\p{L}\p{M}\p{N}_.-]{0,63}$/u.test(parent) ? parent : undefined;
  return {file,module};
}

function validHint({name,kind,line}:{name:string;kind:string;line:number}) {
  return /^[A-Za-z_]\w{0,127}$/.test(name) && /^[a-z]\w{0,31}$/i.test(kind)
    && Number.isSafeInteger(line+1) && line>=0;
}

// Only this projection crosses the provider boundary. Keep keys, URI origins and
// symbol IDs local, and issue handles only after a row fits the prompt.
export function projectHints(context:InvestigationContext, scope:ProjectScope,
    allowed:(uri:string)=>boolean, alias:(id:string)=>string|undefined) {
  const prefixes=(scope.roots??[]).map(root=>root.replace(/\/?$/,'/')).sort((a,b)=>b.length-a.length);
  const selected=new Map<string,{file:ContextFile; hint:FileHint}>();
  const project={files:[] as FileHint[],limited:false};
  let remaining=8*1024-Buffer.byteLength(JSON.stringify(project));
  project.limited=context.limited;
  function fits(row:object,firstField?:string) {
    // Account for the comma or the first array's field name and delimiters.
    const size=Buffer.byteLength(JSON.stringify(row))+(firstField ? firstField.length+6 : 1);
    if (size>remaining) { project.limited=true; return false; }
    remaining-=size;
    return true;
  }
  // Keep the module sample visible even when earlier files have many symbols.
  for (const file of context.files) {
    const label=fileLabel(file.uri,prefixes);
    if (!label || !allowed(file.uri) || selected.has(file.key)) continue;
    const hint:FileHint={id:'F'+(selected.size+1),...label};
    if (file.build===true || scope.included?.(file.uri)===true) hint.build=true;
    if (scope.linked?.(file.uri)===true) hint.linked=true;
    if (!fits(hint)) break;
    selected.set(file.key,{file,hint});
    project.files.push(hint);
  }
  for (const {file,hint} of selected.values()) {
    for (const edge of file.includes) {
      const target=selected.get(edge.key);
      if (!target) continue;
      const item={file:target.hint.id,uncertain:edge.uncertain!==false};
      if (!fits(item,hint.includes?undefined:'includes')) break;
      (hint.includes??=[]).push(item);
    }
    const owners=new Map<string,string>();
    for (const {id,name,kind,line} of file.symbols) {
      if (!validHint({name,kind,line})) continue;
      const item={name,kind,line:line+1,symbol:id?'S999':undefined};
      if (!fits(item,hint.symbols?undefined:'symbols')) break;
      if (id) {
        item.symbol=alias(id);
        if (item.symbol) owners.set(id,item.symbol);
      }
      (hint.symbols??=[]).push(item);
    }
    for (const {owner,name,kind,line} of file.operations) {
      const symbol=owners.get(owner);
      if (!symbol || !validHint({name,kind,line})) continue;
      const item={owner:symbol,name,kind,line:line+1};
      if (!fits(item,hint.operations?undefined:'operations')) break;
      (hint.operations??=[]).push(item);
    }
  }
  function current() {
    // A MAP change need not replace the source index. Revalidate only the
    // positive claims which depended on live build or link membership.
    for (const {file,hint} of selected.values()) {
      if (!allowed(file.uri) || (hint.linked && !scope.linked?.(file.uri)) ||
          (hint.build && !file.build && !scope.included?.(file.uri))) return false;
    }
    return true;
  }
  return {project:project.files.length?project:undefined,current};
}
