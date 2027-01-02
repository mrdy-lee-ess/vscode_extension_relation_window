import { CallbackDiagnostic, CallbackFallback, FileAnalysis, ReferenceRecord, omittedCallbackSamples, omittedProjectCallbackSample } from './model';
import { reviseAnalysis } from './worker-references';

export const callbackSampleLimit = 64;

// A cancellation or a merged result can displace samples which already have
// ordinary issue strings. Keep their source attribution after dropping details.
export function trimCallbackDiagnostics(file: FileAnalysis, remaining: number): FileAnalysis {
  const details = file.callbackDiagnostics;
  if (!details || details.length <= remaining) return file;
  const displaced = new Set<string>(), summaries = new Set<string>();
  for (let n = remaining; n < details.length; n++) {
    const { message, location } = details[n];
    displaced.add(message);
    summaries.add(message + (location ? omittedCallbackSamples : omittedProjectCallbackSample));
  }
  const issues = file.issues.filter(issue => !displaced.has(issue) && !summaries.has(issue));
  issues.push(...summaries);
  return reviseAnalysis(file, { issues, callbackDiagnostics: details.slice(0, remaining) });
}

export function appendCallbackDiagnostic(files: FileAnalysis[], target: FileAnalysis, detail: CallbackDiagnostic) {
  let remaining = callbackSampleLimit - 1;
  return files.map(original => {
    const file = trimCallbackDiagnostics(original, remaining);
    const diagnostics = file.callbackDiagnostics ?? [];
    remaining -= diagnostics.length;
    return original === target ? reviseAnalysis(file, {
      issues:[...file.issues, detail.message], callbackDiagnostics:[...diagnostics, detail]
    }) : file;
  });
}

// Macro expansion can keep a spelling reference beside a replacement
// program. Count that source call once. Values are never copied between
// variants, even if their expressions and source ranges match.
export function callbackSite(ref: ReferenceRecord, expression: string) {
  return JSON.stringify([ref.functionId, ref.location.start, ref.location.end, expression.replace(/\s+/g,'')]);
}
export class CallbackCoverage {
  private sites = new Set<string>();
  private withTargets = new Set<string>();
  private added = new Set<string>();
  private ordered = new Set<string>();
  private variants = new Set<string>();
  private missing = new Set<string>();
  record(ref: ReferenceRecord, expression: string, affected: boolean, existing: ReadonlyMap<string, unknown>,
    candidates?: ReadonlyMap<string, unknown>) {
    const variant = ref.flowKey?.includes(':variant:');
    const key = callbackSite(ref, expression);
    if (variant && candidates) this.variants.add(key);
    for (const id of existing.keys()) this.ordered.add(key + ':' + id);
    if (!affected) return;
    if (!candidates) {
      this.missing.add(variant ? ref.flowKey! : key);
      return;
    }
    this.sites.add(key);
    if (existing.size || candidates.size) this.withTargets.add(key);
    if (!existing.size) for (const id of candidates.keys()) this.added.add(key + ':' + id);
  }
  summary(hasLimits: boolean): CallbackFallback | undefined {
    for (const key of this.variants) this.missing.delete(key);
    if (!hasLimits && !this.sites.size && !this.missing.size) return;
    for (const key of this.ordered) this.added.delete(key);
    return {sites:this.sites.size, withTargets:this.withTargets.size, added:this.added.size,
      ...(this.missing.size && {unmatched:this.missing.size})};
  }
}
