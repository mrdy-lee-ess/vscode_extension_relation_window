import { Minimatch } from 'minimatch';

interface AnalysisConfiguration {
  get<T>(key: string, fallback: T): T;
  inspect?(key: string): { globalValue?: unknown; workspaceValue?: unknown; workspaceFolderValue?: unknown } | undefined;
}
const legacyKeys = new Set(['analyzeCallbacks', 'detailedAnalysisFolders', 'copilotCallbacks', 'copilotInclude', 'copilotExclude']);
export function analysisConfiguration(current: AnalysisConfiguration, previous: AnalysisConfiguration): AnalysisConfiguration {
  const inspect = (key: string) => {
    const entry = current.inspect?.(key); if (!legacyKeys.has(key)) return entry;
    const old = previous.inspect?.(key);
    return { globalValue: entry?.globalValue ?? old?.globalValue, workspaceValue: entry?.workspaceValue ?? old?.workspaceValue,
      workspaceFolderValue: entry?.workspaceFolderValue ?? old?.workspaceFolderValue };
  };
  return { get: <T>(key: string, fallback: T) => {
    if (!legacyKeys.has(key)) return current.get(key, fallback);
    const entry = inspect(key);
    return (entry?.workspaceFolderValue ?? entry?.workspaceValue ?? entry?.globalValue ?? current.get(key, previous.get(key, fallback))) as T;
  }, inspect };
}
export function configured<T>(config: AnalysisConfiguration, key: string): T | undefined {
  const entry = config.inspect?.(key);
  return entry && [entry.globalValue, entry.workspaceValue, entry.workspaceFolderValue].some(value => value !== undefined)
    ? config.get<T | undefined>(key, undefined) : undefined;
}
export const builtInExcludes = ['**/node_modules/**', '**/.git/**', '**/.vscode-test/**'];

export function scopePattern(value: string) {
  if (value.startsWith('./')) {
    // A picked folder is a literal workspace path, including any glob characters in its name.
    const path = value.slice(2).replace(/\/$/, '').replace(/[\[\]*?{},]/g, char => `[${char}]`);
    return path ? path + '/**' : '**';
  }
  // A trailing slash distinguishes a folder glob (mock*/) from a file glob (mock*).
  if (value.length > 1 && value.endsWith('/')) return '**/' + value + '**';
  if (!value || value === '.' || value === '..' || /[/\\*?\[\]{}]|\.[ch]$/i.test(value)) return value;
  // Discovery combines exclusions in a comma-separated glob.
  return '**/' + value.replace(/,/g, '[,]') + '/**';
}

function matchPatterns(patterns: string[], nocase = process.platform === 'win32') {
  const matchers = patterns.map(pattern => new Minimatch(pattern, { dot: true, nonegate: true, nocomment: true, noext: true, nocase }));
  return (relative: string) => matchers.some(matcher => matcher.match(relative));
}

export function analysisScope(config: AnalysisConfiguration, nocase = process.platform === 'win32') {
  const include = config.get<string[]>('include', []).map(scopePattern);
  const exclude = [...builtInExcludes, ...config.get<string[]>('exclude', []).map(scopePattern)];
  const included = matchPatterns(include, nocase), excluded = matchPatterns(exclude, nocase);
  const macro = config.get<boolean>('smartAnalysis.macro', true);
  return { include, exclude, macro, matches(relativePath: string) {
    const relative = relativePath.replace(/\\/g, '/');
    return (!include.length || included(relative)) && !excluded(relative);
  } };
}

// Only used to detect whether switching an existing AI setup to the shared scope needs consent.
export function previousAiScope(config: AnalysisConfiguration) {
  const smart = configured<string[]>(config, 'smartAnalysis.include');
  const included = matchPatterns(smart ?? config.get<string[]>('copilotInclude', []));
  const excluded = matchPatterns(config.get<string[]>('smartAnalysis.exclude', []));
  if (smart !== undefined) return (relative: string) => included(relative) && !excluded(relative);
  const detailed = matchPatterns(configured<string[]>(config, 'detailedAnalysisFolders') ?? ['**']);
  const copilotExcluded = matchPatterns(config.get<string[]>('copilotExclude', []));
  return (relative: string) => included(relative) && !excluded(relative) && detailed(relative) && !copilotExcluded(relative);
}
