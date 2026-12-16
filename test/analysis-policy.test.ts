import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analysisConfiguration, analysisScope, previousAiScope, scopePattern } from '../src/analysis-policy';
import { readFileSync } from 'node:fs';

test('only one pair of analysis paths and folder pickers is visible', () => {
  const { configuration, commands } = JSON.parse(readFileSync('package.json', 'utf8')).contributes;
  const paths = Object.entries(configuration.properties).filter(([key, setting]: [string, any]) =>
    /(?:include|exclude)$/i.test(key) && setting.type === 'array' && setting.included !== false);
  assert.deepEqual(paths.map(([key]) => key), ['dynsight.include', 'dynsight.exclude']);
  assert.deepEqual(commands.map((item: { command: string }) => item.command).filter((key: string) => /select.*Folders$/.test(key)),
    ['dynsight.selectIncludeFolders', 'dynsight.selectExcludeFolders']);
});

const config = (values: Record<string, unknown>) => ({
  get: <T>(key: string, fallback: T) => (values[key] ?? fallback) as T,
  inspect: (key: string) => ({ workspaceValue: values[key] })
});

test('short default folder rules preserve every previous exclusion, without outer double stars', () => {
  const defaults: string[] = JSON.parse(readFileSync('package.json', 'utf8')).contributes.configuration.properties['dynsight.exclude'].default;
  const folders = ['unit_test*', 'unit-test*', 'unittest*', 'test', 'tests', 'mock*', '[Uu]nity', '[Cc][Mm]ock*', '[Cc]pp[Uu][Tt]est',
    'third*', 'build', 'CMakeFiles', 'cmake-build-*', 'coverage', '[Pp]oly[Ss]pace*', 'POLYSPACE*', '[Oo]bj', '[Oo]bjects',
    '[Ll]istings', 'BrowseInfo', 'C-STAT', 'EWARM/**/List', 'EWARM/**/Exe'];
  assert.ok(defaults.every(rule => !rule.startsWith('**/') && !rule.endsWith('/**')));
  assert.deepEqual(defaults.map(scopePattern), folders.map(folder => '**/' + folder + '/**'));
  const scope = analysisScope(config({ exclude: defaults }));
  assert.ok(scope.matches('mock.c'));
  assert.equal(scope.matches('src/mock_driver/main.c'), false);
  assert.equal(scope.matches('Target/EWARM/Debug/Exe/main.c'), false);
  assert.ok(scope.matches('Target/Debug/Exe/main.c'));
  assert.equal(scopePattern('mock*'), 'mock*');
});
test('bare folder names match entire path segments at every depth in Include and Exclude', () => {
  const scope = analysisScope(config({ include: ['Drivers', '공통 코드'], exclude: ['Generated'] }));
  assert.deepEqual(scope.include, ['**/Drivers/**', '**/공통 코드/**']);
  assert.equal(scope.exclude.at(-1), '**/Generated/**');
  assert.ok(scope.matches('Drivers/main.c'));
  assert.ok(scope.matches('Board/Drivers/src/main.c'));
  assert.ok(scope.matches('Board/공통 코드/types.h'));
  assert.equal(scope.matches('DriversOld/main.c'), false);
  assert.equal(scope.matches('Board/Drivers/Generated/main.c'), false);
  assert.equal(scope.matches('Generated/Drivers/main.c'), false);
  assert.ok(scope.matches('Board/Drivers/Generated2/main.c'));
});
test('an explicit workspace path selects only that folder, with no outer wildcards', () => {
  const scope = analysisScope(config({ include: ['./Drivers', './Board/App'], exclude: ['./Drivers/Generated'] }));
  assert.deepEqual(scope.include, ['Drivers/**', 'Board/App/**']);
  assert.equal(scope.exclude.at(-1), 'Drivers/Generated/**');
  assert.ok(scope.matches('Drivers/src/main.c'));
  assert.ok(scope.matches('Board/App/main.c'));
  assert.equal(scope.matches('Board/Drivers/main.c'), false);
  assert.equal(scope.matches('Drivers/Generated/main.c'), false);
  assert.ok(scope.matches('Drivers/Other/Generated/main.c'));
});
test('picked workspace paths treat special characters as literal parts of a folder name', () => {
  const folders = ['build[old]', 'App,Main', 'App{old}', 'Board**'];
  const scope = analysisScope(config({ include: folders.map(folder => './' + folder) }));
  for (const folder of folders) assert.ok(scope.matches(folder + '/nested/file.c'), folder);
  assert.equal(scope.matches('buildo/file.c'), false);
  assert.equal(scope.matches('Board1/file.c'), false);
});
test('folder shorthand leaves exact paths, C/H filenames, globs and previous AI permissions intact', () => {
  const include = ['App/**', 'main.c', 'Types.H', 'src/sub', 'foo/*.h', '**/unit_test*/**', 'a[12]', '*.{c,h}'];
  const scope = analysisScope(config({ include }));
  assert.deepEqual(scope.include, include);
  assert.equal(scope.matches('other/App/main.c'), false);
  assert.equal(previousAiScope(config({ 'smartAnalysis.include': ['App'] }))('App/main.c'), false);
});
test('empty Include covers the workspace except Exclude and internal folders', () => {
  const scope = analysisScope(config({ include: [], exclude: ['Generated/**'], 'smartAnalysis.include': [], 'smartAnalysis.exclude': ['App/**'] }));
  assert.equal(scope.matches('App/main.c'), true);
  assert.equal(scope.matches('Generated/main.c'), false);
  assert.equal(scope.matches('App/node_modules/file.c'), false);
  assert.equal(scope.macro, true);
});
test('Include and Exclude select the same paths with Macro on or off', () => {
  for (const macro of [false, true]) {
    const scope = analysisScope(config({ include: ['App/**'], exclude: ['App/Generated/**'], 'smartAnalysis.macro': macro, detailedAnalysisFolders: ['SDK/**'] }));
    assert.equal(scope.matches('App/main.c'), true);
    assert.equal(scope.matches('App/Generated/main.c'), false);
    assert.equal(scope.matches('SDK/main.c'), false);
    assert.equal(scope.macro, macro);
  }
});
test('Windows slashes and case are normalized only when requested', () => {
  const settings = config({ include: ['App/**'] });
  assert.equal(analysisScope(settings, true).matches('APP\\main.c'), true);
  assert.equal(analysisScope(settings, false).matches('APP/main.c'), false);
});
test('hidden legacy settings are read in place across the old namespace without losing false or empty overrides', () => {
  const previous=config({analyzeCallbacks:true,detailedAnalysisFolders:['Old/**'],copilotInclude:['Old/**'],include:['Old/**']});
  const current=config({analyzeCallbacks:false,copilotInclude:[],include:['New/**']});
  const merged=analysisConfiguration(current,previous);
  assert.equal(merged.get('analyzeCallbacks',true),false);
  assert.deepEqual(merged.get('detailedAnalysisFolders',[]),['Old/**']);
  assert.deepEqual(merged.get('copilotInclude',['**']),[]);
  assert.deepEqual(merged.get('include',[]),['New/**']);
});
test('legacy workspace AI exclusion still overrides a current-namespace global scope', () => {
  const current={get:<T>(_key:string,fallback:T)=>fallback,inspect:()=>({globalValue:['**']})};
  const previous={get:<T>(_key:string,fallback:T)=>fallback,inspect:()=>({workspaceValue:[]})};
  assert.deepEqual(analysisConfiguration(current,previous).get('copilotInclude',['**']),[]);
});
