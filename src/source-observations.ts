import { Language, Parser, type Node } from 'web-tree-sitter';
import { locationIn } from './c-tokens';
import { sourceLine, type Evidence, type Investigation } from './code-investigation';
import type { Location } from './model';
import type { RelationIndex } from './relations';

export async function observationParser(runtime:string,grammar:string) {
  await Parser.init({locateFile:()=>runtime});
  const parser=new Parser();
  parser.setLanguage(await Language.load(grammar));
  return parser;
}

interface Stop { source:string; location:Location }
interface Point extends Stop {
  kind:'write'|'branch'|'switch'|'callback'|'use';
  sites:Location[]; watches:string[]; condition?:string; after?:Stop;
  outcomes:(Stop & {label:string})[];
}
export interface Observations { points:Point[]; limited:boolean }

function expressions(node:Node) {
  const watches=new Set<string>();
  function visit(n:Node) {
    if (watches.size>=8 || n.type==='type_descriptor' || n.type==='sizeof_expression') return;
    if (n.type==='call_expression') {
      const args=n.childForFieldName('arguments');
      if (args) visit(args);
      return;
    }
    if (['field_expression','subscript_expression','identifier'].includes(n.type) &&
        n.text.length<=120 && /^[a-zA-Z_]\w*(?:(?:\.|->)\w+|\[(?:\w+)\])*$/.test(n.text) &&
        !/^(?:[A-Z_][A-Z_0-9]*|true|false)$/.test(n.text)) {
      watches.add(n.text);
      return;
    }
    for (const child of n.namedChildren) if (child) visit(child);
  }
  visit(node);
  return [...watches];
}
function first(n:Node|null):Node|null {
  if (!n) return null;
  if (n.type==='compound_statement' || n.type==='else_clause' || n.type==='case_statement') {
    const label=n.childForFieldName('value');
    return first(n.namedChildren.find(c=>c && c.type!=='comment' && c.id!==label?.id) ?? null);
  }
  return n;
}
const executable=new Set(['if_statement','switch_statement','expression_statement','return_statement']);
const simple=new Set(['parenthesized_expression','binary_expression','unary_expression','identifier','field_identifier',
  'field_expression','number_literal','subscript_expression','true','false','null']);
function simpleCondition(node:Node):boolean {
  return simple.has(node.type) && node.namedChildren.every(child=>child && simpleCondition(child));
}

// Syntax identifies candidate statements, not addresses. Read only the indexed
// snapshot. No evaluation of expressions and no interaction with a debug session.
export function observations(parser:Parser,index:RelationIndex,report:Investigation):Observations {
  const groups=new Map<string,Evidence[]>(), candidates=new Map<string,Point>();
  let bytes=0, limited=report.truncated;
  for (const row of report.items) {
    if (['definition','declaration','input','reference'].includes(row.kind)) continue;
    const key=row.location.context ?? row.location.uri;
    if (!groups.has(key)) groups.set(key,[]);
    groups.get(key)!.push(row);
  }
  for (const items of groups.values()) {
    const {uri,context}=items[0].location;
    const text=index.fileAt(uri,context)?.text ?? '';
    if (!text || text.length>1024*1024 || (bytes+=text.length)>3*1024*1024) { limited=true; continue; }
    const tree=parser.parse(text);
    if (!tree) { limited=true; continue; }
    const at=locationIn(text,uri);
    function stop(n:Node|null):Stop|undefined {
      if (!n || !executable.has(n.type) || n.isMissing || n.isError) return;
      if (text.slice(text.lastIndexOf('\n',n.startIndex-1)+1,n.startIndex).trim()) return;
      if (n.type==='expression_statement' || n.type==='return_statement') {
        if (n.hasError || !/^\s*(?:$|\/\/|\/\*|\})/.test(text.slice(n.endIndex).split('\n',1)[0])) return;
      }
      const location=at(n.startIndex,n.startIndex+1);
      location.context=context;
      return {location,source:sourceLine(text,n.startIndex)};
    }
    function inspect(n:Node, row:Evidence) {
      const point=stop(n);
      if (!point || n.type==='return_statement') return;
      const control=n.type==='if_statement' || n.type==='switch_statement';
      const kind=control?(n.type==='if_statement'?'branch':'switch'):
        row.kind==='write'||row.kind==='elementWrite'?'write':
        ['argument','registration','indirect'].includes(row.kind)?'callback':'use';
      const key=JSON.stringify([uri,context,point.location.line]);
      const prior=candidates.get(key);
      if (prior) {
        prior.sites.push(row.location);
        if (prior.kind==='use' && kind!=='use') prior.kind=kind;
        if (prior.kind!=='write' || !['write','elementWrite'].includes(row.kind)) return;
      }
      const test=control?n.childForFieldName('condition'):n;
      if (!test || test.hasError || test.endIndex-test.startIndex>4096) return;
      if (row.location.line===point.location.line) point.location=row.location;
      const data:Point={...point,kind,sites:prior?.sites ?? [row.location],watches:expressions(test),outcomes:[]};
      function outcome(label:string,body:Node|null) {
        const target=stop(first(body));
        if (target && target.location.line>point!.location.line) data.outcomes.push({...target,label});
      }
      if (kind==='branch') {
        if (test.text.length<=240 && simpleCondition(test))
          data.condition=test.text.slice(1,-1).trim().replace(/\s+/g,' ');
        outcome('true',n.childForFieldName('consequence'));
        outcome('false',n.childForFieldName('alternative'));
      } else if (kind==='switch') {
        for (const child of n.childForFieldName('body')?.namedChildren ?? []) {
          if (child?.type!=='case_statement') continue;
          if (data.outcomes.length>=8) { limited=true; break; }
          outcome(child.childForFieldName('value')?.text.slice(0,70) ?? 'default',child);
        }
      } else if (kind==='write' && n.parent?.type==='compound_statement') {
        let next=n.nextNamedSibling;
        while (next?.type==='comment') next=next.nextNamedSibling;
        if (next && next.startPosition.row>n.endPosition.row) data.after=stop(next);
      }
      candidates.set(key,data);
    }
    try {
      for (const row of items) {
        let n=tree.rootNode.descendantForIndex(row.location.start);
        while (n && n.type!=='function_definition') {
          if (executable.has(n.type)) inspect(n,row);
          n=n.parent;
        }
      }
    } finally { tree.delete(); }
  }
  const points=[...candidates.values()];
  const priority={branch:0,switch:0,write:1,callback:2,use:3};
  points.sort((a,b)=>priority[a.kind]-priority[b.kind]);
  return {points:points.slice(0,24),limited:limited||points.length>24};
}
