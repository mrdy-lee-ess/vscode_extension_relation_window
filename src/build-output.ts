import { BuildEntry, BuildFileSystem, BuildProfile, canonicalBuildUri, fingerprintBuildInput,
  normalizeCompileContext, resolveBuildUri, splitBuildWords } from './build-context';

const valueOptions = new Set(['-D','-U','-I','-o','-x','-iquote','-isystem','-idirafter','-include','-imacros','-MF','-MT','-MQ']);
// A source-looking operand of -include, -o or another value option is not
// a translation unit. Make recipes may also compile several sources at once.
export function compileArguments(argv: string[]) {
  const inputs = new Set<string>();
  let compile = false, ambiguous = false;
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (valueOptions.has(arg)) {
      if (!argv[++i] || argv[i].startsWith('-')) ambiguous = true;
    } else if (arg === '-c') compile = true;
    else if (!/^[-@]/.test(arg)) {
      if (!/\.c$/i.test(arg) || inputs.has(arg)) ambiguous = true;
      else inputs.add(arg);
    }
  }
  return { inputs, compile, ambiguous };
}

// Explicitly selected plain Make output, saved in the directory where the
// compiler ran. A recursive or interleaved log cannot prove a relative cwd.
export async function readMakeOutput(fs: BuildFileSystem, entry: BuildEntry, sourceUris: readonly string[]) {
  const profile: BuildProfile = { id:entry.id, entry, fingerprint:'', units:[], coverage:'partial',
    dependencies:[], relevantEnvironment:[], issues:[] };
  const { entryUri, cwdUri } = entry;
  const issue = (code: string, message: string, line = 0) => {
    if (profile.issues.length < 128) profile.issues.push({ code, message, evidence:{ uri:entryUri, line, expression:'' } });
  };
  let text: string | undefined;
  try { text = await fs.readText(entryUri); } catch { /* Report unavailable output below. */ }
  const dependencies = new Map([[entryUri, fingerprintBuildInput(text ?? null)]]);
  const sources = new Map(sourceUris.filter(uri => uri.startsWith(entry.rootUri + '/')).map(uri => [canonicalBuildUri(uri), uri]));
  if (text === undefined) issue('missing-build-input', 'Make output is unavailable.');
  else if (Buffer.byteLength(text) > 16 * 1024 * 1024) issue('file-limited', 'Make output exceeds 16 MiB.');
  else if (/^[ \t]*(?:(?:\S*\/)?g?make(?:\[\d+\])?(?:[ \t]|:)|(?:cd|pushd|popd)[ \t])/m.test(text))
    issue('ambiguous-working-directory', 'Choose a single-directory log or compile_commands.json.');
  else {
    let continued = false, line = -1, attempts = 0;
    for (const match of text.matchAll(/[^\n]*\n|[^\n]+$/g)) {
      line++;
      const raw = match[0].trimEnd(), skip = continued;
      continued = raw.endsWith('\\');
      if (skip || continued || !/(?:gcc|dcc)(?:\.exe)?\s/.test(raw) || !/\s-c\s/.test(raw)) continue;
      if (++attempts > 10_000) { issue('extraction-limited', 'Make output exceeds 10,000 commands.'); break; }
      const argv = raw.length <= 65_536 ? splitBuildWords(raw, 'posix', true) : undefined;
      if (!argv || argv.length > 4096 || !/^(?:(?:[^/]+-)?gcc|dcc)(?:\.exe)?$/.test(argv[0]?.split('/').pop() ?? '') ||
          argv.some(arg => /^[@#]|^-(?:E|S|M|MM)$|[*?\[\]{}\0]/.test(arg))) {
        issue('unsupported-command', 'Unrecognized compiler or shell syntax.', line); continue;
      }
      const { inputs, compile, ambiguous } = compileArguments(argv);
      if (!compile || ambiguous || inputs.size !== 1) { issue('ambiguous-input', 'Expected a single C source.', line); continue; }
      try {
        const sourceUri = sources.get(canonicalBuildUri(resolveBuildUri(cwdUri, [...inputs][0])));
        if (!sourceUri) { issue('source-outside-scope', 'No matching source in the selected workspace.', line); continue; }
        const unit = await normalizeCompileContext({ profileId:entry.id, sourceUri, cwdUri, argv, dialect:'posix',
          evidence:[{uri:entryUri,line,expression:'Make output'}] }, fs);
        profile.units.push(unit);
        for (const dep of unit.dependencies) dependencies.set(dep.uri, dep.digest);
      } catch { issue('invalid-compile-command', 'Cannot resolve paths in Make output.', line); }
    }
    if (!profile.units.length && !profile.issues.length) issue('missing-command', 'No supported single-line C compile commands found.');
  }
  profile.units = [...new Map(profile.units.map(unit => [unit.id, unit])).values()];
  profile.dependencies = [...dependencies].map(([uri,digest]) => ({uri,digest}));
  profile.fingerprint = fingerprintBuildInput(['make-output:1',entry,profile.units.map(u => u.fingerprint),profile.dependencies,profile.issues]);
  return profile;
}
