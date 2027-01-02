import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { promisify } from 'node:util';
import { canonical, headerInputDigest, localPreprocessor, preprocessingArgs, verifiedLines } from './automatic-preprocessing';
import { readHeaderUnit, type HeaderIndexRef } from './build-input-history';
import type { createAnalyzer } from './analyzer';
import { AnalysisWorkBudget } from './analysis-budget';
import type { CompileUnitContext } from './build-context';
import { objectHeaderEvents, recordedConditions, type MacroSink, type MacroStream } from './object-conditions';
import { locationIn, tokenizeC } from './c-tokens';
import { bindMacroReferences } from './project-analysis';
import { preparePreprocessorContext } from './preprocessor-context';

type HeaderFacts = { read:MacroStream; emitted?:number[] };

// CPP runs on the original translation unit. Keep only this occurrence,
// including macro changes before entry and inside nested includes.
export function headerFromCpp(output:string,cwd:string,header:string): HeaderFacts|undefined {
  const events:Parameters<MacroSink>[]=[], emitted:number[]=[];
  let at=false,seen=false,done=false,line=0,include=0;
  const rows=output.split('\n');
  for(let i=0;i<rows.length;i++) {
    const row=rows[i];
    const mark=/^# (\d+) "([^"\\]+)"(.*)$/.exec(row);
    if(mark) {
      const lineBefore=line; line=Number(mark[1]);
      const target=canonical(path.resolve(cwd,mark[2]))===header;
      if(target && / 1\b/.test(mark[3])) {
        if(seen) {
          // GCC can emit an empty enter/return pair for a guarded cycle.
          // A second body has no unique context and must not be merged.
          if(/^# \d+ "[^"]+" 2\b/.test(rows[i+1]??''))continue;
          return;
        }
        seen=true;
      } else if(at && !target) {
        if(/ 2\b/.test(mark[3]))done=true;
        else include=lineBefore;
      }
      at=target;
      continue;
    }
    if(!done) {
      const definition=/^#(define|undef)\s+(.+)$/.exec(row);
      if(definition)events.push([!seen?0:at?line:include,definition[2],definition[1]==='undef']);
      if(at && row.trim() && !row.startsWith('#'))emitted.push(line,line);
    }
    line++;
  }
  if(seen && done)return {read:apply=>events.forEach(e=>apply(...e)),emitted};
}

// Record an answer only for directives reached in this visit. An outer
// guard, for example, can skip the entire body on a later inclusion.
function visitsOf(text:string) {
  const tokens=tokenizeC(text,locationIn(text,''),'only');
  const controls=tokens.flatMap((token,i)=>{
    const kind=tokens[i+1]?.text;
    return token.text==='#' && (!i || tokens[i-1].location.line!==token.location.line) &&
      /^(?:if|elif|else|endif)/.test(kind) ? [{line:token.location.line+1,kind}] : [];
  });
  const answers=new Map<number,boolean|undefined>();
  function add(values:[number,boolean][]) {
    const result=new Map(values), parents:boolean[]=[];
    let active=true;
    for(const {line,kind} of controls) {
      if(kind==='endif') {active=parents.pop()??false;continue;}
      const reached=kind.startsWith('if')?active:parents.at(-1) && !active;
      if(kind.startsWith('if'))parents.push(active);
      if(!reached)continue;
      if(kind==='else') {active=true;continue;}
      const value=result.get(line);
      answers.set(line,answers.has(line) && answers.get(line)!==value ? undefined:value);
      active=value!==false;
    }
  }
  return {answers,add};
}

export async function prepareActiveHeader(unit:CompileUnitContext,uri:string,text:string,facts:HeaderFacts) {
  const inherited=new Map<string,string>(), definitions=new Set<number>();
  const visits=visitsOf(text);
  let count=0;
  const conditions=recordedConditions(text,(apply,enter,leave)=>facts.read((line,definition,undef)=>{
    if(line && !undef)definitions.add(line);
    if(!line && !count) {
      const name=/^\w+/.exec(definition)?.[0];
      if(name) {
        if(undef)inherited.delete(name);
        else inherited.set(name,definition);
      }
    }
    apply(line,definition,undef);
  },()=>{count++;enter();},leave),visits.add);
  if(!conditions)return;
  if(count>1)inherited.clear();
  const actions:CompileUnitContext['macroActions']=[];
  const names=new Set(text.match(/[A-Za-z_]\w*/g));
  for(const [name,definition] of inherited) {
    if(!names.has(name))continue;
    const parts=/^(\w+(?:\([^)]*\))?)\s*(.*)$/.exec(definition);
    if(parts)actions.push({kind:'define',name:parts[1],replacement:parts[2]});
  }
  if(count===1) {
    for(const [line,value] of visits.answers)if(value!==undefined)conditions.push([line,value]);
  }
  const context=await preparePreprocessorContext({...unit,sourceUri:uri,forcedInputs:[],macroActions:actions},
    {readText:async()=>undefined,list:async()=>[]},text,{
      workBudget:new AnalysisWorkBudget(),eligibleHeader:()=>false,
      macroConditions:conditions,emitted:facts.emitted,headerDefinitions:definitions,
      headerBranches:count>1?visits.answers:undefined
    });
  const prepared=context.occurrences.at(-1);
  if(prepared)return {...prepared,visits:count||1};
}

export type HeaderRequest = {
  type:'active-header'; headers:HeaderIndexRef; root:string; source:string; object:string; header:string; uri:string;
  unit:CompileUnitContext; digest:string;
};

export async function analyzeHeader(request:HeaderRequest,parser:Awaited<ReturnType<typeof createAnalyzer>>) {
  const {root,source,object,header,uri,unit,headers,digest}=request;
  const current=()=>readHeaderUnit(root,headers,source,object,header);
  const input=current(), row=input?.row;
  if(!input || !row?.argv || row.cwd===undefined || JSON.stringify(row.argv)!==JSON.stringify(unit.argv))return;
  const cwd=path.resolve(root,row.cwd), file=path.join(root,header);
  if(statSync(file).size>2*1024*1024)return;
  const text=readFileSync(file,'utf8').replace(/^\uFEFF/,'');
  if(createHash('sha256').update(text).digest('hex')!==digest)return;
  let facts:HeaderFacts|undefined;
  if(row.macroConditions) {
    const data=readFileSync(path.join(root,object));
    facts={read:objectHeaderEvents(data,source,path.relative(cwd,file))};
  } else if(row.lineOrigin==='local' || row.headerInputDigest) {
    const cpp=localPreprocessor(root,row.argv[0],process.env.PATH??'');
    const src=row.argv.find(a=>a.endsWith('.c') && canonical(path.resolve(cwd,a))===path.join(root,source));
    const args=src && preprocessingArgs(row.argv,src);
    if(!cpp || !args || !src)return;
    const {stdout}=await promisify(execFile)(cpp,['-dD',...args],{
      cwd,env:{PATH:path.dirname(cpp),LC_ALL:'C'},timeout:2000,maxBuffer:8*1024*1024
    });
    const inputs=[source,...input.headers];
    const verified=row.headerInputDigest ? headerInputDigest(root,cwd,inputs,stdout)===row.headerInputDigest :
      verifiedLines(root,cwd,src,inputs,stdout);
    if(!verified || current()?.row.stamp!==row.stamp)return;
    facts=headerFromCpp(stdout,cwd,file);
  }
  if(!facts)return;
  const prepared=await prepareActiveHeader(unit,uri,text,facts);
  if(!prepared)return;
  const parsed=parser.analyze(uri,text,true,undefined,{
    profileId:unit.profileId,unitId:unit.id,key:prepared.key,configurationFingerprint:unit.fingerprint,prepared,headerVisits:prepared.visits
  });
  // Keep one-off macro bindings out of the project-wide binding cache.
  return bindMacroReferences([parsed],parser.analyze.bind(parser))[0];
}
