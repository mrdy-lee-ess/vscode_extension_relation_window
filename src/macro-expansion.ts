import { AnalysisWorkBudget, defaultWorkLimits } from './analysis-budget';
import { MacroBranch, MacroDefinition } from './model';
import { CToken, identifier, tokenizeC } from './c-tokens';
import { combineBranches } from './preprocessor-branches';
import { maxSourceChars } from './source-encoding';

export interface MacroChoice { macro?: MacroDefinition; branches: MacroBranch[] }
export interface ExpansionVariant { tokens: CToken[]; changed: boolean; conditions: string[]; branches: MacroBranch[] }
const initializerLimit = 'Macro initializer expansion limit reached. Some calls remain unexpanded.';
export function fitsInitializer(variants: ExpansionVariant[]) {
  let chars = 0, count = 0;
  for (const part of variants) {
    count += part.tokens.length;
    for (const token of part.tokens) chars += token.text.length + 1;
    if (count > defaultWorkLimits.projectWork || chars > maxSourceChars) return false;
  }
  return true;
}
interface Arguments { values: CToken[][]; end: number }
export const macroMemoryLimit = 'Macro analysis memory budget reached; results may be incomplete. Narrow Include/Exclude scope.';
export function macroArguments(tokens: CToken[], open: number): Arguments | undefined {
  if (tokens[open]?.text !== '(') return undefined;
  const values: CToken[][] = [[]]; let depth = 0;
  for (let i = open + 1; i < tokens.length; i++) {
    const text = tokens[i].text;
    if (text === ')' && depth === 0) return { values, end: i + 1 };
    if (text === ',' && depth === 0) values.push([]);
    else { values.at(-1)!.push(tokens[i]); if (text === '(') depth++; if (text === ')') depth--; }
  }
  return undefined;
}

// Token data is plain JSON. Replacements share their locations and most of
// their expansion history, so compare shared objects before visiting fields.
function sameTokenData(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((item, i) => sameTokenData(item, b[i]));
  if (Array.isArray(b)) return false;
  const left = a as Record<string, unknown>, right = b as Record<string, unknown>;
  const keys = Object.keys(left), other = Object.keys(right);
  if (keys.length !== other.length || keys.some((key, i) => key !== other[i])) {
    // JSON omits undefined object properties. Preserve the prior comparison for
    // optional fields emitted by different macro substitution paths.
    return JSON.stringify(a) === JSON.stringify(b);
  }
  return keys.every(key => sameTokenData(left[key], right[key]));
}

function replacementForm(tokens: CToken[], valueSite = false) {
  const first = tokens[0]?.text;
  if (first && /^(?:do|if|for|while|switch|return|goto|break|continue)$/.test(first)) return 'statement';
  let parentheses = 0, braces = 0, braced = false, compound = true, terminated = false;
  for (let i = 0; i < tokens.length; i++) {
    const text = tokens[i].text;
    if (text === '(') parentheses++;
    else if (text === ')') { if (--parentheses < 0) return 'statement'; }
    else if (parentheses) continue; // A call argument or GNU statement expression can contain a block.
    else if (text === '{') {
      if (!braces && tokens[i - 1]?.text !== ')') compound = false;
      braces++; braced = true;
    }
    else if (text === '}') { if (--braces < 0) return 'statement'; }
    else if (text === ';') {
      if (braces || i + 1 < tokens.length) return 'statement';
      terminated = true;
    }
  }
  if (parentheses || braces) return 'statement';
  if (!braced) return terminated ? 'statement' : 'expression';
  if (first === '{') return 'initializer';
  // In a value expression each outer braced list must follow the type of a compound literal.
  if (compound && (first === '(' || valueSite)) {
    return terminated ? 'initializer' : 'expression';
  }
  return 'statement';
}

// Tokens, not regular-expression text replacement: #/## use unexpanded arguments.
export class MacroExpander {
  readonly issues = new Set<string>();
  private operations = 0;
  private scans = 0;
  private spelling?: '#' | '##';
  private templates?: WeakMap<MacroDefinition, { source: string; tokens: CToken[]; signature?: string }>;
  private template(macro: MacroDefinition) {
    this.templates ??= new WeakMap();
    let entry = this.templates.get(macro);
    if (!entry || entry.source !== macro.body) {
      entry = { source: macro.body, tokens: tokenizeC(macro.body, () => macro.location) };
      this.templates.set(macro, entry);
    }
    return entry;
  }
  keepSource = false;
  private initializer = false;
  constructor(private lookup: (name: string, offset: number) => MacroChoice[], private memoryPressure?: () => boolean, private shouldCancel?: () => boolean, private budget?: AnalysisWorkBudget, private scope = 'macros', private alternativeLimit = 32, private factor = false) {}
  // A table can contain thousands of independent macro invocations. Limit the
  // live replacement list per group, then parse the combined initializer once
  // so positional fields, designators and source offsets stay in order.
  expandInitializer(input: CToken[]): ExpansionVariant[] {
    this.initializer = true;
    const result = input.length >= 1024 && input[0].text === '{' && (!this.budget || this.budget.progressive)
      ? this.expandTable(input) : this.expand(input);
    // Include ordinary and fallback expansions in the parser's input bound.
    if (fitsInitializer(result)) return result;
    this.issues.add(initializerLimit);
    return [{tokens:input, changed:false, conditions:[], branches:[]}];
  }
  private expandTable(input: CToken[]): ExpansionVariant[] {
    type Group = ExpansionVariant & { chars: number };
    let variants: Group[] = [{ tokens: [], changed: false, conditions: [], branches: [], chars: 0 }];
    let start = 0, depth = 0, scans = 0;
    const incomplete = (issue: string): ExpansionVariant[] => {
      this.issues.add(issue);
      return [{ tokens: input, changed: false, conditions: [], branches: [] }];
    };
    for (let i = 0; i < input.length; i++) {
      if (input[i].text === '(') depth++;
      if (input[i].text === ')') depth--;
      if (i + 1 < input.length && (depth || input[i].text !== ',' || i - start < 32)) continue;
      const segment = input.slice(start, i + 1);
      const next: Group[] = [];
      let emitted = 0, characters = 0;
      for (const prefix of variants) {
        const worker = new MacroExpander(this.lookup, this.memoryPressure, this.shouldCancel, this.budget,
          this.scope + ':group:' + start, this.alternativeLimit, this.factor);
        worker.initializer = true;
        worker.templates = this.templates ??= new WeakMap();
        if (segment.length > 40_000) return this.expand(input);
        const parts = worker.scan(segment, 0, prefix.branches, input[start - 1]?.text);
        scans += worker.scans;
        if (worker.issues.has(macroMemoryLimit) || this.memoryPressure?.()) return incomplete(macroMemoryLimit);
        if (this.shouldCancel?.()) return incomplete('Macro analysis cancelled; call relationships may be incomplete.');
        if (next.length + parts.length > this.alternativeLimit || worker.issues.size || !parts.length) return this.expand(input);
        for (const part of parts) {
          // A replacement can introduce an opening parenthesis. In that case
          // a source comma might belong to a call spanning this boundary.
          const chars = part.tokens.reduce((n, token) => n + token.text.length + 1, prefix.chars);
          characters += chars;
          emitted += prefix.tokens.length + part.tokens.length;
          if (scans > defaultWorkLimits.projectWork || emitted > defaultWorkLimits.projectWork || characters > maxSourceChars)
            return incomplete(initializerLimit);
          let balance = 0;
          const tokens = parts.length === 1 ? prefix.tokens : prefix.tokens.slice();
          for (const { text, space, location } of part.tokens) {
            if (text === '(') balance++;
            if (text === ')' && --balance < 0) return this.expand(input);
            // The initializer parser consumes only spelling and location.
            tokens.push({ text, space, location });
          }
          if (balance) return this.expand(input);
          next.push({ tokens, chars, changed: prefix.changed || part.changed, branches: part.branches,
            conditions: [...new Set([...prefix.conditions, ...part.conditions])] });
        }
      }
      variants = next;
      start = i + 1;
    }
    return variants;
  }
  expand(input: CToken[], nesting = 0, branches: MacroBranch[] = []): ExpansionVariant[] {
    if (!nesting) this.templates = undefined;
    if (this.shouldCancel?.()) { this.issues.add('Macro analysis cancelled; call relationships may be incomplete.'); return [{ tokens: input, changed: false, conditions: [], branches }]; }
    if (this.memoryPressure?.()) {
      this.issues.add(macroMemoryLimit); return [{ tokens: input, changed: false, conditions: [], branches }];
    }
    if (nesting >= 32 || input.length > 40_000) {
      this.issues.add(nesting >= 32 ? 'Macro expansion limit: 32 nested expansions' : 'Macro expansion limit: 40,000 tokens');
      return [{ tokens: input.map(token => ({ ...token, unexpanded: true })), changed: false, conditions: [], branches }];
    }
    // No macro invocation spans a semicolon outside parentheses. Bound
    // intermediate replacements independently, then parse the joined C once.
    if (!nesting && !this.initializer && this.factor && input.length >= 256) {
      let start = 0, depth = 0;
      const output: ExpansionVariant = { tokens: [], changed:false, conditions:[], branches:[] };
      for (let i = 0; i < input.length; i++) {
        if (!input[i].directive) {
          if (input[i].text === '(') depth++;
          if (input[i].text === ')') depth--;
        }
        if (i + 1 < input.length && (depth || input[i].text !== ';' || i - start < 8)) continue;
        const segment = input.slice(start, i + 1);
        const worker = new MacroExpander(this.lookup, this.memoryPressure, this.shouldCancel, this.budget, this.scope, this.alternativeLimit, this.factor);
        worker.templates = this.templates ??= new WeakMap();
        const [part, extra] = worker.scan(segment, 0, []);
        if (extra || !part) return this.scan(input, nesting, branches);
        this.keepSource ||= worker.keepSource;
        worker.issues.forEach(issue => this.issues.add(issue));
        output.changed ||= part.changed;
        output.conditions = [...new Set([...output.conditions, ...part.conditions])];
        for (const token of part.tokens) output.tokens.push(token);
        start = i + 1;
      }
      return [output];
    }
    return this.scan(input, nesting, branches);
  }
  private scan(input: CToken[], nesting: number, branches: MacroBranch[], preceding?: string): ExpansionVariant[] {
    const pending = [{ tokens: [...input], changed: false, conditions: branches.map(branch => branch.condition), branches, index: 0 }];
    const output: ExpansionVariant[] = [];
    while (pending.length && output.length < this.alternativeLimit) {
      const variant = pending.pop()!;
      let branched = false;
      while (variant.index < variant.tokens.length) {
        const current = variant.tokens[variant.index];
        const passive = this.factor && (current.directive || !identifier.test(current.text) || current.hidden?.includes(current.text));
        const cost = passive && this.budget?.progressive
          ? this.budget.consumeProject() : this.budget?.consume(this.scope, 1, 'macros');
        if (cost && cost !== 'ok') {
          this.issues.add('Macro analysis work limit reached; some calls remain unexpanded');
          variant.tokens = variant.tokens.map(token => ({ ...token, unexpanded: true })); break;
        }
        this.scans++;
        if (!passive) this.operations++;
        if (this.operations > 80_000 || variant.tokens.length > 40_000) {
          this.issues.add(variant.tokens.length > 40_000 ? 'Macro expansion limit: 40,000 tokens' :
            'Macro expansion work limit reached (80,000 operations)');
          variant.tokens = variant.tokens.map((token, i) => i >= variant.index ? { ...token, unexpanded: true } : token); break;
        }
        if ((this.scans & 255) === 0 && this.shouldCancel?.()) {
          this.issues.add('Macro analysis cancelled; call relationships may be incomplete.'); return [{ tokens: input, changed: false, conditions: [], branches }];
        }
        if ((this.scans & 255) === 0 && this.memoryPressure?.()) {
          this.issues.add(macroMemoryLimit); return [{ tokens: input, changed: false, conditions: [], branches }];
        }
        const token = variant.tokens[variant.index];
        if (token.directive || !identifier.test(token.text) || token.hidden?.includes(token.text)) { variant.index++; continue; }
        let choices = this.lookup(token.text, token.location.start);
        // Rescanning a pasted name (or a returned callee) must respect the
        // branch that selected it, before equivalent bodies are collapsed.
        if (this.factor && choices.length > 1 && variant.branches.length) {
          choices = choices.filter(choice => combineBranches(variant.branches, choice.branches));
          if (!choices.length) { branched = true; break; }
        }
        if (choices.length > 1 && (this.factor || choices.some(c => c.branches[0]?.key.startsWith('joined:')))) {
          if (!choices.some(c => c.macro && (!c.macro.parameters || variant.tokens[variant.index + 1]?.text === '('))) { variant.index++; continue; }
          const distinct = new Map<string, MacroChoice>();
          let hasInitializer = false;
          for (const choice of choices) {
            const m = choice.macro;
            let key = '';
            if (m && (!m.parameters || variant.tokens[variant.index + 1]?.text === '(') && m.body.trim() !== m.name) {
              const template = this.template(m);
              key = template.signature ??= JSON.stringify([template.tokens.map(t => t.text), m.parameters, m.variadic]);
              if (!hasInitializer && template.tokens[0]?.text === '{') hasInitializer = replacementForm(template.tokens) === 'initializer';
            }
            if (!distinct.has(key)) distinct.set(key, choice);
          }
          // Preserve correlated ## operands and repeated calls of a returned
          // name. Equivalent spellings can share the same replacement.
          const invocation = macroArguments(variant.tokens, variant.index + 1);
          const called = invocation && variant.tokens[invocation.end]?.text === '(';
          if (distinct.size === 1 || this.spelling !== '##' && !called) {
            // Exact aggregate variants can reuse the same definition on later
            // uses. A representative of several choices cannot constrain them.
            const keepBranches = hasInitializer && distinct.size === choices.length && !distinct.has('');
            // An absent definition keeps the original flow as an alternative.
            // An initializer needs the original operand at this position only.
            if (!this.initializer && distinct.size > 1 && distinct.has('')) { this.keepSource = true; distinct.delete(''); }
            choices = [...distinct.values()];
            if (!keepBranches) choices = choices.map(c => ({...c,branches:[]}));
            if (choices.length === 1 && !choices[0].macro) { variant.index++; continue; }
          }
        }
        if (!choices.length) { variant.index++; continue; }
        const options: typeof pending = [];
        for (const choice of choices) {
          const selected = combineBranches(variant.branches, choice.branches);
          if (!selected) continue;
          const macro = choice.macro;
          const conditions = [...new Set([...variant.conditions, ...selected.map(branch => branch.condition)])];
          const args = macro?.parameters ? macroArguments(variant.tokens, variant.index + 1) : undefined;
          if (!macro || (macro.parameters && !args)) {
            const tokens = choices.length === 1 ? variant.tokens : [...variant.tokens]; tokens[variant.index] = { ...token, hidden: [...(token.hidden ?? []), token.text] };
            options.push({ ...variant, tokens, branches: selected, conditions, index: variant.index + 1 }); continue;
          }
          const values = args?.values ?? [];
          if (macro.parameters?.length === 0 && values.length === 1 && values[0].length === 0) values.length = 0;
          if (macro.parameters && (values.length < macro.parameters.length || (!macro.variadic && values.length !== macro.parameters.length))) {
            this.issues.add(`Macro ${macro.name}: argument count does not match`);
            const tokens = choices.length === 1 ? variant.tokens : [...variant.tokens]; tokens[variant.index] = { ...token, unexpanded: true, hidden: [...(token.hidden ?? []), token.text] };
            options.push({ ...variant, tokens, branches: selected, conditions, index: variant.index + 1 }); continue;
          }
          if ((token.chain?.length ?? 0) >= 32) {
            this.issues.add('Macro expansion limit: 32 nested expansions');
            const tokens = choices.length === 1 ? variant.tokens : [...variant.tokens]; tokens[variant.index] = { ...token, unexpanded: true, hidden: [...(token.hidden ?? []), token.text] };
            options.push({ ...variant, tokens, branches: selected, conditions, index: variant.index + 1 }); continue;
          }
          const replacements = this.substitute(macro, values, token, nesting, selected);
          for (const replacement of replacements) {
            const end = args?.end ?? variant.index + 1;
            // A forwarded macro can turn into a statement only after the outer
            // alternatives already became conditional-expression operands.
            if (variant.tokens[variant.index - 1]?.choiceOperand && variant.tokens[end]?.text === ')' &&
              replacementForm(replacement.tokens) === 'statement') {
              replacement.tokens = [{ ...token, text: '(' }, { ...token, text: '{' }, ...replacement.tokens,
                { ...token, text: ';' }, { ...token, text: '}' }, { ...token, text: ')' }];
            }
            let tokens = variant.tokens;
            if (choices.length === 1 && replacements.length === 1 && replacement.tokens.length < 8192) {
              // Each pending variant owns its token array. Bound the variadic
              // splice arguments for macros with very large replacements.
              tokens.splice(variant.index, end - variant.index, ...replacement.tokens);
            } else tokens = [...tokens.slice(0, variant.index), ...replacement.tokens, ...tokens.slice(end)];
            options.push({ tokens,
              index: variant.index, changed: true, branches: replacement.branches, conditions: [...new Set([...conditions, ...macro.conditions, ...replacement.conditions])] });
          }
        }
        if (!this.spelling && options.length > 1 && (this.factor || choices.some(c => c.branches[0]?.key.startsWith('joined:')))) {
          const end = macroArguments(variant.tokens, variant.index + 1)?.end ?? variant.index + 1;
          const parts = options.map(o => o.tokens.slice(variant.index, o.tokens.length - (variant.tokens.length - end)));
          const type = /^(?:const|volatile|static|inline|unsigned|signed|long|short|char|int|_Bool|void|struct|enum|union|__asm|__inline|__attribute__)$/;
          const mark = (text: string): CToken => ({...token, text});
          // Factor independent replacements as choices in the flow IR.
          // Preserve raw argument spellings through nested # and ##.
          const joined: CToken[] = [];
          const before = variant.tokens[variant.index - 1]?.text ?? preceding;
          const valueSite = !before ? end === variant.tokens.length : before === 'return' || before === 'case' ||
            ['(', '[', ',', '?', ':'].includes(before) || /^[-+*/%&|^<>!=~]+$/.test(before);
          const forms = parts.map(part => replacementForm(part, valueSite));
          const initializer = forms.includes('initializer');
          const statementSite = variant.tokens[end]?.text === ';' && ['{', ';', '}'].includes(before);
          if (parts.some(part => part.length && type.test(part[0].text)) &&
            parts.every(part => part.every(t => identifier.test(t.text)))) {
            // Declaration specifiers do not introduce any calls.
            joined.push(...parts.find(part => part.length && type.test(part[0].text))!);
          } else if (initializer ? statementSite : forms.includes('statement')) {
            for (const [i, part] of parts.entries()) {
              if (i) joined.push(mark('else'));
              if (i + 1 < parts.length) joined.push(mark('if'), mark('('), mark('0'), mark(')'));
              joined.push(mark('{'), ...part, mark(';'), mark('}'));
            }
          // A following call needs each generated callee name for rescan.
          } else if (!initializer && variant.tokens[end]?.text !== '(' && !['.', '->'].includes(variant.tokens[variant.index - 1]?.text)) {
            joined.push(mark('('));
            for (const [i, part] of parts.entries()) {
              if (i) joined.push(mark(':'));
              if (i + 1 < parts.length) joined.push(mark('0'), mark('?'));
              joined.push({ ...mark('('), choiceOperand: true }, ...part.length ? part : [mark('0')], mark(')'));
            }
            joined.push(mark(')'));
          }
          if (joined.length) {
            variant.tokens.splice(variant.index, end - variant.index, ...joined);
            variant.changed = true;
            variant.conditions = [...new Set([...variant.conditions, 'Possible definitions of ' + token.text])];
            continue;
          }
        }
        if (options.length > 1) {
          const seen = new Map<string, CToken[][]>();
          for (let n = 0; n < options.length;) {
            const option = options[n], key = JSON.stringify([option.branches.map(branch => [branch.key, branch.value]).sort(), option.index]), previous = seen.get(key);
            if (!previous) { seen.set(key, [option.tokens]); n++; continue; }
            // Replacements share the unchanged prefix and tail. Compare full
            // origins only for tokens that are not the same immutable object.
            const duplicate = previous.some(tokens => tokens.length === option.tokens.length &&
              tokens.every((token, i) => sameTokenData(token, option.tokens[i])));
            if (duplicate) options.splice(n, 1); else { previous.push(option.tokens); n++; }
          }
        }
        if (options.length === 1) Object.assign(variant, options[0]);
        else {
          const room = this.alternativeLimit - output.length - pending.length;
          pending.push(...options.slice(0, Math.max(0, room)));
          if (options.length > room) this.issues.add(`Macro expansion alternative limit: ${this.alternativeLimit} candidates`);
          branched = true; break;
        }
      }
      if (!branched) output.push(variant);
    }
    return output;
  }

  // Follow the actual argument through forwarding macros. A paste on a
  // different formal must not multiply the variants of ordinary arguments.
  private forwardedSpelling(body: CToken[], name: string, offset: number) {
    let spelling = this.spelling;
    const pending = [{ body, name }], seen = new Map<MacroDefinition, Set<string>>();
    let work = 0;
    for (const current of pending) {
      const tokens = current.body;
      // Bound speculative lookahead. Keep exact operands if the proof is
      // too large and let the ordinary expansion limits govern the result.
      if ((work += tokens.length) > 40_000 || this.shouldCancel?.()) return '##';
      for (const [i, token] of tokens.entries()) {
        if (token.text === current.name) {
          if (tokens[i - 1]?.text === '##' || tokens[i + 1]?.text === '##') return '##';
          if (tokens[i - 1]?.text === '#') spelling = '#';
        }
        if (tokens[i + 1]?.text !== '(' || !identifier.test(token.text)) continue;
        let args: Arguments | undefined;
        const aliases = new Set([token.text]);
        for (const callee of aliases) for (const { macro } of this.lookup(callee, offset)) {
          if (!macro) continue;
          if (++work > 40_000 || this.shouldCancel?.()) return '##';
          if (!macro.parameters) {
            const alias = macro.body.trim();
            if (identifier.test(alias)) aliases.add(alias);
            continue;
          }
          // Nested calls have overlapping argument lists. Charge the entire
          // scanned span even when the eventual expansion discards the input.
          args ??= macroArguments(tokens, i + 1);
          if (!args || (work += args.end - i) > 40_000) return '##';
          for (const [n, arg] of args.values.entries()) {
            const formal = macro.parameters[n] ?? macro.variadic;
            if (!formal || !arg.some(part => part.text === current.name)) continue;
            const visited = seen.get(macro) ?? new Set<string>();
            if (visited.has(formal)) continue;
            visited.add(formal); seen.set(macro, visited);
            pending.push({ body: this.template(macro).tokens, name: formal });
          }
        }
      }
    }
    return spelling;
  }

  private substitute(macro: MacroDefinition, values: CToken[][], invocation: CToken, nesting: number, branches: MacroBranch[]): ExpansionVariant[] {
    const raw = new Map<string, CToken[]>();
    macro.parameters?.forEach((name, i) => raw.set(name, values[i] ?? []));
    if (macro.variadic) {
      const rest = values.slice(macro.parameters!.length);
      raw.set(macro.variadic, rest.flatMap((value, i) => i ? [{ ...invocation, text: ',' }, ...value] : value));
    }
    let body = this.template(macro).tokens;
    // C23 __VA_OPT__ and the common GNU comma-swallowing spelling.
    if (macro.variadic) {
      const nonempty = !!raw.get(macro.variadic)?.length;
      const replaced: CToken[] = [];
      for (let i = 0; i < body.length; i++) {
        if (body[i].text === '__VA_OPT__') {
          const args = macroArguments(body, i + 1);
          if (args) { if (nonempty) replaced.push(...args.values.flatMap((v, n) => n ? [{ ...invocation, text: ',' }, ...v] : v)); i = args.end - 1; continue; }
        }
        if (body[i].text === ',' && body[i + 1]?.text === '##' && body[i + 2]?.text === macro.variadic) {
          if (nonempty) replaced.push(body[i], body[i + 2]); i += 2; continue;
        }
        replaced.push(body[i]);
      }
      body = replaced;
    }
    let variants = [{ args: new Map<string, CToken[]>(), conditions: branches.map(branch => branch.condition), branches }];
    for (const [name, tokens] of raw) {
      const used = body.some((token, i) => token.text === name && body[i - 1]?.text !== '#' && body[i - 1]?.text !== '##' && body[i + 1]?.text !== '##');
      const next: typeof variants = [];
      const previous = this.spelling;
      if (this.factor && used && previous !== '##') this.spelling = this.forwardedSpelling(body, name, invocation.location.start);
      for (const variant of variants) for (const choice of used ? this.expand(tokens, nesting + 1, variant.branches) : [{ tokens, conditions: [], changed: false, branches: variant.branches }]) {
        if (next.length >= this.alternativeLimit) { this.issues.add(`Macro argument alternative limit: ${this.alternativeLimit} candidates`); break; }
        next.push({ args: new Map(variant.args).set(name, choice.tokens), conditions: [...variant.conditions, ...choice.conditions], branches: choice.branches });
      }
      this.spelling = previous;
      variants = next;
    }
    return variants.map(variant => {
      const result: CToken[] = [];
      for (let i = 0; i < body.length; i++) {
        const token = body[i];
        if (token.text === '#' && raw.has(body[i + 1]?.text)) {
          const argument = raw.get(body[++i].text)!;
          const text = argument.map((part, n) => (n && part.space ? ' ' : '') + part.text).join('');
          result.push({ ...invocation, text: JSON.stringify(text) }); continue;
        }
        const argument = raw.get(token.text);
        if (argument) {
          const pasted = body[i - 1]?.text === '##' || body[i + 1]?.text === '##';
          const parts = pasted ? argument : variant.args.get(token.text)!;
          result.push(...(parts.length ? parts : [{ ...invocation, text: '' }]));
        } else result.push({ ...token, location: invocation.location });
      }
      for (let i = 0; i < result.length; i++) if (result[i].text === '##') {
        const left = result[i - 1], right = result[i + 1];
        if (!left || !right) { this.issues.add(`Macro ${macro.name}: invalid token paste`); continue; }
        const text = left.text + right.text;
        const pasted = tokenizeC(text, () => invocation.location);
        if (text && (pasted.length !== 1 || pasted[0].text !== text)) this.issues.add(`Macro ${macro.name}: invalid token paste ${text}`);
        result.splice(i - 1, 3, { ...invocation, text, pasted: true }); i -= 1;
      }
      return { tokens: result.filter(t => t.text !== '').map(token => ({ ...token,
        invocation: invocation.invocation ?? invocation.location,
        hidden: [...new Set([...(token.hidden ?? []), ...(invocation.hidden ?? []), macro.name])],
        chain: [...(invocation.chain ?? []), { name: macro.name, location: macro.location }, ...(token.chain ?? [])]
          .filter((frame, i, chain) => chain.findIndex(f => f === frame || (f.name === frame.name && f.location.uri === frame.location.uri && f.location.start === frame.location.start)) === i) })),
        changed: true, conditions: variant.conditions, branches: variant.branches };
    });
  }
}
