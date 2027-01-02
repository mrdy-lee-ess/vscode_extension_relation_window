import { fingerprintBuildInput, type CompileUnitContext } from './build-context';
import { navigationPreview, PreviewTrees } from './navigation-preview';
import { mayHaveCalls, reviseAnalysis } from './worker-references';
import { appendCallbackDiagnostic } from './callback-diagnostics';
import { AnalysisWorkBudget } from './analysis-budget';
import { Parser, Language, Node } from 'web-tree-sitter';
import { CallbackAnalysisOptions, CallbackProgress } from './model';
import { Access, FileAnalysis, FlowExpression, Location, ReferenceRecord, SymbolRecord, fileKey, locationKey } from './model';
import { contextualizeFacts } from './build-analysis';
import { aggregateId, declaredType, declarator, initializerMember, isNamespaceBlock, typedExpression } from './type-info';
import { bindIncludedFunctionTypes, bindMacroReferences, clearMacroCache, deriveMacroCalls, environment, includedSignatures } from './project-analysis';
import { flowFacts } from './flow-parser';
import { markWrittenRoles } from './flow-program-index';
import { callTarget, genericSelection, parameterBounds, sizeofBounds } from './evaluated-expressions';
import { clearPointerCache, inferPointerCalls } from './pointer-targets';
import { suggestPartialCallbacks } from './partial-callbacks';
import { suggestExplicitCallbacks } from './explicit-callbacks';
import { suggestQueueCallbacks } from './queue-callbacks';
import { locationIn, maskMacroComments, tokenizeC } from './c-tokens';
import { hasNonGuardCondition } from './preprocessor-branches';
import { initializerPreprocessor, InitializerRecovery, recoverListDefinitions, undefName } from './initializer-preprocessor';
import { splitStatement, hasUnsupportedSyntax, literalCondition, inactiveSplitHeaders, normalizeGuardedBraces } from './split-statements';
import { RelationIndex } from './relations';
import { expandSignatures, Signature, signatureSource } from './signature-macros';
import { FunctionArguments } from './function-arguments';

function guardIdentifier(node: Node) {
  if (node.type === 'preproc_ifdef' && node.child(0)?.type === '#ifndef') return node.childForFieldName('name')?.text;
  if (node.type !== 'preproc_if') return;
  let condition = node.childForFieldName('condition');
  if (condition?.hasError) return;
  while (condition?.type === 'parenthesized_expression') condition = condition.namedChild(0);
  if (condition?.type !== 'unary_expression' || condition.childForFieldName('operator')?.type !== '!') return;
  let argument = condition.childForFieldName('argument');
  while (argument?.type === 'parenthesized_expression') argument = argument.namedChild(0);
  if (argument?.type === 'preproc_defined') return argument.namedChildren.find(child => child.type === 'identifier')?.text;
}

export async function createAnalyzer(runtime: string, grammar: string) {
  await Parser.init({ locateFile: () => runtime });
  const parser = new Parser();
  parser.setLanguage(await Language.load(grammar));
  const previews = new PreviewTrees();
  // A paged raw file can outlive its in-memory source. Keep only its input fingerprint.
  const reusable = new WeakMap<FileAnalysis, string>();
  function parseSource(text: string, recovery?: InitializerRecovery, skipInactive = true, uri?: string) {
    let tree = (uri && previews.take(uri, text)) || parser.parse(text);
    // A wrapped primitive field can parse as an anonymous type with no error.
    if (!tree || (!tree.rootNode.hasError && !text.includes('PACK_STRUCT_F'))) return tree;
    const guarded = normalizeGuardedBraces(text);
    if (guarded !== text) {
      const recovered = parser.parse(guarded);
      if (recovered) { tree.delete(); tree = recovered; text = guarded; }
    }
    const definitions = recovery && recoverListDefinitions(parser, text);
    if (definitions) {
      const recovered = parser.parse(definitions.masked);
      if (recovered) {
        tree.delete(); tree = recovered; text = definitions.masked;
        recovery.definitions = { tree: definitions.tree, nodes: definitions.nodes };
      } else definitions.tree.delete();
    }
    const splitInactive: {start: number; end: number}[] = [];
    const attributes: { start: number; end: number }[] = [];
    // A malformed expanded expression often contains none of the spellings
    // that this recovery pass can normalize.
    const inspect = recovery && skipInactive && text.includes('#') ||
      /__attribute|__I|__O|INLINE|ATTRIBUTE_UNUSED|PRIVILEGED_FUNCTION|FREERTOS_SYSTEM_CALL|PACK_STRUCT_F/.test(text);
    // Keep explicit local redefinitions for normal preprocessor analysis.
    const redefined = new Set(Array.from(text.matchAll(/^[ \t]*#[ \t]*(?:define|undef)[ \t]+(PRIVILEGED_FUNCTION|FREERTOS_SYSTEM_CALL|PACK_STRUCT_F(?:IELD|LD_[8S]))\b/gm), m => m[1]));
    const pending = inspect ? [tree.rootNode] : [];
    const directives: { start: number; end: number }[] = [];
    while (pending.length) {
      const node = pending.pop()!;
      if (['preproc_def', 'preproc_function_def', 'preproc_include', 'preproc_call'].includes(node.type)) directives.push({ start: node.startIndex, end: node.endIndex });
      if (recovery && skipInactive && node.hasError && (node.type === 'preproc_if' || node.type === 'preproc_ifdef'))
        splitInactive.push(...inactiveSplitHeaders(node));
      // Recover placement unsupported by this grammar, using only attribute
      // groups it parsed without errors. Malformed groups remain diagnostics.
      if (node.type === 'attribute_specifier' && !node.hasError && /^__attribute__?\s*\(/.test(node.text))
        attributes.push({ start: node.startIndex, end: node.endIndex });
      else if (node.type === 'identifier' && /^(?:PRIVILEGED_FUNCTION|FREERTOS_SYSTEM_CALL)$/.test(node.text) &&
          node.parent?.type === 'function_declarator' && node.parent.lastNamedChild?.id === node.id &&
          node.parent.childForFieldName('parameters') && !redefined.has(node.text)) {
        // FreeRTOS places the section annotation after the parameter list.
        attributes.push({ start: node.startIndex, end: node.endIndex });
      }
      else if (node.type === 'macro_type_specifier' && node.parent?.type === 'field_declaration') {
        // lwIP wraps an entire field declaration. Reparse its contents at
        // the original offsets so array dimensions and member links survive.
        const name = node.childForFieldName('name'), open = name?.nextSibling, close = node.lastChild;
        if (name && /^PACK_STRUCT_F(?:IELD|LD_[8S])$/.test(name.text) && !redefined.has(name.text) &&
            open?.type === '(' && close?.type === ')' && !close.isMissing) {
          attributes.push({ start: node.startIndex, end: open.endIndex }, { start: close.startIndex, end: close.endIndex });
        }
        pending.push(...node.namedChildren);
      }
      else if (node.type === 'init_declarator' && node.childForFieldName('declarator')?.text === 'ATTRIBUTE_UNUSED') {
        let previous = node.previousNamedSibling;
        while (previous?.type === 'comment') previous = previous.previousNamedSibling;
        if (previous?.type === 'ERROR' && previous.lastNamedChild?.type === 'array_declarator') {
          const annotation = node.childForFieldName('declarator')!;
          attributes.push({ start: annotation.startIndex, end: annotation.endIndex });
        }
        pending.push(...node.namedChildren);
      }
      else if (node.type === 'type_identifier' && /^(?:__IO|__I|__O|INLINE)$/.test(node.text) &&
        node.parent?.hasError && node.parent.childForFieldName('type')?.id === node.id &&
        ['field_declaration', 'declaration', 'function_definition', 'parameter_declaration'].includes(node.parent.type))
        attributes.push({ start: node.startIndex, end: node.endIndex });
      else if (!['preproc_def', 'preproc_function_def', 'preproc_include', 'preproc_call'].includes(node.type)) pending.push(...node.namedChildren);
    }
    // This placement is parsed as a bogus function, so no attribute node exists.
    if (text.includes('__attribute')) {
      const tokens = tokenizeC(text, locationIn(text, ''));
      for (let i = 1; i < tokens.length; i++) {
        if (!/^__attribute__?$/.test(tokens[i].text) || !['struct', 'union', 'enum'].includes(tokens[i - 1].text) || tokens[i + 1]?.text !== '(') continue;
        let depth = 0, end = i + 1;
        for (; end < tokens.length; end++) {
          if (tokens[end].text === '(') depth++;
          if (tokens[end].text === ')' && --depth === 0) break;
        }
        if (end === tokens.length) continue;
        const start = tokens[i].location.start, stop = tokens[end].location.end;
        if (directives.some(range => start >= range.start && start < range.end)) continue;
        const probe = parser.parse(`void ${text.slice(start, stop)} __attribute_probe(void);`);
        if (probe && !probe.rootNode.hasError) attributes.push({ start, end: stop });
        probe?.delete(); i = end;
      }
    }
    const initializers = initializerPreprocessor(tree.rootNode, text, skipInactive, condition => {
      const probe = parser.parse(`#if ${condition}\nint __conditional_probe;\n#endif`);
      const valid = !!probe && !probe.rootNode.hasError;
      probe?.delete(); return valid;
    }, definitions?.nodes);
    initializers.inactive.push(...splitInactive);
    if (recovery) Object.assign(recovery, initializers);
    attributes.push(...initializers.directives, ...initializers.inactive);
    if (!attributes.length) return tree;
    attributes.sort((a, b) => a.start - b.start);
    let normalized = '', cursor = 0;
    for (const range of attributes) {
      if (range.start < cursor) continue;
      const masked = text.slice(range.start, range.end).replace(/[^\r\n]/g, ' ');
      normalized += text.slice(cursor, range.start) + (initializers.separators.includes(range.start) ? ',' + masked.slice(1) : masked);
      cursor = range.end;
    }
    normalized += text.slice(cursor);
    const recovered = parser.parse(normalized);
    if (!recovered) return tree;
    tree.delete(); return recovered;
  }
  const statusCache = new WeakMap<FileAnalysis, FileAnalysis>();
  const registrationSources = new WeakMap<FileAnalysis, FileAnalysis>();
  const registrations = new WeakMap<object, { inputs: FileAnalysis[]; basic: FileAnalysis[] }>();
  const resolveSignatures = includedSignatures((file, lookup): FileAnalysis => {
    const expanded = expandSignatures(parser, file.text, lookup);
    return expanded.length ? analyzer.analyze(file.uri, file.text, file.pendingSignatures!.skipInactive, file.analysisPolicy, undefined, expanded) : file;
  });
  const analyzer = {
    preview(uri: string, text: string, unit?: CompileUnitContext, skipInactive = true) {
      return navigationPreview(parser, uri, text, unit, skipInactive, previews);
    },
    clearPreviews() { previews.clear(); },
    analyze(uri: string, text: string, skipInactive = true, policy?: import('./model').FileAnalysisPolicy, context?: FileAnalysis['context'], signatures?: Signature[],
      rememberHeader?: (syntax: FileAnalysis) => void, sourceFacts?: FileAnalysis): FileAnalysis {
    // A build still gets its own macro timeline, locations and symbol IDs.
    if (sourceFacts && context && skipInactive && !signatures && sourceFacts.uri === uri &&
        context.prepared.maskedText === text && !context.prepared.inactive.length &&
        reusable.get(sourceFacts) === fingerprintBuildInput([uri, text, policy])) {
      const syntax = { ...sourceFacts, expandMacros: policy?.expandMacros, inactive: sourceFacts.inactive ?? [] };
      rememberHeader?.(syntax);
      return contextualizeFacts(syntax, context);
    }
    const recovery: InitializerRecovery = { directives: [], inactive: [], contexts: [], separators: [] };
    const source = skipInactive && context ? context.prepared.maskedText : text;
    const mapped = signatures && signatureSource(source, signatures);
    const byStart = signatures && new Map(signatures.map(s => [s.start, s]));
    const input = mapped?.code ?? source;
    const normalized = maskMacroComments(input);
    const original = (mapped || normalized !== input) && locationIn(text, uri);
    const range = mapped?.range ?? ((start: number, end: number) => ({ start, end }));
    const tree = parseSource(normalized, recovery, skipInactive, uri);
    if (!tree) throw new Error('C parser returned no tree');
    const file: FileAnalysis = { uri, text, analysisPolicy: policy, expandMacros: policy?.expandMacros, symbols: [], references: [], includes: [], issues: [] };
    const expandMacros = policy?.expandMacros !== false;
    if (expandMacros && recovery.directives.length) file.directives = recovery.directives.map(r => {
      const span = range(r.start, r.end);
      return recovery.separators.includes(r.start) ? { ...span, separator:true } : span;
    });
    if (recovery.inactive.length) file.inactive = recovery.inactive.map(r => range(r.start, r.end));
    if (context && skipInactive) file.inactive = [...(file.inactive ?? []), ...context.prepared.inactive];
    const nodes: Node[] = [];
    const conditions = new Map<number, string[]>();
    const branches = new Map<number, import('./model').MacroBranch[]>();
    const sharedContexts = new Map<number, {context: string[]; choices: import('./model').MacroBranch[]}>();
    const declarationNames = new Set<number>();
    const functionOwners = new Map<number, string>();
    const entryBounds = new Map<number, Node[]>();
    const typedefs = new Map<string, {symbol: SymbolRecord; callable?: SymbolRecord['signature']}[]>();
    const initializerOwners = new Map<number, string>();
    const aggregates = new Map<number, SymbolRecord>();
    const location = (node: Node): Location => {
      if (original) {
        const { start, end } = range(node.startIndex, node.endIndex);
        return original(start, end);
      }
      const start = node.startPosition, end = node.endPosition;
      return { uri, start: node.startIndex, end: node.endIndex, line: start.row, column: start.column, endLine: end.row, endColumn: end.column };
    };
    const startOf = (node: Node) => mapped ? location(node).start : node.startIndex;

    function conditionLabel(node: Node, expression = node.childForFieldName('condition') ?? node.childForFieldName('name')) {
      // Branch identity must include operands on all continued lines.
      const end = normalized.indexOf('\n', expression?.endIndex ?? node.startIndex);
      return normalized.slice(node.startIndex, end < 0 ? node.endIndex : end).replace(/\\\r?\n/g, '').trim();
    }

    // Tree-sitter searches from the root to find a parent. Share that lookup within this tree.
    const parents = new Map<number, Node | null>();
    function parentOf(node: Node) {
      const cached = parents.get(node.id);
      if (cached !== undefined) return cached;
      const parent = node.parent;
      parents.set(node.id, parent);
      return parent;
    }
    // Tree-sitter reads the type through WASM. Ancestor walks repeatedly visit
    // the same immutable wrappers while classifying declarations and references.
    function syntaxType(node: Node): string {
      const cached = node as Node & { analysisNodeType?: string };
      return cached.analysisNodeType ??= node.type;
    }
    function ancestor(node: Node, type: string): Node | null {
      for (let current = parentOf(node); current; current = parentOf(current)) if (syntaxType(current) === type) return current;
      return null;
    }
    function access(node: Node): Access | undefined {
      for (let parent = parentOf(node); parent; parent = parentOf(parent)) {
        const type = syntaxType(parent);
        if (type === 'alignof_expression') return undefined;
        if (type === 'generic_expression') {
          const selected = genericSelection(parent);
          if (!selected || node.startIndex < selected.startIndex || node.endIndex > selected.endIndex) return undefined;
        }
        if (type === 'sizeof_expression' && !sizeofBounds(parent).some(size =>
          size.startIndex <= node.startIndex && node.endIndex <= size.endIndex)) return undefined;
      }
      let expression = node;
      let parent = parentOf(expression);
      while (parent?.type === 'parenthesized_expression') {
        expression = parent;
        parent = parentOf(expression);
      }
      if (parent?.type === 'assignment_expression' && parent.childForFieldName('left')?.id === expression.id)
        return parent.childForFieldName('operator')?.text === '=' ? 'write' : 'readwrite';
      if (parent?.type === 'update_expression') return 'readwrite';
      if (parent?.type === 'pointer_expression' && parent.childForFieldName('operator')?.text === '&') return 'address';
      return 'read';
    }

    const directives: Node[] = [];
    let checkSignatures = false;
    function visit(node: Node, context: string[], choices: import('./model').MacroBranch[] = []) {
      if (node.type === 'comment') node = recovery.definitions?.nodes.get(node.startIndex) ?? node;
      const nodeType = node.type;
      if (nodeType === 'function_definition') {
        const declaration = node.childForFieldName('declarator');
        // The grammar can read "target(void) { ... }" as a type named
        // target and a parenthesized variable named void. Never own a body
        // until a real function declarator is available.
        if (declaration?.type === 'parenthesized_declarator' && !declarator(declaration).functionLike) {
          // Inside a function, EACH(item) { ... } can be an iterator macro.
          // Keep the block scope and attach its references to the outer function.
          const body = node.childForFieldName('body');
          if (body && ancestor(node, 'compound_statement')) {
            parents.set(body.id, parentOf(node));
            visit(body, context, choices);
            return;
          }
          checkSignatures = true;
          file.issues.push(`Line ${location(node).line + 1}: unsupported function signature`);
          return;
        }
      }
      if (nodeType === 'macro_type_specifier' || nodeType === 'ERROR' && !ancestor(node, 'compound_statement')) checkSignatures = true;
      if (!checkSignatures && nodeType === 'expression_statement') {
        const parent = parentOf(node)?.type;
        checkSignatures = parent === 'translation_unit' || !!parent?.startsWith('preproc_') && !ancestor(node, 'compound_statement');
      }
      const shared = sharedContexts.get(node.id);
      if (shared) { context = shared.context; choices = shared.choices; }
      const recovered = recovery.contexts.find(range => node.startIndex >= range.start && node.startIndex < range.end);
      nodes.push(node);
      conditions.set(node.id, recovered ? [...context, ...recovered.conditions] : context);
      if (['preproc_def', 'preproc_function_def', 'preproc_call', 'preproc_include'].includes(nodeType)) {
        if (nodeType === 'preproc_def' || nodeType === 'preproc_call') directives.push(node);
        const local = recovered?.choices.map(({start, value, condition}) => ({key: uri + ':' + range(start, start).start, value, condition}));
        branches.set(node.id, local?.length ? [...choices, ...local] : choices);
      }
      if (['preproc_if', 'preproc_elif', 'preproc_ifdef', 'preproc_elifdef'].includes(nodeType)) {
        const split = splitStatement(node, undefined);
        if (split?.embeddedEndif) for (const shared of [split.shared, split.sharedAlternative, ...split.trailing ?? []]) if (shared) sharedContexts.set(shared.id, {context, choices});
        const condition = node.childForFieldName('condition') ?? node.childForFieldName('name');
        const alternative = node.childForFieldName('alternative');
        const value = condition && ['preproc_if', 'preproc_elif'].includes(nodeType) ? literalCondition(condition) : undefined;
        const label = conditionLabel(node, condition);
        const branch = {key: `${uri}:${startOf(node)}`, value: true, condition: label};
        if (skipInactive && value === false) (file.inactive ??= []).push(range(condition!.endIndex, alternative?.startIndex ?? node.endIndex));
        if (skipInactive && value === true && alternative) (file.inactive ??= []).push(range(alternative.startIndex, split?.embeddedEndif ? split.shared.startIndex : alternative.endIndex));
        if (!skipInactive || value !== false) {
          const next = value === true && skipInactive ? context : [...context, label];
          const nextChoices = value === true && skipInactive ? choices : [...choices, branch];
          for (const child of node.namedChildren) {
            if (child.id !== condition?.id && child.id !== alternative?.id) {
              parents.set(child.id, node);
              visit(child, next, nextChoices);
            }
          }
        }
        if (alternative && (!skipInactive || value !== true)) {
          parents.set(alternative.id, node);
          visit(alternative, value === false && skipInactive ? context : [...context, `else of ${label}`], value === false && skipInactive ? choices : [...choices, {...branch, value: false, condition: `else of ${label}`}]);
        }
        if (split?.embeddedEndif) for (const shared of [split.shared, split.sharedAlternative, ...split.trailing ?? []]) if (shared && !conditions.has(shared.id)) visit(shared, context, choices);
        return;
      }
      // Preprocessor bodies are text, not compiled C; don't invent expanded calls.
      if (['preproc_def', 'preproc_function_def', 'preproc_include'].includes(nodeType)) return;
      for (const child of node.namedChildren) {
        parents.set(child.id, node);
        visit(child, context, choices);
      }
    }
    visit(tree.rootNode, []);
    // Enum bodies are processed before their child directives. Walk the
    // visible directives in source order, including recovered list macros.
    const objectMacros = new Set<string>();
    let nextDirective = 0;
    function possibleObjectMacro(name: Node) {
      while (nextDirective < directives.length && directives[nextDirective].startIndex < name.startIndex) {
        const directive = directives[nextDirective++];
        if (directive.type === 'preproc_def') {
          const id = directive.childForFieldName('name');
          if (id) objectMacros.add(id.text);
        } else {
          const id = undefName(directive);
          if (id && !hasNonGuardCondition(file.guard, startOf(directive), conditions.get(directive.id) ?? [])) objectMacros.delete(id);
        }
      }
      return objectMacros.has(name.text);
    }
    const splitErrors = new Set<number>();
    for (const node of nodes) if (node.type === 'compound_statement') {
      const children = node.namedChildren.filter(child => child.type !== 'comment');
      for (let n = 0; n < children.length; n++) {
        const split = splitStatement(children[n], children[n + 1]);
        if (split) {
          split.errors.forEach(id => splitErrors.add(id));
          const condition = children[n].childForFieldName('condition');
          if (expandMacros && (!skipInactive || !condition || literalCondition(condition) === undefined))
            (file.splitStatements ??= []).push(range(children[n].startIndex, children[n].endIndex));
        }
      }
    }
    const top = tree.rootNode.namedChildren.filter(node => node.type !== 'comment');
    const guard = top[0], guardName = guard && guardIdentifier(guard);
    if (guard && guardName && !guard.childForFieldName('alternative') && guard.namedChildren.some(node => node.type === 'preproc_def' && node.childForFieldName('name')?.text === guardName))
      file.guard = { name: guardName, condition: conditionLabel(guard), ...(top.length > 1 ? {end:location(guard).end} : {}) };

    function aggregateOwner(node: Node) {
      for (let parent = node.parent; parent; parent = parent.parent) {
        if (['struct_specifier', 'union_specifier'].includes(parent.type)) return aggregates.get(parent.id);
      }
      return undefined;
    }

    function addSymbol(name: Node, extent: Node, kind: SymbolRecord['kind'], definition: boolean, pointer = false) {
      if (declarationNames.has(name.id)) return file.symbols.find(s => s.location.start === startOf(name))!;
      declarationNames.add(name.id);
      const enclosingFunction = ancestor(extent, 'function_definition');
      let block = ancestor(extent, 'compound_statement') ?? enclosingFunction;
      const loop = ancestor(extent, 'for_statement');
      if (loop && (!block || loop.startIndex > block.startIndex)) block = loop;
      const parameters = ancestor(extent, 'parameter_list');
      if (extent.type === 'parameter_declaration' || (kind === 'type' && parameters)) {
        const declaration = enclosingFunction?.childForFieldName('declarator');
        const functionName = declaration && declarator(declaration).name;
        const definitionParameters = functionName && ancestor(functionName, 'function_declarator')?.childForFieldName('parameters');
        // Only the defining function's own parameters are visible in its body.
        block = parameters?.id === definitionParameters?.id ? enclosingFunction : parameters;
      }
      const external = extent.namedChildren.some(n => n.type === 'storage_class_specifier' && n.text === 'extern');
      const scope = block && kind !== 'macro' ? range(block.startIndex, block.endIndex) : undefined;
      const storage = external ? 'global' : scope ? 'local' : extent.namedChildren.some(n => n.type === 'storage_class_specifier' && n.text === 'static') ? 'static' : 'global';
      const at = location(name);
      // Several generated parameters may share the invocation token.
      const generated = mapped && parameters && text.slice(at.start, at.end) !== name.text;
      const symbol: SymbolRecord = { id: `${uri}#${at.start}${generated ? ':parameter:' + name.text : ''}`, name: name.text, kind,
        location: at, extent: location(extent), definition, pointer, storage, scope,
        conditions: conditions.get(extent.id) ?? [] };
      file.symbols.push(symbol);
      const callable = ancestor(name, 'function_declarator'), callableParameters = callable?.childForFieldName('parameters');
      if(callableParameters && name.endIndex <= (callable?.childForFieldName('declarator')?.endIndex ?? -1)) {
        const items=callableParameters.namedChildren.filter(item=>item.type==='parameter_declaration');
        const typeText=(item:Node) => {const d=item.childrenForFieldName('declarator')[0];const type=d&&declaredType(item,d,uri);return type ? type.name+type.layers.filter(layer=>layer==='pointer').map(()=>'*').join('') : item.childForFieldName('type')?.text ?? '';};
        const resultDeclarator=extent.childForFieldName('declarator');
        const resultType=symbol.type??(resultDeclarator?declaredType(extent,resultDeclarator,uri):undefined),returnLayers=resultType?.layers.slice(resultType.layers.indexOf('function')+1);
        symbol.signature={parameters:callableParameters.text==='()'?undefined:items.length===1&&items[0].text==='void'?[]:items.map(typeText),
          result:resultType?resultType.name+returnLayers?.filter(layer=>layer==='pointer').map(()=>'*').join(''):extent.childForFieldName('type')?.text,variadic:callableParameters.namedChildren.some(item=>item.type==='variadic_parameter')};
      }
      return symbol;
    }
    for (const node of nodes) {
      const nodeType = node.type;
      if (expandMacros && nodeType === 'ERROR' && splitErrors.has(node.id) && /^#\s*endif\s*$/.test(node.text))
        (file.directives ??= []).push(range(node.startIndex, node.endIndex));
      if (expandMacros && nodeType.startsWith('preproc_')) for (const child of node.children) {
        if (child.isMissing || !child.type.startsWith('#') && child.type !== 'preproc_directive') continue;
        const start = startOf(child);
        let end = text.indexOf('\n', start);
        while (end >= 0 && /\\\r?$/.test(text.slice(start, end))) end = text.indexOf('\n', end + 1);
        (file.directives ??= []).push({ start, end: end < 0 ? text.length : end + 1 });
      }
      if (nodeType === 'ERROR' && !splitErrors.has(node.id)) file.issues.push(`Line ${location(node).line + 1}: incomplete or unsupported C syntax`);
      const missing = node.isMissing;
      const unnamedBitfield = missing && nodeType === 'field_identifier' && node.parent?.type === 'field_declaration' &&
        node.parent.namedChildren.some(child => child.type === 'bitfield_clause' && !child.hasError);
      if (missing && !unnamedBitfield) file.issues.push(`Line ${location(node).line + 1}: missing ${nodeType}`);
      if (nodeType === 'preproc_include') {
        const path = node.childForFieldName('path')?.text;
        if (path) {
          const start = startOf(node);
          file.includes.push(path.slice(1, -1));
          (file.includeSites ??= []).push({ start, system: path.startsWith('<'),
            conditional: hasNonGuardCondition(file.guard, start, conditions.get(node.id) ?? []) });
        }
        if (path?.startsWith('<')) (file.systemIncludes ??= []).push(path.slice(1, -1));
        if (path && /^['"<]/.test(path)) (file.preprocessor ??= []).push({ kind: 'include', location: location(node), conditions: conditions.get(node.id) ?? [], branches: branches.get(node.id), path: path.slice(1, -1), system: path.startsWith('<') });
      }
      if (['preproc_def', 'preproc_function_def'].includes(nodeType)) {
        const name = node.childForFieldName('name');
        if (name) {
          const symbol = addSymbol(name, node, 'macro', true);
          const parameters = node.childForFieldName('parameters')?.text.slice(1, -1).split(',').map(p => p.trim()).filter(Boolean);
          let variadic: string | undefined;
          if (parameters?.at(-1)?.endsWith('...')) variadic = parameters.pop()!.slice(0, -3).trim() || '__VA_ARGS__';
          (file.preprocessor ??= []).push({ kind: 'define', location: symbol.extent, conditions: symbol.conditions, branches: branches.get(node.id),
            macro: { name: symbol.name, location: symbol.location, body: node.childForFieldName('value')?.text ?? '', parameters, variadic, conditions: symbol.conditions, branches: branches.get(node.id) } });
        }
      }
      if (nodeType === 'preproc_call') {
        const name = undefName(node);
        if (name) (file.preprocessor ??= []).push({ kind: 'undef', name, location: location(node), conditions: conditions.get(node.id) ?? [], branches: branches.get(node.id) });
      }
      if (nodeType === 'function_definition') {
        const declaration = node.childForFieldName('declarator');
        const name = declaration && declarator(declaration).name;
        if (name && isNamespaceBlock(node)) { declarationNames.add(name.id); continue; }
        if (name) {
          const symbol = addSymbol(name, node, 'function', true); functionOwners.set(node.id, symbol.id);
          entryBounds.set(node.id, parameterBounds(ancestor(name, 'function_declarator')?.childForFieldName('parameters')));
          symbol.type = declaredType(node, declaration!, uri, startOf);
          const body = expandMacros ? node.childForFieldName('body') : undefined;
          if (body) (file.functions ??= []).push({ id: symbol.id, location: symbol.extent, body: location(body), signature: byStart?.get(symbol.extent.start) });
        }
      }
      if (['struct_specifier', 'union_specifier', 'enum_specifier'].includes(nodeType) &&
        (node.childForFieldName('body') || ['translation_unit', 'compound_statement'].includes(node.parent?.type ?? ''))) {
        const name = node.childForFieldName('name');
        const symbol = addSymbol(name ?? node, node, 'type', !!node.childForFieldName('body'));
        symbol.id = aggregateId(node, uri, startOf);
        symbol.aggregate = nodeType.split('_')[0] as SymbolRecord['aggregate'];
        if (symbol.aggregate === 'enum' && !symbol.scope && !hasNonGuardCondition(file.guard, symbol.location.start, symbol.conditions)) {
          const entries: [string, number][] = [];
          let next = 0;
          for (const entry of node.childForFieldName('body')?.namedChildren ?? []) {
            if (entry.type === 'comment') continue;
            if (entry.type !== 'enumerator') break;
            // Unknown alternatives cannot be counted as consecutive values.
            if (recovery.contexts.some(r => r.choices.length && entry.startIndex >= r.start && entry.startIndex < r.end)) break;
            const name = entry.childForFieldName('name'), value = entry.childForFieldName('value');
            // An object macro may introduce multiple members or an explicit value.
            if (name && possibleObjectMacro(name)) break;
            if (value) {
              const text = value.text.replace(/[uUlL]+$/, '');
              next = value.type !== 'number_literal' ? NaN : /^0[0-7]+$/.test(text) ? parseInt(text, 8) : Number(text);
            }
            if (name && Number.isSafeInteger(next)) entries.push([name.text, next]);
            next++;
          }
          if (entries.length) (file.enumValues ??= []).push({location: symbol.location, entries});
        }
        if (!name) {
          const parentName = node.parent?.childrenForFieldName('declarator')[0];
          const alias = parentName && declarator(parentName).name?.text;
          const owner = aggregateOwner(node);
          if (owner && !alias && node.parent?.type === 'field_declaration' && symbol.aggregate !== 'enum') {
            symbol.anonymousMemberOf = owner.id;
            symbol.containerName = owner.anonymousMemberOf ? owner.containerName : owner.name;
          }
          symbol.name = alias ? (owner ? `${owner.name}.${alias}` : alias) : `anonymous@${location(node).line + 1}:${location(node).column + 1}`;
          symbol.location = { ...symbol.location, end: symbol.location.start + symbol.aggregate!.length, endLine: symbol.location.line, endColumn: symbol.location.column + symbol.aggregate!.length };
        }
        aggregates.set(node.id, symbol);
      }
      // A trailing annotation macro can make an otherwise intact prototype an ERROR node.
      const annotatedPrototype = nodeType === 'ERROR' && node.nextSibling?.text === ';' &&
        node.namedChildren.some(child => ['primitive_type', 'type_identifier', 'sized_type_specifier', 'struct_specifier', 'union_specifier', 'enum_specifier'].includes(child.type));
      if (annotatedPrototype || ['declaration', 'parameter_declaration', 'type_definition', 'field_declaration'].includes(nodeType)) {
        const declarations = annotatedPrototype ? node.namedChildren.filter(child => child.type === 'function_declarator') : node.childrenForFieldName('declarator');
        for (const child of declarations) {
          const target = child.type === 'init_declarator' ? child.childForFieldName('declarator')! : child;
          const info = declarator(target);
          if (!info.name || info.name.isMissing) continue;
          const type = declaredType(node, target, uri, startOf);
          const alias = type && !type.tag && !type.layers.length && typedefs.get(type.name)?.find(entry =>
            !entry.symbol.scope || (entry.symbol.scope.start <= startOf(node) && startOf(node) < entry.symbol.scope.end));
          const inherited = alias && alias.symbol.conditions.every(label => conditions.get(node.id)?.includes(label)) ? alias.callable : undefined;
          const functionLike = info.functionLike || !!inherited;
          const kind = nodeType === 'type_definition' ? 'type' : functionLike && nodeType !== 'parameter_declaration' ? 'function' : 'variable';
          const external = node.namedChildren.some(n => n.type === 'storage_class_specifier' && n.text === 'extern');
          const symbol = addSymbol(info.name, node, kind, kind !== 'function' && (!external || child.type === 'init_declarator'), info.pointer || (nodeType === 'parameter_declaration' && functionLike));
          symbol.type = type;
          if (inherited) symbol.signature = inherited;
          if (nodeType === 'type_definition') {
            const entries = typedefs.get(symbol.name) ?? [];
            entries.unshift({symbol, callable: functionLike ? symbol.signature : undefined});
            typedefs.set(symbol.name, entries);
          }
          if (nodeType === 'field_declaration') {
            const owner = aggregateOwner(node);
            symbol.memberOf = owner?.id;
            symbol.containerName = owner?.anonymousMemberOf ? owner.containerName : owner?.name;
          }
          if (child.type === 'init_declarator') initializerOwners.set(child.id, symbol.id);
          if (kind === 'variable' && child.type === 'init_declarator') {
            const fn = ancestor(node, 'function_definition');
            const functionId = fn ? functionOwners.get(fn.id) : undefined;
            file.references.push({ id: `${uri}@${startOf(info.name)}`, name: symbol.name, kind: 'reference',
              location: symbol.location, ownerId: functionId, functionId, targetId: symbol.id, access: 'write', conditions: symbol.conditions });
          }
          if (kind === 'function' || (kind === 'variable' && !symbol.definition)) file.references.push({ id: `${uri}@${startOf(info.name)}`, name: symbol.name,
            kind: 'declaration', location: symbol.location, conditions: symbol.conditions });
        }
      }
    }

    if (checkSignatures && !context && file.includes.length) file.pendingSignatures = {skipInactive};
    if (checkSignatures && !signatures && (context || file.preprocessor?.length)) {
      const events = context?.prepared.timeline ?? file.preprocessor!.map(value => ({ offset: value.location.start, value }));
      const guard = file.guard && !file.guard.end ? file.guard.condition : undefined;
      const visible = events.map(({offset, value}) => ({offset, value: {...value,
        branches: value.branches?.filter((b, i) => !b.includeGuard && (context || i > 0 || b.condition !== guard))
      }}));
      const expanded = expandSignatures(parser, source, environment(visible, new Set()), context?.prepared.tables?.signatures);
      if (expanded.length) {
        recovery.definitions?.tree.delete();
        tree.delete();
        return analyzer.analyze(uri, text, skipInactive, policy, context, expanded);
      }
    }

    const inBound = (node: Node, fn: Node | null) => fn && entryBounds.get(fn.id)?.some(size =>
      size.startIndex <= node.startIndex && node.endIndex <= size.endIndex);
    const directCalls = new Map<number, Node>();
    for (const node of nodes) {
      const nodeType = node.type;
      if (nodeType === 'call_expression') {
        const expression = node.childForFieldName('function');
        const callable = callTarget(expression);
        if (callable?.type === 'identifier') directCalls.set(callable.id, node);
        const fn = ancestor(node, 'function_definition');
        const body = fn?.childForFieldName('body');
        if (expression && callable?.type !== 'identifier' && body && (node.startIndex >= body.startIndex || inBound(node, fn)) && access(node)) {
          const functionId = functionOwners.get(fn!.id);
          file.references.push({ id: `${uri}@${startOf(expression)}:indirect`, name: expression.text, kind: 'call',
            location: location(expression), ownerId: functionId, functionId, indirect: true,
            flowKey: `${functionId}:call:${node.startIndex}:${node.endIndex}`,
            access: 'read', conditions: conditions.get(node.id) ?? [] });
        }
      }
      // Tree-sitter can parse sizeof(f()) as a function type. Keep f as an unevaluated reference
      // unless the name actually denotes a visible typedef.
      const sizeofCall = nodeType === 'type_identifier';
      if (sizeofCall) {
        const type = parentOf(node);
        if (type?.type !== 'type_descriptor' || parentOf(type)?.type !== 'sizeof_expression') continue;
        const decl = type.childForFieldName('declarator');
        if (decl?.type !== 'abstract_function_declarator' || decl.childForFieldName('declarator') ||
            !decl.childForFieldName('parameters')?.namedChildren.every(child => child.type === 'comment')) continue;
        const offset = startOf(node);
        if (typedefs.get(node.text)?.some(({ symbol }) => symbol.location.start < offset &&
            (!symbol.scope || (symbol.scope.start <= offset && offset < symbol.scope.end)))) continue;
      } else if (!['identifier', 'field_identifier'].includes(nodeType) || declarationNames.has(node.id)) continue;
      const fn = ancestor(node, 'function_definition');
      const body = fn?.childForFieldName('body');
      const initializer = ancestor(node, 'init_declarator');
      const value = initializer?.childForFieldName('value');
      const inBody = body && node.startIndex >= body.startIndex;
      const inInitializer = value && node.startIndex >= value.startIndex;
      const inParameterBound = !inBody && inBound(node, fn);
      if (!inBody && !inInitializer && !inParameterBound) {
        // A file-scope array bound can name a macro defined by the selected header variant.
        if (context?.headerVisits !== 1) continue;
        const size = ancestor(node, 'array_declarator')?.childForFieldName('size');
        if (!size || node.startIndex < size.startIndex || node.endIndex > size.endIndex) continue;
      }
      const parent = parentOf(node);
      if (nodeType === 'field_identifier') {
        const designator = parent?.type === 'field_designator';
        const expression = designator ? initializerMember(node, location, node => conditions.get(node.id) ?? []) : parent?.type === 'field_expression' ? typedExpression(parent, location) : undefined;
        if (expression?.kind === 'member') {
          const functionId = fn ? functionOwners.get(fn.id) : undefined;
          const terminal = !designator || parentOf(parent!)!.childrenForFieldName('designator').at(-1)?.id === parent!.id;
          file.references.push({ id: `${uri}@${startOf(node)}`, name: node.text, kind: 'reference',
            location: location(node), ownerId: functionId ?? (initializer ? initializerOwners.get(initializer.id) : undefined), functionId,
            access: designator ? terminal && access(node) ? 'write' : undefined : access(parent!),
            conditions: conditions.get(node.id) ?? [], member: expression });
        } else if (designator || parent?.type === 'field_expression') {
          file.issues.push(`Line ${location(node).line + 1}: unsupported member receiver or initializer path; relationships may be incomplete`);
        }
        continue;
      }
      // Labels, member field names and attributes are not ordinary identifier references.
      if (['labeled_statement', 'goto_statement', 'attribute_specifier', 'attribute_declaration'].includes(parent?.type ?? '')) continue;
      if (ancestor(node, 'parameter_list') && !inInitializer && !inParameterBound) continue;
      const call = directCalls.get(node.id);
      file.references.push({ id: `${uri}@${startOf(node)}`, name: node.text, kind: call ? 'call' : 'reference',
        flowKey: call && fn ? `${functionOwners.get(fn.id)}:call:${call.startIndex}:${call.endIndex}` : undefined,
        access: access(node), functionId: fn ? functionOwners.get(fn.id) : undefined,
        location: location(node), ownerId: (call || sizeofCall) && fn ? functionOwners.get(fn.id) : inInitializer && initializerOwners.has(initializer!.id)
          ? initializerOwners.get(initializer!.id) : fn ? functionOwners.get(fn.id) : undefined,
        conditions: conditions.get(node.id) ?? [] });
    }
    file.issues = [...new Set(file.issues)];
    file.statementConditions = nodes.filter(node => conditions.get(node.id)?.length && (['return_statement', 'expression_statement', 'if_statement'].includes(node.type) || parentOf(node)?.type === 'initializer_list'))
      .map(node => ({ start: startOf(node), conditions: conditions.get(node.id)! }));
    parents.clear();
    const facts = flowFacts(tree.rootNode, uri, location, conditions, skipInactive, '', node => conditions.get(node.id) ?? [], policy?.propagateCallbacks === false);
    if(policy?.propagateCallbacks === false) { file.registrationPrograms = facts.programs; file.registrationInitializers = facts.initializers; }
    else Object.assign(file, facts);
    if (!context) {
      markWrittenRoles(file);
      file.writtenRoles = true;
    }
    recovery.definitions?.tree.delete();
    tree.delete();
    // Signature recovery consults the occurrence's macro timeline even when
    // the masked header text is identical across translation units.
    if (!checkSignatures && !signatures) {
      if (skipInactive && !context) reusable.set(file, fingerprintBuildInput([uri, text, policy]));
      rememberHeader?.(file);
    }
    return context ? contextualizeFacts(file, context) : file;
  }, calls(uri: string, text: string, original?: (start: number, end: number) => Location, namespace = '', context?: (location: Location) => string[]) {
    const tree = parseSource(text);
    if (!tree) throw new Error('C parser returned no expanded tree');
    const references: ReferenceRecord[] = [];
    const generatedLocation = (node: Node): Location => ({ uri, start: node.startIndex, end: node.endIndex,
      line: node.startPosition.row, column: node.startPosition.column, endLine: node.endPosition.row, endColumn: node.endPosition.column });
    const locate = (node: Node): Location => original ? original(node.startIndex, node.endIndex) : generatedLocation(node);
    const callScopes = ['function_definition', 'call_expression', 'sizeof_expression', 'generic_expression',
      'alignof_expression', 'attribute_specifier', 'attribute_declaration'];
    function visit(root: Node, owner?: string) {
      let skipUntil = -1;
      for (const node of root.descendantsOfType(callScopes)) {
        if (node.startIndex < skipUntil) continue;
        if (node.type === 'call_expression') {
          if (!owner) continue;
          const expression = node.childForFieldName('function'), callable = callTarget(expression);
          if (expression && callable) {
            const direct = callable.type === 'identifier';
            const name = direct ? callable : expression;
            references.push({ id: `${uri}@${name.startIndex}`, name: name.text, kind: 'call', location: generatedLocation(name),
              access: 'read', conditions: [], indirect: !direct, flowKey: `${owner}${namespace}:call:${node.startIndex}:${node.endIndex}` });
          }
          continue;
        }
        // A function or unevaluated expression owns its subrange. Visit only
        // its evaluated children, then resume in source order after it.
        if (node.type === 'function_definition' && isNamespaceBlock(node)) continue;
        skipUntil = node.endIndex;
        if (node.type === 'function_definition') {
          const body = node.childForFieldName('body'), name = declarator(node.childForFieldName('declarator')!).name;
          if (!body || !name) continue;
          const location = locate(name), id = `${locationKey(location)}#${location.start}`;
          let callable = name.parent;
          while (callable && callable.type !== 'function_declarator') callable = callable.parent;
          for (const size of parameterBounds(callable?.childForFieldName('parameters'))) visit(size, id);
          visit(body, id);
        } else if (node.type === 'sizeof_expression') {
          for (const size of sizeofBounds(node)) visit(size, owner);
        } else if (node.type === 'generic_expression') {
          const selected = genericSelection(node);
          if (selected) visit(selected, owner);
        }
      }
    }
    visit(tree.rootNode);
    const issues = hasUnsupportedSyntax(tree.rootNode) ? ['Expanded C contains incomplete or unsupported syntax'] : [];
    const facts = flowFacts(tree.rootNode, uri, locate, undefined, true, namespace, node => context?.(locate(node)) ?? []);
    tree.delete(); return { references, issues, ...facts };
  }, initializer(uri: string, text: string, original: (start: number, end: number) => Location, context?: (location: Location) => string[]) {
    const prefix = 'int __macro_value = ', tree = parseSource(prefix + text + ';');
    if (!tree) throw new Error('C parser returned no initializer tree');
    const locate = (node: Node) => original(Math.max(0, node.startIndex - prefix.length), Math.max(0, node.endIndex - prefix.length));
    const facts = flowFacts(tree.rootNode, uri, locate, undefined, true, '', node => context?.(locate(node)) ?? []);
    const value: FlowExpression = facts.initializers[0]?.value ?? { kind: 'unknown', location: original(0, text.length) };
    const issues = tree.rootNode.hasError ? ['Expanded initializer has incomplete or unsupported syntax'] : [];
    tree.delete(); return { value, issues };
  }, bindBasic(files: FileAnalysis[], options: CallbackAnalysisOptions = {}, memoryPressure?: () => boolean): FileAnalysis[] {
    files = bindIncludedFunctionTypes(resolveSignatures(files, options.shouldCancel, memoryPressure));
    return bindMacroReferences(files, analyzer.analyze, options.shouldCancel, memoryPressure);
  }, basic(files: FileAnalysis[], options: CallbackAnalysisOptions = {}, memoryPressure?: () => boolean) {
    const session = options.registrationSession;
    if (session) registrations.delete(session);
    const basic = analyzer.basicBound(analyzer.bindBasic(files, options, memoryPressure), options);
    // Without preprocessing, the source registration pass sees exactly the
    // same literal statements and bindings as the basic pass. Never transfer
    // results between build contexts or independent incremental components.
    if (session && !options.shouldCancel?.() && files.length && files.every((file,i) =>
        !file.context && !file.includes.length && !file.systemIncludes?.length && !file.preprocessor?.length && !file.pendingSignatures &&
        !basic[i].callbackDiagnostics?.some(d => d.kind === 'cancelled')))
      registrations.set(session,{inputs: files.slice(),basic});
    return basic;
  }, basicBound(files: FileAnalysis[], options: CallbackAnalysisOptions = {}) {
    const index = new RelationIndex('bindings'); files.forEach(file=>index.update(file));
    const argumentsFound = new FunctionArguments(files,index);
    const facts = files.map(file => {
      options.onFileProgress?.();
      const values = argumentsFound.forFile(fileKey(file));
      return values.length ? reviseAnalysis(file, { functionArguments: values }) : file;
    });
    return suggestExplicitCallbacks(files,facts,options,[],index);
  }, reset() {
    previews.clear();
    clearMacroCache(analyzer.analyze); clearPointerCache(analyzer.analyze);
  }, expand(files: FileAnalysis[], memoryPressure?: () => boolean, analyzeCallbacks = true, options: CallbackAnalysisOptions = {}): FileAnalysis[] {
    const sources = bindIncludedFunctionTypes(resolveSignatures(files, options.shouldCancel, memoryPressure));
    const expanded = deriveMacroCalls(sources, analyzer.analyze, analyzer.calls, analyzer.initializer, memoryPressure, analyzeCallbacks, options.shouldCancel, options.workBudget);
    // Explicit registrations need the corrected declarations and original
    // bodies even when the worker supplies previously expanded programs.
    expanded.forEach((file, i) => { if (sources[i] !== files[i]) registrationSources.set(file, sources[i]); });
    return expanded;
  }, derive(files: FileAnalysis[], memoryPressure?: () => boolean, phase?: (value: 'macros' | 'callbacks') => void, analyzeCallbacks = true, options: CallbackAnalysisOptions = {}, preparedMacros?: FileAnalysis[]): FileAnalysis[] {
    const now = options.now ?? (() => performance.now()), started = now();
    let lastProgress: CallbackProgress | undefined;
    let outcome: CallbackProgress['outcome'], recovery: CallbackProgress['callbackRecovery'];
    const observed = options.onProgress && ((value: CallbackProgress) => {
      lastProgress = value;
      if (value.stage !== 'registrations' && value.outcome) outcome = value.outcome;
      if (value.callbackRecovery) recovery = value.callbackRecovery;
      options.onProgress!({ ...value, callbackRecovery: recovery, elapsedMs: Math.max(0, Math.round(now() - started)),
        outcome: value.stage === 'registrations' && value.outcome === 'completed' ? outcome ?? value.outcome : value.outcome });
    });
    const control = { ...options, workBudget: options.workBudget ?? new AnalysisWorkBudget(options.workLimits, options.workLimits === undefined), onProgress: observed };
    phase?.('macros');
    const macros = preparedMacros ?? analyzer.expand(files, memoryPressure, analyzeCallbacks, control);
    const expanded = control.workBudget.projectExhausted ? macros : bindMacroReferences(macros, analyzer.analyze, options.shouldCancel, memoryPressure);
    phase?.('callbacks');
    const derived = inferPointerCalls(expanded, memoryPressure, analyzer.analyze, analyzeCallbacks, control);
    let memoryLimited = memoryPressure?.() === true;
    const partial = !memoryLimited && analyzeCallbacks && !options.shouldCancel?.() ? suggestPartialCallbacks(expanded, derived, memoryPressure, options.shouldCancel, now) : derived;
    const sources = macros.map((file, i) => registrationSources.get(file) ?? files[i]);
    const previous = options.registrationSession && registrations.get(options.registrationSession);
    const reusable = previous && files.length === previous.inputs.length &&
      files.every((f,i) => f === previous.inputs[i] && f === sources[i] &&
        expanded[i].programs === f.programs && !expanded[i].issues.some(issue=>/^Macro /.test(issue)));
    const registered = memoryLimited ? partial : suggestExplicitCallbacks(sources, partial, control, expanded,
      undefined, reusable ? previous.basic : undefined);
    // Registration progress precedes the final queue traversal. A late
    // interruption must prevent a complete, reusable cache publication.
    let cancelled = false, queueChecks = 0;
    const queueProgress = (state?: CallbackProgress['outcome']) => observed?.({
      stage:'queue', elapsedMs:0, round:0, maxRounds:0, functionsDone:0, functionsTotal:0,
      evaluations:queueChecks, scopeElapsedMs:0, scopeEvaluations:0, outcome:state
    });
    let callbacks = !memoryLimited && analyzeCallbacks ? suggestQueueCallbacks(expanded, registered, {
      ...control, shouldCancel: () => cancelled ||= options.shouldCancel?.() === true,
      onQueueStart() {
        options.onQueueStart?.();
        queueProgress();
      },
      onQueue(summary) {
        queueChecks = summary.checks;
        options.onQueue?.(summary);
        if (summary.outcome === 'skipped' || summary.outcome === 'cancelled' || summary.outcome === 'memory') return;
        if (lastProgress?.stage === 'queue') queueProgress(summary.outcome === 'work' ? 'work' : outcome ?? 'completed');
      }
    },
      () => memoryLimited ||= memoryPressure?.() === true) : registered;
    if (callbacks.length && analyzeCallbacks && (memoryLimited || cancelled)) {
      const kind = cancelled ? 'cancelled' : 'memory';
      if (!callbacks.some(file => file.callbackDiagnostics?.some(detail => detail.kind === kind))) {
        const message = cancelled ? 'Callback queue analysis cancelled. Resume local analysis to retry.' :
          'Callback analysis memory budget reached before queue analysis finished. Some targets may be missing.';
        const elapsedMs = Math.max(0, Math.round(now() - started));
        callbacks = appendCallbackDiagnostic(callbacks, callbacks[0], {kind, stage:'queue', message,
          elapsedMs, evaluations:queueChecks, scopeElapsedMs:0, scopeEvaluations:0});
        queueProgress(kind);
      }
    }
    return callbacks.map(file => {
      options.onFileProgress?.();
      const cached = statusCache.get(file); if(cached && !options.shouldCancel?.())return cached;
      // Keep path-rich diagnostics once per file. Repeating every unresolved
      // header on every expanded call can dwarf the source and symbol tables.
      const buildReasons = file.context ? file.issues.filter(issue =>
        /^(?:Build options are incomplete|Macro analysis: Conditional include alternative limit)/.test(issue)) : [];
      if (file.context) {
        const notices = file.issues.filter(issue => issue.startsWith('Build preprocessing:'));
        if (notices.length === 1 && notices[0].length <= 256) buildReasons.push(notices[0]);
        else if (notices.length) buildReasons.push(`Build preprocessing reported ${notices.length} issue(s). See Analysis notices.`);
      }
      if (!mayHaveCalls(file, buildReasons.length ? 'calls' : 'unresolvedCalls')) return file;
      const buildAnalysis = buildReasons.length ? { status: 'unresolved' as const, reasons: buildReasons } : undefined;
      const source = file.references;
      const references = source.map((ref): ReferenceRecord => {
        if (buildAnalysis && ref.kind === 'call' && ref.access) {
          const reasons = ref.inference?.reasons.length
            ? [...new Set([...ref.inference.reasons, ...buildReasons])] : buildReasons;
          return { ...ref, analysis: buildAnalysis, inference: {
            expression: ref.inference?.expression ?? ref.name,
            evidence: ref.inference?.evidence ?? [], incomplete: true, reasons
          } };
        }
        if(ref.kind !== 'call' || !ref.access || (!ref.indirect && !ref.inference?.incomplete))return ref;
        const reasons = ref.inference?.reasons ?? [];
        const status = options.shouldCancel?.() ? 'cancelled' : memoryLimited || reasons.some(reason=>/memory/i.test(reason)) ? 'memory-limit' :
          reasons.some(reason=>/work limit|budget/i.test(reason)) ? 'work-limit' : file.analysisPolicy?.propagateCallbacks === false || reasons.some(reason=>reason.includes('outside the local callback analysis scope')) ? 'out-of-scope' :
          reasons.some(reason=>reason.includes('has no indexed body')) ? 'missing-definition' : 'unresolved';
        return { ...ref, analysis: { status, reasons: reasons.length ? reasons : [status === 'out-of-scope' ? 'Detailed analysis is disabled for this file.' : 'Callback target is not fully resolved.'] } };
      });
      if(references.every((ref,n)=>ref === source[n]))return file;
      const result = reviseAnalysis(file, { references });
      if(!options.shouldCancel?.())statusCache.set(file,result);
      return result;
    });
  } };
  return analyzer;
}
