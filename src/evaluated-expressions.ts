import { Node } from 'web-tree-sitter';
import { declarator } from './type-info';

// Follow the declarator itself, excluding nested function prototypes. For
// sizeof, dimensions beyond a pointer do not contribute to the object's size.
function bounds(declaration: Node, forSize: boolean) {
  const sizes: Node[] = [];
  let node = declaration.childForFieldName('declarator');
  while (node) {
    if (forSize && node.type === 'abstract_pointer_declarator') sizes.length = 0;
    const size = node.childForFieldName('size');
    if (size) sizes.push(size);
    node = node.childForFieldName('declarator') ??
      (node.type.endsWith('parenthesized_declarator') ? node.namedChildren.find(child => child.type !== 'comment') ?? null : null);
  }
  return sizes.reverse();
}

export function parameterBounds(parameters?: Node | null) {
  return parameters?.namedChildren.flatMap(parameter => bounds(parameter, false)) ?? [];
}

export function sizeofBounds(node: Node) {
  const type = node.childForFieldName('type');
  return type ? bounds(type, true) : [];
}

function unparen(node: Node | undefined): Node | undefined {
  while (node?.type === 'parenthesized_expression') node = node.namedChildren.find(child => child.type !== 'comment');
  return node;
}

function scalar(text: string) {
  const type = text.trim().replace(/\s+/g, ' ');
  if (['float', 'double', 'long double', 'char', 'signed char', 'unsigned char', '_Bool'].includes(type)) return type;
  if (!/^(?:(?:signed|unsigned) )?(?:short|long|long long)(?: int)?$|^(?:signed|unsigned)(?: int)?$|^int$/.test(type)) return;
  const width = type.includes('short') ? 'short' : type.includes('long long') ? 'long long' : type.includes('long') ? 'long' : 'int';
  return (type.includes('unsigned') ? 'unsigned ' : '') + width;
}

function controlType(node: Node | undefined): string | undefined {
  if (!node) return;
  if (node.type === 'cast_expression') return scalar(node.childForFieldName('type')?.text ?? '');
  if (node.type === 'number_literal') {
    const text = node.text.toLowerCase();
    if (/^(?:\d+\.\d*|\.\d+)(?:e[+-]?\d+)?[fl]?$/.test(text)) return text.endsWith('f') ? 'float' : text.endsWith('l') ? 'long double' : 'double';
    // Larger integer constants may change type with the target ABI.
    const integer = /^(\d+)(u?)(l{0,2})$/.exec(text);
    if (!integer || Number(integer[1]) > 32767) return;
    return (integer[2] ? 'unsigned ' : '') + ['int','long','long long'][integer[3].length];
  }
  if (node.type !== 'identifier') return;
  // Stop at a shadow, even if its type cannot be established here.
  for (let scope = node.parent; scope; scope = scope.parent) {
    if (scope.type.startsWith('preproc_')) return;
    if (!['compound_statement', 'for_statement', 'function_definition'].includes(scope.type)) continue;
    const declarations = scope.type === 'function_definition'
      ? scope.childForFieldName('declarator')?.childForFieldName('parameters')?.namedChildren ?? []
      : scope.namedChildren;
    for (const declaration of declarations.reverse()) {
      if (declaration.startIndex >= node.startIndex) continue;
      if (declaration.type.startsWith('preproc_')) return;
      if (!['declaration','parameter_declaration'].includes(declaration.type)) continue;
      for (const child of declaration.childrenForFieldName('declarator')) {
        const target = child.type === 'init_declarator' ? child.childForFieldName('declarator')! : child;
        if (target.startIndex >= node.startIndex || declarator(target).name?.text !== node.text) continue;
        return target.type === 'identifier' ? scalar(declaration.childForFieldName('type')?.text ?? '') : undefined;
      }
    }
    if (scope.type === 'function_definition') return;
  }
}

// An unknown typedef or enum association could match the control, so it also
// prevents assuming default.
export function genericSelection(node: Node): Node | undefined {
  if (node.hasError) return;
  const [control, ...pairs] = node.namedChildren.filter(child => child.type !== 'comment');
  const known = controlType(unparen(control));
  if (!known) return;
  let selected: Node | undefined, fallback: Node | undefined;
  for (let i = 0; i < pairs.length; i += 2) {
    if (pairs[i].text === 'default') { fallback = pairs[i + 1]; continue; }
    if (pairs[i].childForFieldName('declarator')) continue;
    const type = scalar(pairs[i].text);
    if (!type) return;
    if (type === known) {
      if (selected) return;
      selected = pairs[i + 1];
    }
  }
  return selected ?? fallback;
}

export function callTarget(node: Node | null) {
  let target = unparen(node ?? undefined);
  while (target?.type === 'generic_expression') {
    const selected = genericSelection(target);
    if (!selected) break;
    target = unparen(selected);
  }
  return target;
}
