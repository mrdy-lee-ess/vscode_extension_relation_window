import { CallbackFallback, FileAnalysis, orderedCallbackLimit, omittedCallbackLocations, omittedCallbackSamples, omittedProjectCallbackSample } from './model';

// Bound the work and IPC payload here, before converting paths for the panel.
// Keep the full source issues for reports and keep counting after the page fills.
const pageSize = 100;
export interface NoticeCounts {
  failed: number; build: number; syntax: number; macro: number; callback: number; other: number;
}
export interface NoticeLimit { cause: string; files: number; example?: string; omitted?: boolean; samplesOmitted?: boolean }

export function limitFileCount(files: number, omitted = false) {
  return `${omitted ? 'at least ' : ''}${files} file${files === 1 ? '' : 's'}`;
}
export function describeLimit({ cause, files, omitted, example, samplesOmitted }: NoticeLimit) {
  return [cause, files ? limitFileCount(files, omitted) : omitted ? 'Locations omitted' : 'Project-wide',
    example, samplesOmitted && 'Additional examples omitted'].filter(Boolean).join(' · ');
}

export const limitCauses = ['Memory budget', 'Interrupted analysis', 'Macro includes', 'Macro expansion',
  'Caller contexts', 'Pointer aliases', 'Loop propagation', 'Function work', 'Queue tracing', 'Callback propagation'] as const;
function limitCause(message: string): typeof limitCauses[number] | undefined {
  if (!/^(?:Callback|Macro) .*(limit|budget|cancelled)/i.test(message)) return;
  if (/memory budget/i.test(message)) return 'Memory budget';
  if (/cancelled/i.test(message)) return 'Interrupted analysis';
  if (message.startsWith('Macro ')) return /include\/event/.test(message) ? 'Macro includes' : 'Macro expansion';
  if (message.startsWith('Callback queue work limit')) return 'Queue tracing';
  if (/caller-context/.test(message)) return 'Caller contexts';
  if (/alias/.test(message)) return 'Pointer aliases';
  if (/loop/.test(message)) return 'Loop propagation';
  if (/function work/.test(message)) return 'Function work';
  return 'Callback propagation';
}
// The panel and the workspace use the same URI sets. Several build contexts
// may report the same header, and project-only warnings have no source URI.
export class AnalysisLimits {
  private groups = new Map<string, { files: Set<string>; example?: string; omitted?: boolean; samplesOmitted?: boolean }>();
  private located = new Set<string>();
  private macros = new Set<string>();
  private callbacks = new Set<string>();
  private limited = false;
  private interrupted = false;
  private locationsOmitted = false;
  private samplesOmitted = false;
  private fallback?: CallbackFallback;
  recordFile(file: Pick<FileAnalysis, 'uri' | 'issues' | 'callbackDiagnostics' | 'callbackFallback'>) {
    const {callbackFallback: pass, callbackDiagnostics: details} = file;
    if (pass) {
      const total = this.fallback ??= {sites:0, withTargets:0, added:0};
      total.sites += pass.sites;
      total.withTargets += pass.withTargets;
      total.added += pass.added;
      if (pass.unmatched) {
        total.unmatched = (total.unmatched ?? 0) + pass.unmatched;
        this.limited = true;
      }
    }
    for (const detail of details ?? []) this.record(detail.message, detail.location?.uri, detail.location?.line, detail.symbol, pass);
    for (const message of file.issues) {
      if (!details?.some(detail => detail.message === message)) this.record(message, file.uri, undefined, undefined, pass);
    }
  }
  record(message: string, uri?: string, line?: number, symbol?: string, pass?: CallbackFallback) {
    const cause = limitCause(message);
    if (!cause) return false;
    let group = this.groups.get(cause);
    if (!group) this.groups.set(cause, group = { files: new Set() });
    if (cause === 'Interrupted analysis') this.interrupted = true;
    else if (!pass || !orderedCallbackLimit(message)) this.limited = true;
    if (message.endsWith(omittedCallbackLocations)) {
      this.locationsOmitted = group.omitted = true;
      return true;
    }
    const project = message.endsWith(omittedProjectCallbackSample);
    if (project || message.endsWith(omittedCallbackSamples)) this.samplesOmitted = group.samplesOmitted = true;
    if (!uri || project) return true;
    group.files.add(uri);
    if (cause !== 'Interrupted analysis') (message.startsWith('Macro ') ? this.macros : this.callbacks).add(uri);
    if (!group.example || (line !== undefined && !this.located.has(cause))) {
      if (line !== undefined) this.located.add(cause);
      const name = uri.slice(uri.lastIndexOf('/') + 1);
      group.example = name + (line === undefined ? '' : ' L' + (line + 1)) + (symbol ? ' · ' + symbol : '');
    }
    return true;
  }
  limits(): NoticeLimit[] {
    return Array.from(this.groups, ([cause, { files, ...detail }]) => ({ cause, files: files.size, ...detail }));
  }
  summary() {
    return { ...(this.fallback && { fallback: this.fallback }), macroFiles: this.macros.size, callbackFiles: this.callbacks.size, interrupted: this.interrupted, limited: this.limited || this.fallback?.sites === 0,
      locationsOmitted: this.locationsOmitted, samplesOmitted: this.samplesOmitted,
      filesByCause: Object.fromEntries(Array.from(this.groups, ([cause, group]) => [cause, group.files.size])) };
  }
}

export function analysisNotices(files: FileAnalysis[], relative: (uri: string) => string,
  emptyBuild?: string, failures?: ReadonlyMap<string, string>, isInput?: (uri: string) => boolean) {
  const issues: string[] = [], ordinary: {uri: string; message: string}[] = [];
  const verified: typeof ordinary = [], extra: typeof ordinary = [], verifiedExtra: typeof ordinary = [];
  const noticeCounts: NoticeCounts = { failed: failures?.size ?? 0, build: Number(!!emptyBuild), syntax: 0, macro: 0, callback: 0, other: 0 };
  const summary = new AnalysisLimits();
  let inputNotices = 0;
  for (const [uri, error] of failures ?? []) {
    if (issues.length >= pageSize) break;
    issues.push(`${relative(uri)}: ${error}`);
  }
  if (emptyBuild) {
    if (issues.length < pageSize)
      issues.push(`${emptyBuild}. Showing source relationships. Use Select Build Configuration to choose a matching build.`);
  }
  const format = (uri: string, message: string) => message.startsWith('Callback ') && !message.endsWith(omittedCallbackSamples)
    ? `Project callback analysis: ${message}` : `${relative(uri)}: ${message}`;
  const budgetAt = (where: string) => `Project budget observed at ${where}`;
  for (const file of files) {
    const details = file.callbackDiagnostics ?? [];
    noticeCounts.callback += details.length;
    for (const detail of details) {
      summary.record(detail.message, detail.location?.uri, detail.location?.line, detail.symbol);
      const projectBudget = detail.kind === 'time' || detail.kind === 'memory';
      if (detail.location && !projectBudget && isInput?.(detail.location.uri)) inputNotices++;
      if (issues.length >= pageSize) continue;
      const where = detail.location ? `${relative(detail.location.uri)}:${detail.location.line + 1}${detail.symbol ? ` · ${detail.symbol}` : ''}` : 'Project callback analysis';
      const cost = `stage=${detail.stage} · project=${detail.elapsedMs}ms · scope=${detail.scopeElapsedMs}ms · evaluations=${detail.scopeEvaluations}/${detail.evaluations}`;
      const work = detail.work ? `\n  work: macro=${detail.work.scope.macros}/${detail.work.project.macros} · propagation=${detail.work.scope.callbacks}/${detail.work.project.callbacks} · total=${detail.work.scope.total}/${detail.work.project.total} (scope/project) · callback function limit=${detail.work.limits.functionWork} · ${detail.work.batches ? `batches=${detail.work.batches} · batch size` : 'project limit'}=${detail.work.limits.projectWork}` : '';
      const action = file.callbackFallback && orderedCallbackLimit(detail.message)
        ? '\n  Candidate analysis followed the ordered pass. Check Diagnostics for coverage. Inferred targets remain unverified.'
        : detail.kind === 'work' ? '\n  Check the active build and its compile_commands.json. Re-running unchanged inputs uses the same work limits.' : '';
      const prefix = detail.location && projectBudget ? budgetAt(where) : where;
      const storage = detail.storage ? `\n  ${detail.storage.operation} · retained=${detail.storage.retained} · first omitted=${detail.storage.omitted}\n  retained sample (up to 8): ${detail.storage.sample.join(', ')}` : '';
      const costs = detail.costs?.length ? '\n  Highest propagation evaluation counts (cumulative):' + detail.costs.map(item =>
        `\n    ${item.location ? `${relative(item.location.uri)}:${item.location.line + 1} · ` : ''}${item.symbol} · runs=${item.runs} · cache hits=${item.cacheHits} · evaluations=${item.evaluations} · total=${item.elapsedMs}ms${item.invalidations ? ' · cache misses: ' + Object.entries(item.invalidations).map(([reason, count]) => `${reason}=${count}`).join(', ') : ''}`).join('') : '';
      issues.push(`${prefix}: ${detail.message}\n  ${cost}${detail.slots === undefined ? '' : ` · slots=${detail.slots}`}${work}${storage}${costs}${action}`);
    }
    // Delay ordinary path formatting until all higher-priority notices are known.
    const input = file.issues.length && isInput?.(file.uri);
    const queue = input ? verified : ordinary;
    const explained = details.length ? new Set(details.map(detail => detail.message)) : undefined;
    for (const message of file.issues) {
      if (explained?.has(message)) continue;
      if (message.startsWith('Macro ')) noticeCounts.macro++;
      else if (message.startsWith('Callback ')) noticeCounts.callback++;
      else if (/syntax|^Line \d+: (?:missing |unsupported function signature)/i.test(message)) noticeCounts.syntax++;
      else noticeCounts.other++;
      const sampled = message.endsWith(omittedCallbackSamples);
      // A project budget names the observation site even when the original
      // diagnostic kind was dropped with the detail.
      const projectBudget = sampled && /^Callback analysis (?:memory |time )?budget\b/i.test(message);
      if (input && (!message.startsWith('Callback ') || sampled && !projectBudget)) inputNotices++;
      const limit = summary.record(message, file.uri);
      if (issues.length >= pageSize) continue;
      if (projectBudget) issues.push(`${budgetAt(relative(file.uri))}: ${message}`);
      else if (sampled) {
        const pending = input ? verifiedExtra : extra;
        if (pending.length + issues.length < pageSize) pending.push({ uri: file.uri, message });
      } else if (limit) issues.push(format(file.uri, message));
      else if (queue.length + issues.length < pageSize) queue.push({ uri: file.uri, message });
    }
  }
  for (const {uri, message} of [...verifiedExtra, ...extra, ...verified, ...ordinary]) {
    if (issues.length === pageSize) break;
    issues.push(format(uri, message));
  }
  const issueCount = Object.values(noticeCounts).reduce((sum, count) => sum + count, 0);
  return { issues, issueCount, noticeCounts, limits: summary.limits(), inputNotices:isInput ? inputNotices : undefined };
}
