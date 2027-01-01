import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { splitBuildWords } from './build-context';
import { compilerLine } from './observed-compiler';

// Restrict argument lookup to compiler children of this build's shell.
// Other terminals and non-compiler arguments are not part of the sample.
export function compilerProcesses(parent:number,list:string) {
  const parents=new Map<number,number>(), gcc:number[]=[];
  for (const line of list.split('\n')) {
    const m=/^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    if (!m) continue;
    parents.set(+m[1],+m[2]);
    if (/(?:^|\/)(?:[\w.+-]+-)?gcc$/.test(m[3])) gcc.push(+m[1]);
  }
  return gcc.filter(pid=>{
    for(let n=0;n<32;n++){
      pid=parents.get(pid)??0;
      if (pid===parent) return true;
      if (!pid) break;
    }
    return false;
  });
}

export function sampledCommand(text:string) {
  const args=text.trim().split(/\s+/);
  // ps flattens argv. Reject ambiguous quoting and shell syntax instead of
  // mistaking a partial definition for the original compiler argument.
  if (args.some(s=>/['`$;|&<>\\]/.test(s) || (s.includes('"')&&!/^-D\w+="[^"]*"$/.test(s)))) return;
  const line=args.map(s=>s.includes('"')?"'"+s+"'":s).join(' ');
  return compilerLine(line);
}

// Printed compiler invocations have priority over flattened process arguments.
export function mergeBuildCommands(printed:string[],sampled:string[]) {
  if (!printed.length) return sampled;
  if (!sampled.length) return printed;
  const output=(line:string)=>{
    const args=splitBuildWords(line,'posix',true);
    const at=args?.indexOf('-o')??-1;
    return at>0 ? args?.[at+1] : undefined;
  };
  const present=new Set(printed.map(output));
  return [...printed,...sampled.filter(line=>!present.has(output(line)))];
}

const execute=promisify(execFile);
// A cold interpreter can outlive the first parallel compile. The optional
// helper waits for one PID on stdin and exits after 15s without a request.
export function prepareObserver(extension:string) {
  const python=['/Library/Developer/CommandLineTools/usr/bin/python3',
    '/Applications/Xcode.app/Contents/Developer/usr/bin/python3'].find(existsSync);
  if (!python) return;
  const child=spawn(python,['-ISBu',path.join(extension,'scripts','observe-gcc-darwin.py')],
    {cwd:extension,env:{PATH:'/usr/bin:/bin',LC_ALL:'C'},stdio:['pipe','pipe','ignore']});
  child.on('error',()=>{});
  child.stdin.on('error',()=>{});
  return child;
}

export function watchBuildProcesses(extension:string,processId:PromiseLike<number|undefined>,waiting?:ReturnType<typeof prepareObserver>) {
  const commands=new Map<number,string>();
  let stopped=false,ready=false;
  let fallback:Promise<void>|undefined, drained:Promise<void>|undefined;
  const child=waiting?.exitCode===null && waiting.stdin.writable ? waiting : prepareObserver(extension);
  let bytes=0;
  const add=(pid:number,line:string)=>{
    if (!commands.has(pid) && commands.size<10000 && (bytes+=line.length)<=16*1024*1024) commands.set(pid,line);
  };
  void Promise.resolve(processId).then(parent=>{
    if (stopped || !parent) return;
    // Cover cold starts and systems without Apple developer tools.
    child?.stdin.write(String(parent)+'\n');
    fallback=sampleCompilers(parent,add,()=>stopped || ready).catch(()=>{});
    if (!child) return;
    const rows=createInterface({input:child.stdout});
    drained=new Promise(resolve=>rows.once('close',resolve));
    rows.on('line',row=>{
      if (row==='ready') { ready=true; return; }
      const m=/^\s*(\d+)\s+(.+)$/.exec(row);
      if (!m) return;
      const command=sampledCommand(m[2]);
      if (command) add(+m[1],command);
    });
  }).catch(()=>{});
  return async ()=>{
    stopped=true;
    child?.stdin.end();
    // The VS Code exit event can overtake both stdout and an in-flight ps.
    // Never start a new scan here, or wait indefinitely for a stalled helper.
    let timer:ReturnType<typeof setTimeout>|undefined;
    await Promise.race([Promise.all([drained,fallback]),new Promise<void>(done=>{timer=setTimeout(done,80);})]);
    clearTimeout(timer);
    return [...commands.values()];
  };
}

async function sampleCompilers(parent:number,add:(pid:number,line:string)=>void,done=()=>false) {
  const ps=async(...args:string[])=>(await execute('/bin/ps',args,{timeout:500,maxBuffer:1024*1024})).stdout;
  const tty=(await ps('-p',String(parent),'-o','tty=')).trim();
  if (done() || !/^ttys[\da-f]+$/i.test(tty)) return;
  const seen=new Set<number>(), end=Date.now()+20000;
  let bytes=0,idle=0;
  let scan=ps('-ww','-t',tty,'-o','pid=,ppid=,comm=').catch(()=>'');
  while(!done() && Date.now()<end && seen.size<10000 && bytes<16*1024*1024) {
    const snapshot=await scan;
    if (!snapshot || done()) break;
    const candidates=compilerProcesses(parent,snapshot).filter(id=>!seen.has(id));
    const args=candidates.length ? ps('-ww','-p',candidates.join(','),'-o','pid=,command=').catch(()=>'') : undefined;
    idle=candidates.length ? 0 : idle+1;
    if (idle>16) {
      await new Promise(resolve=>setTimeout(resolve,16));
      if (done()) break;
    }
    // The next short-lived compiler can start before ps returns the
    // preceding arguments. Keep at most one scan and one lookup in flight.
    scan=ps('-ww','-t',tty,'-o','pid=,ppid=,comm=').catch(()=>'');
    if (args) {
      const rows=await args;
      for(const row of rows.split('\n')){
        const m=/^\s*(\d+)\s+(.+)$/.exec(row);
        if (!m || !candidates.includes(+m[1])) continue;
        seen.add(+m[1]);
        const command=sampledCommand(m[2]);
        if (command) {bytes+=command.length;add(+m[1],command);}
      }
    }
  }
}
