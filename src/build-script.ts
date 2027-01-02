import { fileURLToPath } from 'node:url';
import { type BuildEntry, fingerprintBuildInput, splitBuildWords } from './build-context';

export function isBuildScript(entry: BuildEntry) {
  return entry.dialect === 'sh' || entry.dialect === 'cmd';
}

export function scriptPath(entry: BuildEntry) {
  const relative = decodeURIComponent(entry.entryUri.slice(entry.rootUri.length + 1));
  return entry.dialect === 'cmd' ? '.\\' + relative.replaceAll('/', '\\') : './' + relative;
}

// Round-trip empty words, embedded quotes and trailing backslashes in the editor.
export function formatScriptWords(entry: BuildEntry, words: string[]) {
  return words.map(word => {
    if (/^[\w./:=+@,-]+$/.test(word)) return word;
    const quoted = entry.dialect === 'cmd'
      ? word.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, '$&$&')
      : word.replace(/["\\$\x60]/g, '\\$&');
    return '"' + quoted + '"';
  }).join(' ');
}

// Arguments stay in the local command preview, outside exported diagnostics.
export function scriptGuide(entry:BuildEntry,matched:boolean) {
  return ['Selected command  '+formatScriptWords(entry,[scriptPath(entry),...entry.args]),
    'Working directory  '+(entry.cwdUri.startsWith('file:')?fileURLToPath(entry.cwdUri):entry.cwdUri),
    ...(!entry.args.length?['No arguments selected. The script will use its defaults.']:[]),
    ...(matched?['Using verified inputs from this command. Check command coverage below.']:[
      'Compiler options unverified for the selected command. Use Edit script arguments… if your usual options differ.',
      'Choose Automatic in Manage Build Index, then run the exact command in the integrated terminal from this directory. Dynsight does not run it automatically.'])];
}

// Keep the same identity as the successful invocation stored in build history.
export function commandIdentity(cwd: string | undefined, command: string | string[] | undefined) {
  const args = typeof command === 'string' ? splitBuildWords(command, process.platform === 'win32' ? 'windows' : 'posix') : command;
  if (!args?.length) return {};
  // A comparison key alone never authorizes compiler options.
  const clean=args.indexOf('--clean',1), end=args.indexOf('--',1);
  const variant=clean>0 && (end<0 || clean<end) && args.lastIndexOf('--clean')===clean
    ? fingerprintBuildInput([cwd,args.filter((_,i)=>i!==clean)]) : undefined;
  return {command:fingerprintBuildInput([cwd,args]),variant};
}

export function commandId(cwd: string | undefined, command: string | string[] | undefined) {
  return commandIdentity(cwd, command).command;
}

export function scriptIdentity(entry: BuildEntry) {
  if (isBuildScript(entry) && entry.rootUri.startsWith('file:') && entry.entryUri.startsWith(entry.rootUri + '/'))
    return commandIdentity(fileURLToPath(entry.cwdUri), [scriptPath(entry), ...entry.args]);
}
