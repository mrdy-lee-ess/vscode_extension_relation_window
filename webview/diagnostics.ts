import type { Diagnostics, AnalysisPhase, RebuildReason } from '../src/diagnostics';
import { analysisPhases, copilotWaitMessage } from '../src/diagnostics';
import type { ViewState } from '../src/view-state';
import { describeLimit, limitFileCount } from '../src/analysis-notices';

const phaseNames: Record<AnalysisPhase | 'idle', string> = {
  sources: 'Source parsing', build: 'Build preprocessing', macros: 'Macro expansion', callbacks: 'Callback resolution', transfer: 'Result transfer', idle: 'Idle'
};
const mib = (bytes: number) => `${(bytes / 1048576).toFixed(1)} MiB`;
const count = (n: number, noun: string) => `${n.toLocaleString('en-US')} ${noun}${n === 1 ? '' : 's'}`;
const result = (outcome?: string) => outcome === 'work' || outcome === 'memory' || outcome === 'time'
  ? outcome + ' limit' : outcome ?? 'running';
const time = (at: number) => new Date(at).toLocaleTimeString('en-GB', { hour12: false });
const rebuildNames: Record<RebuildReason, string> = { startup: 'Extension startup', configuration: 'Analysis settings changed',
  'workspace-folders': 'Workspace folders changed', command: 'Rebuild command', toolbar: 'Rebuild button', partial: 'Index without saving' };
function el<K extends keyof HTMLElementTagNameMap>(tag: K, text = '', className = '') {
  const node = document.createElement(tag); node.textContent = text; node.className = className; return node;
}

export function createDiagnostics(version: string, refresh: () => void, reportIssue: () => void, chooseBuild: () => void,
  reviewExclusions: () => void, indexPartial: () => void) {
  const dialog = el('dialog', '', 'memory-diagnostics');
  dialog.setAttribute('aria-label', 'Memory diagnostics');
  const header = el('div', '', 'diagnostics-heading');
  header.append(el('strong', `Dynsight v${version} · Diagnostics`));
  const report = el('button', 'Report issue'), refreshButton = el('button', 'Refresh'), close = el('button', 'Close');
  const choose = el('button', 'Choose compiler settings…');
  const exclude = el('button', 'Review excluded folders…');
  exclude.type = 'button';
  exclude.onclick = () => { dialog.close(); reviewExclusions(); };
  const unsaved = el('button', 'Index without saving');
  unsaved.type = 'button';
  unsaved.onclick = () => { dialog.close(); indexPartial(); };
  report.type = refreshButton.type = close.type = choose.type = 'button';
  report.title = 'Prepare a local report to review before sharing on GitHub';
  report.onclick = reportIssue;
  refreshButton.onclick = refresh; close.onclick = () => dialog.close();
  choose.onclick = () => { dialog.close(); chooseBuild(); };
  header.append(report, refreshButton, close);
  const body = el('div'); dialog.append(header, body); document.body.append(dialog);
  let data: Diagnostics | undefined, state: ViewState | undefined, lastIncident = '';
  function render() {
    const historyOpen = body.querySelector('details')?.open ?? false;
    const focused = [choose, exclude, unsaved].find(button => document.activeElement === button);
    body.replaceChildren();
    if (!data) { body.append(el('p', 'Waiting for analysis measurements…')); return; }
    const worker = data.worker;
    body.append(el('div', data.environment + (data.index ? ` · Session started: ${time(data.index.sessionStartedAt)}` : ''), 'muted'));
    body.append(el('div', data.workerError ? `Worker stopped: ${data.workerError}` : data.status ?? state?.status ?? 'Preparing C index…', 'diagnostics-status'));
    body.append(el('div', `${state?.mode ?? 'references'} · ${state?.graph?.root.name ?? 'No symbol selected'} · ${data.index?.indexedFiles ?? state?.fileCount ?? 0} indexed files`, 'diagnostics-selection'));
    const nav = data.navigation;
    if (nav) {
      const duration = (ms?: number) => ms === undefined ? '—' : `${ms} ms`;
      const oldest = nav.oldestKind ? ` · Oldest ${nav.oldestKind} ${duration(nav.oldestMs)}` : '';
      body.append(el('div', `Navigation · ${nav.pending} pending${oldest} · Last graph ${duration(nav.lastGraphMs)} · Last selection ${duration(nav.lastSelectionMs)} · Longest graph ${duration(nav.maxGraphMs)}`,
        'diagnostics-navigation' + ((nav.oldestMs ?? 0) >= 1000 ? ' warning' : '')));
    }
    if (data.index) {
      const index = data.index;
      const outcome = index.callbackAnalysis?.progress?.outcome;
      const partial = !!data.workerError || !!index.failedSources || index.fileLimitReached || index.callbackAnalysis?.limited ||
        index.callbackAnalysis?.paused || index.callbackAnalysis?.interrupted || (outcome && outcome !== 'completed');
      const blocked = index.rebuildRequired || data.workerError || (index.basicWaitReason && !['indexing', 'source-update', 'relations', 'analysis-deferred'].includes(index.basicWaitReason));
      const basic = index.basicReady ? 'ready' : blocked ? 'blocked' : 'preparing';
      if (index.sourceSearchReady !== undefined) {
        const updated = index.sourceUpdatedAt ? ' · Last source update ' + time(index.sourceUpdatedAt) : '';
        body.append(el('div', 'Local search and Ask About Code: ' + (index.sourceSearchReady ? 'ready' : blocked ? 'blocked' : 'preparing') + updated));
      }
      const direct = index.directOnly ? ' (direct calls and references)' : '';
      if(index.basicReady !== undefined)body.append(el('div',`Basic navigation: ${basic}${direct} · Detailed results: ${index.detailedCurrent ? partial ? 'current (partial)' : 'current' : 'pending or partial'}`));
      if (index.directOnly && index.basicWaitReason === 'unsaved-sources')
        body.append(el('div', 'Save modified files to resume detailed analysis. Local search includes parsed editor changes.'));
      if (index.failedSources) body.append(el('div', `Source failures: ${index.failedSources}. Check Analysis notices for affected files.`, 'warning'));
      if (index.rebuildRequired === 'session-files') body.append(el('div', 'Temporary index files are missing. Rebuild index recreates the search database and analysis engine.', 'warning'));
      else if (index.basicReady === false && index.basicWaitReason && index.basicWaitReason !== 'source-limit') body.append(el('div', copilotWaitMessage(index.basicWaitReason)));
      if (index.fileLimitReached) {
        const budget = index.metadataLimitBytes ? ' of ' + index.metadataLimitBytes / 1048576 + ' MiB' : '';
        const save = index.cache?.state === 'blocked' ? ' Disk cache cannot be saved for this scope.' : '';
        body.append(el('div', `The source metadata limit${budget} was reached.${save} Narrow Include or Exclude. Check for duplicate source folders under build/.`, 'warning'), exclude);
        if (index.rebuildRequired === 'source-limit')
          body.append(el('div', 'You can also index only the files that fit for this session. Results will be incomplete.'), unsaved);
      }
      if (index.deferredUpdate) {
        const when = index.rebuildRequired ? 'Waiting for Rebuild index' : index.callbackAnalysis?.paused ? 'Waiting for Resume local' :
          index.deferredUpdate.at > Date.now() ? time(index.deferredUpdate.at) : 'Delay elapsed';
        body.append(el('div', `Pending relation update: ${index.deferredUpdate.files} changed C/H file(s) · ${when}${index.deferredUpdate.persistenceError ? ' · Could not save the pending update for restart.' : ''}`));
      }
      if (index.deferredUpdate?.folders?.length) {
        const folders = el('div', 'Most pending files by folder', 'diagnostics-selection');
        for (const { folder, files } of index.deferredUpdate.folders)
          folders.append(el('div', folder + ' · ' + files, 'muted'));
        if (!index.fileLimitReached) folders.append(exclude);
        body.append(folders);
      }
      if (index.callbackAnalysis) {
        const analysis = index.callbackAnalysis, progress = analysis.progress;
        const levels = worker?.callbackLevels;
        const queue = levels?.queue, ordered = levels?.ordered;
        const queueLimited = queue?.outcome === 'work';
        const paused = analysis.pauseReason === 'user' ? 'paused by Stop' : analysis.pauseReason === 'engine' ? 'interrupted by the analysis engine' : 'paused';
        const outcome = analysis.paused ? paused : analysis.running ? 'running' : analysis.interrupted ? 'previous results interrupted'
          : (analysis.limited || queueLimited) && (!progress?.outcome || progress.outcome === 'completed') ? 'limited' : progress?.outcome ?? 'idle';
        let status = 'Local analysis: ' + result(outcome);
        if (progress && (analysis.running || !levels)) {
          status += ` · ${progress.elapsedMs}ms elapsed`;
          if (progress.stage === 'queue') status += ' · Tracing callback queues';
          else {
            status += progress.stage === 'registrations' ? ' · Registration candidates' :
              progress.stage === 'candidates' ? ' · Checking unresolved callback candidates' : ` · Round ${progress.round}/${progress.maxRounds}`;
            status += ` · Functions ${progress.functionsDone}/${progress.functionsTotal} · ${progress.stage === 'registrations' ? 'Checks' : 'Evaluations'} ${progress.evaluations}`;
            if (progress.symbol) status += ` · Current ${progress.symbol}: ${progress.scopeElapsedMs}ms / ${progress.scopeEvaluations}`;
          }
        }
        body.append(el('div',status));
        if (levels?.basic || ordered || queue || levels?.detail) {
          body.append(el('div', 'Callbacks in the latest worker request', 'muted'));
          if (levels?.basic) {
            const b = levels.basic;
            body.append(el('div', `Level 1 · ${count(b.registrations,'registration')} · ${b.ready ? 'ready' : 'incomplete'}`));
            body.append(el('div', `Level 2 · ${count(b.candidates,'candidate link')} · ${count(b.files,'file')} · ${b.elapsedMs.toLocaleString('en-US')} ms for both levels${levels.reusedRegistrations ? ' · Registrations reused' : ''}`));
          }
          if (ordered) {
            const pass = ordered.stage === 'candidates' ? 'candidate recovery' : 'ordered analysis';
            body.append(el('div', `Level 3 · Last pass (${pass}) · ${result(ordered.outcome)}${ordered.cached ? ' · cached' : ''} · ${count(ordered.evaluations,'evaluation')} · Functions ${ordered.functionsDone}/${ordered.functionsTotal}`));
          } else if (levels?.detail) {
            const label = {cached:'reused cached results', pending:'waiting for build inputs',
              disabled:'disabled', cancelled:'cancelled', skipped:'skipped'};
            body.append(el('div','Level 3 · ' + label[levels.detail]));
          }
          if (queue) body.append(el('div', queue.outcome === 'skipped' ? 'Queue tracing · skipped' :
            `Queue tracing · ${result(queue.outcome)} · ${count(queue.added,'additional link')} · ${count(queue.checks,'check')} · ${queue.limited} limited · ${count(queue.runs,'run')}`));
          if (queue?.limits) {
            const {project,path,evidence,depth} = queue.limits;
            body.append(el('div', [project && 'Project work ' + project, path && 'Path work or storage ' + path,
              evidence && 'Evidence length ' + evidence, depth && 'Depth or recursion ' + depth].filter(Boolean).join(' · '), 'muted'));
          }
          if (index.basicReady && !index.directOnly && (queueLimited || analysis.limited))
            body.append(el('div', 'Basic navigation remains available. Some callback targets may be missing.', 'muted'));
        }
        if (progress?.callbackRecovery) {
          const { functions, batches, work } = progress.callbackRecovery;
          body.append(el('div', `Additional callback analysis · ${functions} function${functions === 1 ? '' : 's'} within the extended limit · ${batches} batch${batches === 1 ? '' : 'es'} · ${work.toLocaleString('en-US')} work units`));
        }
        if (analysis.callbackTargetStorageLimit) body.append(el('div', `Callback propagation reached the project storage limit of ${analysis.callbackTargetStorageLimit.toLocaleString('en-US')} additional stored candidates. Some targets may be missing.`, 'warning'));
        if (analysis.fallback) {
          const {sites, withTargets, added, unmatched} = analysis.fallback;
          body.append(el('div', `Ordered callback analysis reached a limit in ${limitFileCount(analysis.callbackFiles ?? 0, analysis.locationsOmitted)}. See Analysis notices.`));
          body.append(el('div', `Candidate analysis · ${sites} call sites checked · ${added} additional target links · ${sites - withTargets} without a target before queue tracing. Candidates may include earlier assignments and other callers.`));
          if (unmatched) body.append(el('div', `${unmatched} call sites could not be checked. Some targets may be missing.`, 'warning'));
        } else if (analysis.callbackFiles) body.append(el('div', `Callback analysis limited in ${limitFileCount(analysis.callbackFiles, analysis.locationsOmitted)}. See Analysis notices.`, 'warning'));
        if (analysis.locationsOmitted) body.append(el('div', 'Only the first 64 callback diagnostics have been retained. Additional locations were omitted.', 'muted'));
        else if (analysis.samplesOmitted) body.append(el('div', 'Up to 64 callback examples are shown. Counts include all affected files.', 'muted'));
        if (analysis.macroFiles) body.append(el('div', `Macro expansion limited in ${analysis.macroFiles} file${analysis.macroFiles === 1 ? '' : 's'}. See Analysis notices.`, 'warning'));
        for (const limit of state?.noticeLimits ?? [])
          body.append(el('div', describeLimit(limit), 'muted'));
      }
      const build = data.build;
      if (build) {
        const count = build.usable === undefined ? '' : ` · ${build.usable} usable commands`;
        const result = el('div', `Build: ${build.label}${count}${build.reason ? ' · ' + build.reason : ''}`, 'diagnostics-selection');
        if (build.selected && build.usable === 0) {
          result.append(' ', choose);
        }
        body.append(result);
      }
      const map = state?.linkMaps;
      if (map?.active && map.compiledSources !== undefined) {
        body.append(el('div', `MAP + .d · ${map.compiledSources} compiled C files · ${map.includedHeaders} included headers · ${map.linkedSources} linked sources · ${map.linkedSymbols} linked symbols`));
        if (state?.inputNotices !== undefined) body.append(el('div',
          `File notices in verified build inputs: ${state.inputNotices} · Total notices: ${state.issueCount ?? state.issues.length}`));
        if (map.verificationIssue) body.append(el('div', map.verificationIssue, 'muted'));
        if (build?.usable === 0 && map.compiledSources)
          body.append(el('div', 'The MAP identifies build inputs. Compiler flags still require a matching compile_commands.json or saved Make output.', 'muted'));
      }
      if ((data.status ?? state?.status)?.includes('build membership unknown')) {
        const message = map?.scanning || map?.verifying ? 'Checking build inputs…' : map?.active ?
          'No current build evidence for this file. Save the file, rebuild the target and use Build → Rescan.' :
          'Choose a MAP for this target or matching compiler settings in Build.';
        body.append(el('div', message, 'diagnostics-note'));
      }
      if (index.cache) {
        const cache = index.cache;
        if (index.upgradedFrom !== undefined) body.append(el('div',
          `Startup rebuild · v${index.upgradedFrom} used older macro and C parsing rules.`));
        const compatibility = cache.version === undefined ? '' : ` · Analysis v${cache.version} / saved ${cache.savedVersion === undefined ? 'unversioned' : `v${cache.savedVersion}`}`;
        body.append(el('div', `Disk cache: ${cache.state}${cache.reason ? ` (${cache.reason})` : ''}${compatibility} · Restored: ${cache.restored} · Saved: ${cache.saved}`));
      }
      const latest = index.rebuilds.at(-1);
      const trigger = (record: typeof latest) => record ? `${rebuildNames[record.reason]}${record.settings?.length ? ` (${record.settings.join(', ')})` : ''}` : '';
      if (latest) body.append(el('div', `Last rebuild: #${latest.number} · ${time(latest.at)} · ${trigger(latest)} · ${latest.outcome}`));
      const fileCounts = (record: typeof latest, showDiscovery = true) => {
        const files = record?.files;
        return files ? `Search results: ${files.searchResults} · Selected: ${files.selected} · Indexed: ${files.indexed ?? '—'} · Failed: ${files.failed ?? '—'} · Unaccounted: ${files.missing ?? '—'}${showDiscovery || !files.discoveryComplete ? ` · Discovery: ${files.discoveryComplete ? 'finished' : 'unfinished'}` : ''}` : 'File counts unavailable';
      };
      if (latest?.files) {
        body.append(el('div', fileCounts(latest, false), `diagnostics-file-counts${latest.files.failed || latest.files.missing ? ' warning' : ''}`));
      }
      const history = el('details'); history.open = historyOpen;
      history.append(el('summary', 'Rebuild history and source activity'));
      const table = el('table'), heading = el('tr');
      ['Recent rebuilds', 'Trigger', 'Result'].forEach(label => heading.append(el('th', label))); table.append(heading);
      for (const record of [...index.rebuilds].reverse()) {
        const row = el('tr');
        row.append(el('td', `#${record.number} · ${time(record.at)}`),
          el('td', trigger(record)),
          el('td', `${record.outcome}${record.finishedAt === undefined ? '' : ` · ${((record.finishedAt - record.at) / 1000).toFixed(1)}s`}${record.files ? '\n' + fileCounts(record) : ''}`));
        table.append(row);
      }
      history.append(table, el('div', `Rebuilds: ${index.rebuildCount} · Source parses: ${index.sourceParses} · Relation passes: ${index.relationPasses} (this session)`));
      if (latest?.files) history.append(el('div', 'Search results may include duplicates/non-C files. Selected is unique C/H files within the limit. Indexed/Failed/Unaccounted are selected-file snapshots at rebuild end; unfinished runs may have no results. Discovery is unfinished on errors or file limits. These counts cannot prove search found every file.', 'diagnostics-note muted'));
      if (index.lastSourceEvent) history.append(el('div', `Last source event: ${index.lastSourceEvent.kind} · ${time(index.lastSourceEvent.at)} (may reuse unchanged source)`, 'muted'));
      body.append(history);
    }
    if (data.copilot) {
      const ai = data.copilot;
      const provider=ai.provider ?? 'Copilot';
      if(ai.model)body.append(el('div',`AI model: ${ai.model}`));
      if(ai.error)body.append(el('div',ai.error,'warning'));
      if (ai.state === 'waiting-for-saved-index') {
        body.append(el('div', `${provider} paused: ${copilotWaitMessage(ai.waitReason)} · Requests this session: ${ai.requests}. Current callback counts are unavailable while waiting.`));
      } else {
        body.append(el('div', `${provider} callbacks: ${ai.state} · Processed: ${ai.completed ?? 0}/${ai.total ?? 0} · Requests this session: ${ai.requests} · Cache hits: ${ai.cacheHits} · Remaining (includes failed): ${ai.remaining} · Failures: ${ai.failures}`));
        body.append(el('div', `AI candidates: ${ai.candidates} · No candidate in supplied context: ${ai.notFound} · Context limited: ${ai.contextLimited}${ai.excluded ? ` · Excluded by path: ${ai.excluded}` : ''}`));
        body.append(el('div', 'Coverage is limited to detected callback sites in the saved index, not proof of all runtime targets. Analyze all remaining continues automatically in batches of 5. Stop analysis keeps completed results. Normal Rebuild preserves valid AI results.', 'diagnostics-note muted'));
      }
    }
    if (worker) {
      const sample = worker.sample, cards = el('div', '', 'diagnostics-metrics');
      function metric(label: string, value: string, warning = false) {
        const card = el('div'); card.append(el('span', label), el('strong', value, warning ? 'warning' : '')); cards.append(card);
      }
      metric('Worker JS used / limit', `${mib(sample.heapUsed)} / ${mib(sample.heapLimit)}`);
      metric('Analysis guard', mib(sample.analysisGuard ?? sample.heapLimit * 0.6), !!worker.firstLimit);
      metric('Worker sampled JS peak', mib(worker.peakHeap));
      metric('Worker external memory (separate)', mib(sample.external));
      body.append(cards);
      body.append(el('div', `Last Worker sample: ${time(sample.at)} · ${phaseNames[worker.phase]} · Run ${worker.run}`, 'muted'));
      const table = el('table');
      const heading = el('tr'); ['Latest stage checkpoints', 'Before', 'After'].forEach(label => heading.append(el('th', label))); table.append(heading);
      for (const phase of analysisPhases) {
        if (phase === 'build' && !worker.phases.build) continue;
        const checkpoint = worker.phases[phase], row = el('tr');
        row.append(el('td', phaseNames[phase]), el('td', checkpoint ? mib(checkpoint.before.heapUsed) : '—'),
          el('td', checkpoint?.after ? mib(checkpoint.after.heapUsed) : worker.phase === phase ? 'In progress' : '—'));
        table.append(row);
      }
      body.append(table);
      const hit = worker.firstLimit;
      body.append(el('div', hit ? `First Worker heap limit hit: ${phaseNames[hit.phase]} · ${mib(hit.sample.heapUsed)} / guard ${mib(hit.sample.analysisGuard ?? hit.sample.heapLimit * 0.6)} · ${time(hit.sample.at)}`
        : 'Worker heap limit: no hit recorded in this run', hit ? 'diagnostics-incident warning' : 'diagnostics-incident'));
      const counts = worker.counts;
      body.append(el('div', `Worker inputs: ${counts.files.toLocaleString('en-US')} files · ${(counts.sourceChars / 1e6).toFixed(2)} M source characters · ${counts.macroFiles.toLocaleString('en-US')} macro-enabled files`));
      body.append(el('div', `Raw references: ${counts.references.toLocaleString('en-US')} · Flow programs: ${counts.programs.toLocaleString('en-US')}`));
    } else body.append(el('p', 'Worker sample not received yet.'));
    body.append(el('div', `Extension host JS (shared): ${mib(data.host.heapUsed)} · sampled ${time(data.host.at)}`, 'diagnostics-host'));
    if (data.host.processRss !== undefined) {
      body.append(el('div', `Extension host RSS (shared): ${mib(data.host.processRss)} · sampled ${time(data.host.at)}`));
      for (const [label, sample] of [['Analysis engine', data.analysisEngine], ['AI context engine', data.contextEngine]] as const) {
        if (sample) body.append(el('div', `${label} RSS: ${mib(sample.rss)} · sampled ${time(sample.at)}`));
      }
      body.append(el('div', 'RSS includes resident JS and native memory. The extension host includes other extensions. Engines sample every 5 seconds. Use Refresh for the latest values.', 'diagnostics-note muted'));
    }
    (body.querySelector('details') ?? body).append(el('div', 'MiB = 1,048,576 bytes. Samples include caches and garbage collection; they are not total system RAM or exact stage allocations. Refresh waits for a busy Worker.', 'diagnostics-note muted'));
    if (focused) (focused.isConnected ? focused : close).focus();
  }
  function show() { render(); if (!dialog.open) dialog.showModal(); }
  return {
    open() { show(); refresh(); },
    update(next: Diagnostics | undefined, nextState?: ViewState) {
      data = next; if (nextState) state = nextState;
      const hit = data?.worker?.firstLimit;
      const incident = data?.workerError ? `${data.worker?.run}:error:${data.workerError}` : hit ? `${data?.worker?.run}:${hit.sample.at}`
        : (data?.status ?? state?.status)?.includes('memory budget') ? `${data?.worker?.run}:partial` : '';
      if (incident && incident !== lastIncident) { lastIncident = incident; show(); }
      else if (dialog.open) render();
    }
  };
}
