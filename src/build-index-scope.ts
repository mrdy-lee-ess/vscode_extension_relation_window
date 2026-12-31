import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import { builtInExcludes } from './analysis-policy';

export interface IndexChoice { workspace?:boolean; accept?:string; additions?:string[] }
type Observation = { files:readonly string[]; libraryFiles?:readonly string[]; target?:string; basis?:string; decision:string; unresolved:number; blocked:number };
const restricted = new Set(builtInExcludes.map(pattern => pattern.split('/')[1]));
function safeName(name:string) {
  return !/[\\:\0]/.test(name) && name.split('/').every(part =>
    !!part && part !== '.' && part !== '..' && !restricted.has(part.toLowerCase()));
}
export function chooseInputs(record:Observation|undefined, choice:IndexChoice) {
  if (choice.workspace || !record?.target || record.blocked || record.unresolved ||
      !['captured','reused','restored'].includes(record.decision)) return;
  if (record.basis !== 'map' && record.basis !== 'link' && !(record.basis === 'inferred' && choice.accept === record.target)) return;
  const files=[...record.files,...record.libraryFiles ?? []];
  if (record.files.length && files.every(f => safeName(f) && /\.[ch]$/i.test(f))) return files;
}

// Walk each component of a saved literal selection. Never follow a symlink supplied by a project.
export async function expandAdditions(root:string, selected:string[], allow:(name:string)=>boolean) {
  const files = new Set<string>(), seen = new Set<string>();
  async function visit(name:string) {
    if (seen.has(name) || !safeName(name)) return;
    seen.add(name);
    const file = path.join(root,name);
    const stat = await lstat(file).catch(() => undefined);
    if (stat?.isDirectory()) {
      for (const child of await readdir(file).catch(() => [])) await visit(name+'/'+child);
    } else if (stat?.isFile() && /\.[ch]$/i.test(name) && allow(name)) files.add(name);
  }
  for (const name of selected) {
    if (!safeName(name)) continue;
    const pieces=name.split('/');
    let directory=root;
    for (const part of pieces.slice(0,-1)) {
      directory=path.join(directory,part);
      if (!(await lstat(directory).catch(()=>undefined))?.isDirectory()) { directory=''; break; }
    }
    if (directory) await visit(name);
  }
  return [...files].sort();
}
