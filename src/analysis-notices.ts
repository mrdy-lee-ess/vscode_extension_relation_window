import { FileAnalysis } from './model';

// Bound the work and IPC payload here, before converting paths for the panel.
// Keep the full source issues for reports and keep counting after the page fills.
const pageSize = 100;
export function analysisNotices(files: FileAnalysis[], relative: (uri: string) => string,
  emptyBuild?: string, failures?: ReadonlyMap<string, string>, isInput?: (uri: string) => boolean) {
  const issues: string[] = [], ordinary: {uri: string; message: string}[] = [];
  const verified: typeof ordinary = [];
  let issueCount = failures?.size ?? 0, inputNotices = 0;
  for (const [uri, error] of failures ?? []) {
    if (issues.length >= pageSize) break;
    issues.push(`${relative(uri)}: ${error}`);
  }
  if (emptyBuild) {
    issueCount++;
    if (issues.length < pageSize)
      issues.push(`${emptyBuild}. Showing source relationships. Use Select Build Configuration to choose a matching build.`);
  }
  const format = (uri: string, message: string) => message.startsWith('Callback ')
    ? `Project callback analysis: ${message}` : `${relative(uri)}: ${message}`;
  for (const file of files) {
    const details = file.callbackDiagnostics ?? [];
    issueCount += details.length;
    for (const detail of details) {
      const projectBudget = detail.kind === 'time' || detail.kind === 'memory';
      if (detail.location && !projectBudget && isInput?.(detail.location.uri)) inputNotices++;
      if (issues.length >= pageSize) continue;
      const where = detail.location ? `${relative(detail.location.uri)}:${detail.location.line + 1}${detail.symbol ? ` · ${detail.symbol}` : ''}` : 'Project callback analysis';
      const cost = `stage=${detail.stage} · project=${detail.elapsedMs}ms · scope=${detail.scopeElapsedMs}ms · evaluations=${detail.scopeEvaluations}/${detail.evaluations}`;
      const work = detail.work ? `\n  work: macro=${detail.work.scope.macros}/${detail.work.project.macros} · propagation=${detail.work.scope.callbacks}/${detail.work.project.callbacks} · total=${detail.work.scope.total}/${detail.work.project.total} (scope/project) · function limit=${detail.work.limits.functionWork} per phase · ${detail.work.batches ? `batches=${detail.work.batches} · batch size` : 'project limit'}=${detail.work.limits.projectWork}` : '';
      const action = detail.kind === 'work' ? '\n  Check the active build and its compile_commands.json. Re-running unchanged inputs uses the same work limits.' : '';
      const prefix = detail.location && projectBudget ? `Project budget observed at ${where}` : where;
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
      issueCount++;
      if (input && !message.startsWith('Callback ')) inputNotices++;
      if (issues.length >= pageSize) continue;
      if (/^(Callback|Macro) .*(limit|budget|cancelled)/i.test(message)) issues.push(format(file.uri, message));
      else if (queue.length + issues.length < pageSize) queue.push({ uri: file.uri, message });
    }
  }
  for (const {uri, message} of [...verified, ...ordinary]) {
    if (issues.length === pageSize) break;
    issues.push(format(uri, message));
  }
  return { issues, issueCount, inputNotices:isInput ? inputNotices : undefined };
}
