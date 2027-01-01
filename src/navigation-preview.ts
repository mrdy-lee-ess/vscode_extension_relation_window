import type { Node, Parser, Tree } from 'web-tree-sitter';
import { AnalysisWorkBudget } from './analysis-budget';
import { canUseCompileOptions, type CompileUnitContext } from './build-context';
import { locationIn } from './c-tokens';
import { callTarget } from './evaluated-expressions';
import type { FileAnalysis, SymbolRecord } from './model';
import { preparePreprocessorContext } from './preprocessor-context';
import { literalCondition } from './split-statements';
import { declarator } from './type-info';

// Trees live in the worker's WASM heap. Bound both syntax and retained UTF-16
// input, and transfer ownership to the first exact match in either analysis pass.
export class PreviewTrees {
  private entries = new Map<string, { source: string; tree: Tree; weight: number }>();
  private weight = 0;
  keep(uri: string, source: string, tree: Tree) {
    const weight = tree.rootNode.descendantCount + Math.ceil(source.length / 16) + 1;
    if (this.entries.has(uri) || this.weight + weight > 256_000) return false;
    this.entries.set(uri, { source, tree, weight });
    this.weight += weight;
    return true;
  }
  take(uri: string, source: string) {
    const entry = this.entries.get(uri);
    if (!entry || entry.source !== source) return;
    this.entries.delete(uri);
    this.weight -= entry.weight;
    return entry.tree;
  }
  clear() {
    for (const { tree } of this.entries.values()) tree.delete();
    this.entries.clear();
    this.weight = 0;
  }
}

// Only direct source locations. Full analysis owns header instances, expansions and inferred targets.
export async function navigationPreview(parser: Parser, uri: string, text: string, unit?: CompileUnitContext, skipInactive = true, trees?: PreviewTrees): Promise<FileAnalysis> {
  const file: FileAnalysis = { uri, text, symbols: [], references: [], includes: [], issues: [] };
  let source = text;
  if (skipInactive && unit && canUseCompileOptions(unit)) {
    const prepared = await preparePreprocessorContext(unit, { readText: async () => undefined, list: async () => [] }, text, {
      workBudget: new AnalysisWorkBudget(), eligibleHeader: () => false, headerCharacters: 0,
      emitted: unit.emitted, macroConditions: unit.macroConditions
    });
    const main = prepared.occurrences.at(-1);
    if (!main) throw new Error('Incomplete navigation preview');
    file.inactive = main.inactive;
    source = main.maskedText;
  }
  const tree = parser.parse(source);
  if (!tree) throw new Error('Cannot parse navigation preview');
  let retained = false;
  try {
    // Headers can have several compile contexts. Only hide unambiguous branches here.
    const literals: { start: number; end: number }[] = [];
    if (skipInactive && !file.inactive) {
      for (const node of tree.rootNode.descendantsOfType(['preproc_if', 'preproc_elif'])) {
        const condition = node.childForFieldName('condition'), other = node.childForFieldName('alternative');
        if (!condition) continue;
        const value = literalCondition(condition);
        if (value === false) literals.push({ start: condition.endIndex, end: other?.startIndex ?? node.endIndex });
        if (value === true && other) literals.push({ start: other.startIndex, end: other.endIndex });
      }
      if (literals.length) file.inactive = literals;
    }
    const at = locationIn(text, uri);
    const loc = (node: Node) => at(node.startIndex, node.endIndex);
    const functions = new Set<string>();
    let owner: SymbolRecord | undefined;
    function reference(node: Node, kind: 'call' | 'reference', id: string) {
      file.references.push({ id: uri + '@' + node.startIndex, name: node.text, kind, location: loc(node),
        ownerId: id, functionId: id, conditions: [] });
    }
    const kinds = ['function_definition', 'declaration', 'type_definition', 'preproc_def', 'preproc_function_def', 'preproc_include', 'call_expression'];
    for (const node of tree.rootNode.descendantsOfType(kinds)) {
      if (literals.length && literals.some(r => node.startIndex >= r.start && node.startIndex < r.end)) continue;
      if (owner && node.startIndex >= owner.extent.end) owner = undefined;
      if (owner) {
        if (node.type === 'call_expression') {
          const target = callTarget(node.childForFieldName('function'));
          if (target?.type === 'identifier') reference(target, 'call', owner.id);
          for (const arg of node.childForFieldName('arguments')?.namedChildren ?? []) {
            if (arg.type === 'identifier' && functions.has(arg.text)) reference(arg, 'reference', owner.id);
          }
        }
        continue;
      }
      if (node.type === 'preproc_include') {
        const path = node.childForFieldName('path')?.text;
        if (path?.startsWith('"')) file.includes.push(path.slice(1, -1));
        else if (path?.startsWith('<')) (file.systemIncludes ??= []).push(path.slice(1, -1));
        continue;
      }
      const macro = node.childForFieldName('name');
      const storage = macro ? undefined : node.namedChildren.find(child => child.type === 'storage_class_specifier')?.text;
      for (const d of macro ? [macro] : node.childrenForFieldName('declarator')) {
        const { name, functionLike, pointer } = macro ? { name: d, functionLike: false, pointer: false } : declarator(d);
        if (!name || name.type === 'primitive_type' || (node.type === 'function_definition' && !functionLike)) continue;
        const kind = macro ? 'macro' : node.type === 'type_definition' ? 'type' : functionLike ? 'function' : 'variable';
        const symbol: SymbolRecord = {
          id: uri + '#' + name.startIndex, name: name.text, kind, location: loc(name), extent: loc(node),
          definition: kind === 'function' ? node.type === 'function_definition' : storage !== 'extern',
          storage: storage === 'static' ? 'static' : 'global', pointer, conditions: []
        };
        file.symbols.push(symbol);
        if (kind === 'function') functions.add(symbol.name);
        if (node.type === 'function_definition') owner = symbol;
      }
    }
    retained = trees?.keep(uri, source, tree) ?? false;
    return file;
  } finally { if (!retained) tree.delete(); }
}
