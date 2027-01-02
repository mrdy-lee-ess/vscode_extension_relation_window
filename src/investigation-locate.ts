import { cIdentifierNames } from './c-tokens';
import type { EvidenceItem } from './evidence-search';
import { inQuestionFolder, questionScope } from './question-scope';
import { locationKey } from './model';
import type { NavigationQuery, NavigationResult } from './navigation-query';

const maxItems=8;

interface LocateOptions {
  folder?: string;
  roots?: string[];
  allowed(uri:string): boolean;
  current(): boolean;
  navigate<Q extends NavigationQuery>(query:Q): Promise<{value:NavigationResult<Q>} | undefined>;
}

export async function locateEvidence(words:string[], options:LocateOptions):
    Promise<{items:EvidenceItem[];limited:boolean} | undefined> {
  const {folder,roots,navigate,current}=options;
  if (!current() || !Array.isArray(words) || words.length<1 || words.length>5) return;
  for (const word of words) if (typeof word!=='string' || !/^[A-Za-z_]\w{0,63}$/.test(word)) return;
  const text=words.join(' ');
  const question=folder ? '.'+folder+' 에서 '+text : text;
  if (question.length>512) return;
  const scope=questionScope(question);
  if (scope.invalid || scope.folder!==folder || scope.text!==text) return;
  const matches=inQuestionFolder(folder,roots);
  const allowed=(uri:string)=>/\.[ch]$/i.test(uri) && matches(uri) &&
    (!roots || roots.some(root=>uri.startsWith(root.replace(/\/?$/,'/')))) && options.allowed(uri);

  const result=await navigate({kind:'question',question,roots});
  if (!result || !current()) return;
  const hits=result.value.hits.filter(hit=>allowed(hit.location.uri));
  const candidateUris=[...new Set(hits.map(hit=>locationKey(hit.location)))];
  const evidence=await navigate({kind:'evidence',question,roots,candidateUris});
  if (!evidence || !current()) return;

  // Small projects rank lines across all files, even when the symbol search found no candidates.
  const rows=evidence.value?.items ?? [];
  const items=rows.filter(row=>allowed(row.location.uri)).slice(0,maxItems);
  let limited=result.value.truncated || evidence.value?.status!=='local' ||
    hits.length!==result.value.hits.length || items.length!==rows.length;

  // Give a sparse preview a few distinct handles for body or operation probes.
  // Macro signatures may have generated names from an excluded header.
  const owners=new Set(items.map(item=>item.relationId).filter(Boolean));
  for (const {kind,definition,id,name,location,source} of hits) {
    if (kind!=='function' || !definition || owners.has(id)) continue;
    if (owners.size>=3 || items.length>=maxItems) { limited=true; break; }
    if (!allowed(location.uri) || location.end-location.start!==name.length || !cIdentifierNames(source).has(name)) {
      limited=true;
      continue;
    }
    owners.add(id);
    items.push({relationId:id,location,source,code:source,scope:name,role:'lead',conditions:[],local:true});
  }
  return {items,limited};
}
