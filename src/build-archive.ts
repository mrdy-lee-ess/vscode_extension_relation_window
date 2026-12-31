import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';

// Read local GNU ar members only. Ignore thin archives, malformed tables and unverified siblings.
function members(data:Buffer, wanted:Set<string>) {
  const result=new Map<string,Buffer>();
  if (data.toString('ascii',0,8)!=='!<arch>\n') return result;
  let names='';
  for(let offset=8;offset+60<=data.length;) {
    if (data.toString('ascii',offset+58,offset+60)!=='`\n') break;
    const size=Number(data.toString('ascii',offset+48,offset+58).trim());
    const start=offset+60,end=start+size;
    if(!Number.isSafeInteger(size)||size<0||end>data.length) break;
    const id=data.toString('ascii',offset,offset+16).trim();
    if (id==='//') names=data.toString('latin1',start,end);
    else {
      const name=/^\/\d+$/.test(id) ? names.slice(Number(id.slice(1)),Number(id.slice(1))+256).split('/\n',1)[0] : id.replace(/\/$/,'');
      if(wanted.has(name)) result.set(name,data.subarray(start,end));
    }
    offset=end+(size%2);
  }
  return result;
}

export function linkedObjects(map:string, cwd:string, artifacts:Map<string,number>) {
  const requested=new Map<string,Set<string>>(), result=new Set<string>();
  for (const [,input,name] of map.matchAll(/^(.+?\.a)\(([^()/\\]+\.(?:o|obj))\)\s*$/gm)) {
    const archive=path.resolve(cwd,input.trim());
    if (!artifacts.has(archive)) continue;
    if (!requested.has(archive)) requested.set(archive,new Set());
    requested.get(archive)!.add(name);
  }
  if(!requested.size) return result;
  const objects=new Map<string,string[]>();
  for(const f of artifacts.keys()) if (/\.(?:o|obj)$/.test(f)) {
    const name=path.basename(f);
    if (!objects.has(name)) objects.set(name,[]);
    objects.get(name)!.push(f);
  }
  let budget=64*1024*1024;
  for(const [archive,names] of requested) {
    if((budget-=statSync(archive).size)<0) break;
    for(const [name,data] of members(readFileSync(archive),names)) {
      const candidates=objects.get(name) ?? [];
      if(candidates.length>16 || (budget-=candidates.length*data.length)<0) continue;
      const matches=candidates.filter(f=>statSync(f).size===data.length && readFileSync(f).equals(data));
      if(matches.length===1) result.add(matches[0]);
    }
  }
  return result;
}
