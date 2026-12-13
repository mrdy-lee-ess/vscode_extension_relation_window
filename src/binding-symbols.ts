import { FileAnalysis, SymbolRecord, fileKey, locationKey } from './model';
import { readSymbolPage, workerSymbolPageSize } from './worker-references';

// Only row addresses and hash codes live for the whole analysis. Always check
// the original string on lookup, even when all 32 bits of the hash match.
function hash(text: string) {
  let value = 2166136261;
  for (let i = 0; i < text.length; i++) value = Math.imul(value ^ text.charCodeAt(i), 16777619);
  return value >>> 0;
}

const enum Kind { All = 0, Type = 1, Target = 2, Variable = 4, Macro = 8, Declaration = 16 }

// The four words of a posting are hash, previous posting, file number with
// five filter bits, and row within that file. Zero is the empty chain.
class Postings {
  private heads = new Uint32Array(256);
  private words = new Uint32Array(this.heads.length * 4);
  private end = 4;
  private grow() {
    const words = new Uint32Array(this.words.length * 2);
    words.set(this.words);
    this.words = words;
    const heads = this.heads = new Uint32Array(this.heads.length * 2);
    for (let pos = 4; pos < this.end; pos += 4) {
      const slot = words[pos] & (heads.length - 1);
      words[pos + 1] = heads[slot];
      heads[slot] = pos;
    }
  }
  add(code: number, file: number, row: number, kind = Kind.All) {
    if (this.end === this.words.length) this.grow();
    const pos = this.end, slot = code & (this.heads.length - 1);
    this.words[pos] = code;
    this.words[pos + 1] = this.heads[slot];
    this.words[pos + 2] = file * 32 + kind;
    this.words[pos + 3] = row;
    this.heads[slot] = pos;
    this.end += 4;
  }
  matches(code: number, kind: Kind, visit: (file: number, row: number) => void) {
    const { heads, words } = this;
    for (let pos = heads[code & (heads.length - 1)]; pos; pos = words[pos + 1]) {
      if (words[pos] !== code || (kind && !(words[pos + 2] & kind))) continue;
      visit(words[pos + 2] >>> 5, words[pos + 3]);
    }
  }
}

// Analysis builds a snapshot once, then reads it many times. The worker owns
// the immutable source pages, including their lifetime and decompression cache.
export class BindingSymbols {
  private ids = new Postings();
  private names = new Postings();
  private locals = new Postings();
  private owners = new Postings();
  private files: (FileAnalysis | undefined)[] = [];
  private numbers = new Map<string, number>();
  private functions = new Map<string, number>();
  private duplicates = new Set<number>();
  private foreignTypes = new Set<number>();
  private obsolete = 0;
  private changedOrder = false;
  private last?: { file: number; start: number; rows: SymbolRecord[] };
  private types = new Map<string, SymbolRecord[]>();
  private typeCount = 0;
  count = 0;
  constructor(private order: ReadonlyMap<string, number>) {}

  add(file: FileAnalysis, symbols = file.symbols) {
    const n = this.files.length;
    this.numbers.set(fileKey(file), n);
    this.files.push(file);
    this.types.clear(); this.typeCount = 0;
    const ids = new Set<string>();
    for (let i = 0; i < symbols.length; i++) {
      const s = symbols[i];
      ids.add(s.id);
      if (s.kind === 'type' && locationKey(s.location) !== fileKey(file)) this.foreignTypes.add(n);
      if (s.kind === 'function') this.functions.set(s.name, (this.functions.get(s.name) ?? 0) + 1);
      this.ids.add(hash(s.id), n, i);
      const name = hash(s.name);
      // MemberResolver only needs types. Linkage resolution never needs a
      // scoped local or a member from another translation unit.
      let kind = s.kind === 'type' ? Kind.Type : s.kind === 'variable' ? Kind.Variable : 0;
      if (!s.memberOf) {
        // Static prototypes participate in linkage even when there is a global
        // definition. External declarations are only a fallback.
        if (!s.scope && s.storage === 'static') kind |= Kind.Target;
        else if (s.storage === 'global' && s.definition && s.kind !== 'type')
          kind |= s.kind === 'macro' ? Kind.Macro : Kind.Target;
        else if (!s.scope && !s.definition && (s.kind === 'function' || s.kind === 'variable'))
          kind |= Kind.Declaration;
      }
      this.names.add(name, n, i, kind);
      this.locals.add((name ^ Math.imul(n, 2654435761)) >>> 0, n, i);
      if (s.memberOf) this.owners.add(hash(s.memberOf), n, i);
      if (s.anonymousMemberOf) this.owners.add(hash(s.anonymousMemberOf), n, i);
    }
    this.count += ids.size;
    if (ids.size !== symbols.length) this.duplicates.add(n);
  }

  remove(file: FileAnalysis) {
    const key = fileKey(file), n = this.numbers.get(key)!;
    this.files[n] = undefined;
    this.foreignTypes.delete(n);
    this.numbers.delete(key);
    this.types.clear(); this.typeCount = 0;
    this.last = undefined;
    this.changedOrder = true;
    const symbols = file.symbols;
    for (const s of symbols) if (s.kind === 'function') {
      const left = this.functions.get(s.name)! - 1;
      if (!left) this.functions.delete(s.name);
      else this.functions.set(s.name, left);
    }
    this.count -= this.duplicates.delete(n) ? new Set(symbols.map(s => s.id)).size : symbols.length;
    this.obsolete += symbols.length + 1;
    // Most snapshots are append-only. Compact a heavily edited one instead
    // of retaining the numeric postings of every revision indefinitely.
    if (this.obsolete > Math.max(8192, this.count / 3)) {
      const current = new BindingSymbols(this.order);
      for (const other of this.files) if (other) current.add(other);
      current.changedOrder = true;
      return current;
    }
    return this;
  }

  private read(n: number, row: number) {
    const cached = this.last;
    if (cached?.file === n && row >= cached.start && row < cached.start + cached.rows.length) return cached.rows[row - cached.start];
    const file = this.files[n]!, start = row - row % workerSymbolPageSize;
    const page = readSymbolPage(file, start);
    this.last = { file: n, start, rows: page ?? file.symbols.slice(start, start + workerSymbolPageSize) };
    return this.last.rows[row - start];
  }

  symbol(id: string) {
    let found: SymbolRecord | undefined;
    this.ids.matches(hash(id), Kind.All, (n, i) => {
      if (found || !this.files[n]) return;
      const symbol = this.read(n, i);
      if (symbol.id === id) found = symbol;
    });
    return found;
  }
  *records() {
    for (const [n, file] of this.files.entries()) {
      if (!file) continue;
      const rows = file.symbols;
      if (this.duplicates.has(n)) yield* new Map(rows.map(s => [s.id, s])).values();
      else yield* rows;
    }
  }
  functionIdentifiers() { return new Set(this.functions.keys()); }
  mayHaveVariable(name: string) {
    // A hash collision just sends the caller through normal name resolution.
    let possible = false;
    this.names.matches(hash(name), Kind.Variable, n => { if (this.files[n]) possible = true; });
    return possible;
  }
  named(name: string, kind = Kind.All, eligible?: (n: number) => boolean) {
    const matches: SymbolRecord[] = [];
    this.names.matches(hash(name), kind, (n, i) => {
      if (!this.files[n] || (eligible && !eligible(n))) return;
      const symbol = this.read(n, i);
      if (symbol.name === name) matches.push(symbol);
    });
    matches.reverse();
    if (this.changedOrder && matches.length > 1)
      matches.sort((a, b) => this.order.get(locationKey(a.location))! - this.order.get(locationKey(b.location))!);
    return matches;
  }
  typesNamed(name: string, declaration: string, root: string, visibility: () => Pick<Set<string>, 'has'>) {
    const key = declaration + '\0' + root + '\0' + name;
    const hit = this.types.get(key);
    if (hit) return hit;
    // A forward tag can be completed in a consuming unit. Include both the
    // declaration file and its lookup root, then apply lexical scope normally.
    let visible: Pick<Set<string>, 'has'> | undefined;
    const types = this.named(name, Kind.Type, n => {
      const file = fileKey(this.files[n]!);
      return file === declaration || this.foreignTypes.has(n) || (visible ??= visibility()).has(file);
    });
    if (this.typeCount + types.length > 8192 || this.types.size >= 4096) {
      this.types.clear(); this.typeCount = 0;
    }
    if (types.length <= 8192) {
      this.types.set(key, types); this.typeCount += types.length;
    }
    return types;
  }
  targetsNamed(name: string, includeMacros: boolean) {
    return this.named(name, includeMacros ? Kind.Target | Kind.Macro : Kind.Target);
  }
  declarationsNamed(name: string) { return this.named(name, Kind.Declaration); }
  inFile(name: string, key: string) {
    const n = this.numbers.get(key), matches: SymbolRecord[] = [];
    if (n !== undefined) this.locals.matches((hash(name) ^ Math.imul(n, 2654435761)) >>> 0, Kind.All, (file, i) => {
      if (file !== n) return;
      const symbol = this.read(file, i);
      if (symbol.name === name) matches.push(symbol);
    });
    return matches.reverse();
  }
  fields(id: string, name?: string, anonymous = false) {
    const matches: SymbolRecord[] = [];
    this.owners.matches(hash(id), Kind.All, (n, i) => {
      if (!this.files[n]) return;
      const symbol = this.read(n, i);
      if (anonymous ? symbol.anonymousMemberOf === id : symbol.memberOf === id && (name === undefined || symbol.name === name))
        matches.push(symbol);
    });
    matches.reverse();
    if (anonymous || name !== undefined) return matches;
    // Match the ordinary index's insertion-ordered groups for conditional fields.
    const groups = new Map<string, SymbolRecord[]>();
    for (const symbol of matches) {
      const rows = groups.get(symbol.name) ?? [];
      rows.push(symbol); groups.set(symbol.name, rows);
    }
    return [...groups.values()].flat();
  }
}
