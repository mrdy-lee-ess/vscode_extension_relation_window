import { Node } from 'web-tree-sitter';
import { FlowExpression as Expr, FlowLocal, FlowProgram, FlowStatement as Statement, GlobalInitializer, Location, locationKey } from './model';
import { literalCondition, splitStatement, SplitStatement } from './split-statements';
import { declaredType, declarator, isNamespaceBlock } from './type-info';
import { builtinTypeKeyword, identifier } from './c-tokens';
import { genericSelection, parameterBounds, sizeofBounds } from './evaluated-expressions';

type Locate = (node: Node) => Location;
function ancestor(node: Node, type: string): Node | undefined {
  for (let parent = node.parent; parent; parent = parent.parent) if (parent.type === type) return parent;
}
export function flowFacts(root: Node, uri: string, locate: Locate, active?: Pick<ReadonlySet<number>, 'has'>, skipInactive = true, namespace = '', context?: (node: Node) => string[], basic = false) {
  const programs: FlowProgram[] = [], initializers: GlobalInitializer[] = [];
  const present = (node: Node) => !active || active.has(node.id);
  const associations = (node: Node) => node.namedChildren.filter(child => child.type !== 'comment').filter((_, i) => i > 0 && i % 2 === 0);
  function hasSideEffects(node: Node | null): boolean {
    if (!node || !present(node) || ['alignof_expression','attribute_specifier','attribute_declaration'].includes(node.type)) return false;
    if (node.type === 'sizeof_expression') return sizeofBounds(node).some(hasSideEffects);
    if (node.type === 'generic_expression') {
      const selected = genericSelection(node);
      return selected ? hasSideEffects(selected) : associations(node).some(hasSideEffects);
    }
    return ['call_expression','assignment_expression','update_expression'].includes(node.type) || node.namedChildren.some(hasSideEffects);
  }
  function expression(node: Node | null | undefined, locals: ReadonlyMap<string, FlowLocal[]>, ranges: Map<string, {start:number;end:number; declaration:number}>, fn: string, depth = 0): Expr {
    const location = node ? locate(node) : locate(root);
    const unknown = (): Expr => ({ kind: 'unknown', location });
    if (!node || !present(node) || depth >= 48) return unknown();
    const nodeType = node.type;
    const expr = (value: Node | null | undefined) => expression(value, locals, ranges, fn, depth + 1);
    const field = (name: string) => expr(node.childForFieldName(name));
    // A VLA bound can have side effects even though the byte count is unknown.
    if (nodeType === 'sizeof_expression') {
      const sizes = sizeofBounds(node).filter(hasSideEffects);
      return sizes.length ? {kind:'unknown',children:sizes.map(expr),location} : unknown();
    }
    if (['alignof_expression','attribute_specifier','attribute_declaration'].includes(nodeType)) return unknown();
    if (nodeType === 'generic_expression') {
      const selected = genericSelection(node);
      if (selected) return expr(selected);
      // Preserve possible writes without guessing a callable result.
      const choices = associations(node);
      return choices.some(hasSideEffects) ? {kind:'unknown',children:[{kind:'choice',values:choices.map(expr),location}],location} : unknown();
    }
    if (nodeType === 'identifier') {
      const name = node.text, offset = node.startIndex;
      // Opaque macros can take a type where the C grammar expects an expression.
      if (builtinTypeKeyword.test(name)) return unknown();
      const candidates = (locals.get(name) ?? []).filter(local => {
        const range = ranges.get(local.id)!;
        return range.start <= offset && offset < range.end && (local.parameter !== undefined || range.declaration <= offset);
      });
      candidates.sort((a,b) => { const x=ranges.get(a.id)!,y=ranges.get(b.id)!; return (x.end-x.start)-(y.end-y.start) || y.declaration-x.declaration; });
      const selected:FlowLocal[]=[]; let hidden=false;
      for(const width of [...new Set(candidates.map(local=>{const range=ranges.get(local.id)!;return range.end-range.start;}))]){
        const level=candidates.filter(local=>{const range=ranges.get(local.id)!;return range.end-range.start===width;});
        const unconditional=level.find(local=>!local.conditions?.length);
        selected.push(...level.filter(local=>local.conditions?.length),...(unconditional?[unconditional]:[]));
        if(unconditional){hidden=true;break;}
      }
      return {kind:'name',name,localId:selected[0]?.id,alternatives:selected.length>1?selected.slice(1).map(local=>local.id):undefined,globalFallback:selected.length>0&&!hidden,location};
    }
    if (nodeType === 'number_literal' || nodeType === 'null') return {kind:'number',value:node.text,location};
    if (nodeType === 'parenthesized_expression') return expr(node.namedChildren[0]);
    if (nodeType === 'cast_expression') {
      const type = node.childForFieldName('type');
      return {kind:'cast', object:field('value'), typeName:type?.childForFieldName('declarator') ? undefined : type?.childForFieldName('type')?.text, location};
    }
    if (nodeType === 'pointer_expression') {
      const address = node.childForFieldName('operator')?.text === '&';
      let argument = node.childForFieldName('argument');
      // Only an explicit zero displacement preserves the pointer identity.
      while (argument?.type === 'parenthesized_expression') argument = argument.namedChildren[0];
      if (!address && argument?.type === 'binary_expression' && ['+','-'].includes(argument.childForFieldName('operator')?.text ?? '') &&
          /^0[uUlL]*$/.test(argument.childForFieldName('right')?.text ?? '')) argument = argument.childForFieldName('left');
      return {kind:address?'address':'dereference',object:expr(argument),location};
    }
    if (nodeType === 'field_expression') return {kind:'member',object:field('argument'),field:node.childForFieldName('field')!.text,arrow:node.childForFieldName('operator')?.text === '->',location};
    if (nodeType === 'subscript_expression') return {kind:'index',object:field('argument'),index:field('index'),location};
    if (nodeType === 'assignment_expression') {
      const right = node.childForFieldName('right');
      const value = right?.type === 'compound_literal_expression' ? right.childForFieldName('value') : right;
      return {kind:'assign',left:field('left'),right:expr(value),operator:node.childForFieldName('operator')?.text ?? '=',location};
    }
    if (nodeType === 'update_expression') return {kind:'assign',left:field('argument'),right:unknown(),operator:'update',location};
    if (nodeType === 'conditional_expression') return {kind:'sequence',values:[field('condition'),{kind:'choice',values:[field('consequence'),field('alternative')],location}],location};
    if (nodeType === 'binary_expression' && ['&&','||'].includes(node.childForFieldName('operator')?.text ?? '')) {
      if (!hasSideEffects(node.childForFieldName('right'))) return {
        kind:'unknown',children:hasSideEffects(node.childForFieldName('left'))?[field('left')]:undefined,location
      };
      // The left operand always runs; the right operand may be skipped. The
      // logical result is not the pointer value produced by either operand.
      return {kind:'sequence',values:[field('left'),{kind:'choice',values:[unknown(),
        {kind:'sequence',values:[field('right'),unknown()],location}],location}],location};
    }
    if (nodeType === 'comma_expression') return {kind:'sequence',values:node.namedChildren.map(expr),location};
    if (nodeType === 'call_expression') return {kind:'call',callee:field('function'),args:node.childForFieldName('arguments')!.namedChildren.filter(n=>n.type!=='comment').map(expr),key:`${fn}${namespace}:call:${node.startIndex}:${node.endIndex}`,location};
    if (nodeType === 'initializer_list') {
      const hasName = (n: Node): boolean => n.type === 'identifier' || n.namedChildren.some(hasName);
      const pathOf = (child: Node) => child.type === 'initializer_pair' ? child.childrenForFieldName('designator').flatMap<string | number>(designator=> {
        if (designator.type === 'field_designator' || designator.type === 'field_identifier') return [designator.type==='field_identifier'?designator.text:designator.namedChildren[0].text];
        const index=designator.namedChildren[0];
        if (designator.type!=='subscript_designator' || index?.type!=='number_literal') return ['*'];
        const value=index.text.replace(/[uUlL]+$/,'');
        const number=/^0[0-7]+$/.test(value)?parseInt(value,8):Number(value);
        return Number.isSafeInteger(number)&&number>=0?[number]:['*'];
      }) : [];
      const elements=node.namedChildren.filter(n=>n.type!=='comment'&&present(n));
      const enclosing=context?.(node)??[];
      // Compact registration syntax omits numeric values. Preserve the original
      // ordinal only in flat, unconditional lists without a designator cursor.
      const positions:number[]=[];
      const named=basic ? elements.filter((child,i)=>{
        if (!hasName(child.childForFieldName('value') ?? child)) return false;
        positions.push(i); return true;
      }) : elements;
      // A later zero can overwrite a registration. Keep possible conflicts,
      // including mixed positional entries, but omit unrelated numeric slots.
      const affected=basic && named.length!==elements.length && named.some(child=>child.type==='initializer_pair')
        ? new Set(named.map(child=>pathOf(child)[0])) : undefined;
      const children=affected ? elements.filter(child=>{
        const first=pathOf(child)[0];
        return first===undefined || first==='*' || affected.has(first);
      }) : named;
      const flat=basic && children.length>0 && elements.every(child=>child.type!=='initializer_pair' && child.type!=='initializer_list' &&
        !(context?.(child)??[]).some(label=>!enclosing.includes(label)));
      const guards=children.map(child=>(context?.(child)??[]).filter(condition=>!enclosing.includes(condition)));
      const labels=[...new Set(guards.flat().map(label=>label.replace(/^else of /,'')))];
      const entries=children.map((child,i)=>({
        ...(flat ? {position:positions[i]} : {}),
        path:pathOf(child), value:expr(child.type === 'initializer_pair'?child.childForFieldName('value'):child)
      }));
      if(!labels.length)return{kind:'initializer',entries,location};
      if(labels.length>5)return unknown();
      // Branch on whole lists: treating both .cb writes as sequential would
      // overwrite one candidate, and positional entries would shift indices.
      return{kind:'choice',values:Array.from({length:2**labels.length},(_,mask)=>({kind:'initializer' as const,
        entries:entries.filter((_,i)=>guards[i].every(label=>!!(mask&(1<<labels.indexOf(label.replace(/^else of /,''))))!==label.startsWith('else of '))),location})),location};
    }
    const effects:Node[]=[];
    function sideEffects(current:Node){
      if(current.type==='alignof_expression')return;
      if(current.type==='sizeof_expression'){sizeofBounds(current).forEach(sideEffects);return;}
      if(current.type==='generic_expression'){if(hasSideEffects(current))effects.push(current);return;}
      // Preserve conditional execution inside otherwise unmodeled arithmetic
      // or unary expressions instead of flattening their writes and calls.
      if(['call_expression','assignment_expression','update_expression'].includes(current.type) ||
        (current.type==='conditional_expression' || current.type==='binary_expression' && ['&&','||'].includes(current.childForFieldName('operator')?.text ?? '')) && hasSideEffects(current)){effects.push(current);return;}
      for(const child of current.namedChildren)sideEffects(child);
    }
    for(const child of node.namedChildren)sideEffects(child);
    return {kind:'unknown',children:effects.length?effects.map(expr):undefined,location};
  }
  // collect handles a whole function and returns at its definition. All other
  // declarations in this walk share the root's enclosing-function status.
  const withinFunction = root.type !== 'translation_unit' && !!ancestor(root, 'function_definition');
  const unmaskedUnit = !active && root.type === 'translation_unit';
  function collect(node: Node) {
    if (!present(node)) return;
    if (node.type === 'function_definition' && !isNamespaceBlock(node)) {
      const name = declarator(node.childForFieldName('declarator')!).name, body=node.childForFieldName('body'); if(!name||!body)return;
      const id=`${locationKey(locate(name))}#${locate(name).start}`, locals:FlowLocal[]=[], ranges=new Map<string,{start:number;end:number; declaration:number}>(), params:string[]=[];
      const outerParams=ancestor(name,'function_declarator')?.childForFieldName('parameters');
      const functionConditions=context?.(name)??[];
      const persistentNames=new Map<string,number>();
      function record(current: Node, nodeType: string, enclosing: Node, parameters?: Node) {
        for(const child of current.childrenForFieldName('declarator')) {
          const target=child.type==='init_declarator'?child.childForFieldName('declarator')!:child, info=declarator(target); if(!info.name||(info.functionLike&&current.type!=='parameter_declaration'))continue;
          if(parameters && parameters.id!==outerParams?.id)continue;
          const parameter=nodeType==='parameter_declaration'?params.length:undefined;
          const scope=parameter===undefined?enclosing:node;
          const persistent=current.namedChildren.some(child=>child.type==='storage_class_specifier'&&child.text==='static');
          const location=locate(info.name),key=location.start+':'+info.name.text,ordinal=persistentNames.get(key)??0;
          if(persistent)persistentNames.set(key,ordinal+1);
          const localId=persistent?`${id}:static:${key}:${ordinal}`:`${id}${namespace}:local:${info.name.startIndex}:${info.name.text}`;
          const type=declaredType(current,target,uri);
          if(type?.id){const typeNode=current.childForFieldName('type')!,typeName=typeNode.childForFieldName('name');type.id=typeName?`${locationKey(locate(typeName))}#${locate(typeName).start}`:`${locationKey(locate(typeNode))}#${locate(typeNode).start}:aggregate`;}
          locals.push({id:localId,name:info.name.text,location,type,scope:{start:locate(scope).start,end:locate(scope).end},parameter,persistent,
            conditions:parameter!==undefined?[]:(context?.(info.name)??[]).filter(condition=>!functionConditions.includes(condition))});
          ranges.set(localId,{start:scope.startIndex,end:scope.endIndex,declaration:info.name.startIndex});if(parameter!==undefined)params.push(localId);
        }
      }
      function declarations(current: Node, enclosing: Node, parameters?: Node) {
        if(!present(current))return;
        const nodeType = current.type;
        if(nodeType==='function_definition' && current.id!==node.id)return;
        if(nodeType === 'compound_statement' || nodeType === 'for_statement') enclosing = current;
        if(nodeType === 'parameter_list') parameters = current;
        if (nodeType === 'declaration' || nodeType === 'parameter_declaration') record(current, nodeType, enclosing, parameters);
        for(const child of current.namedChildren)declarations(child, enclosing, parameters);
      }
      // Old-style declarations precede the body. A definition in a statement
      // expression can inherit a compound or loop scope outside the function.
      let enclosing = node, inheritedParameters: Node | undefined;
      for (let parent = node.parent; parent && parent.type !== 'translation_unit'; parent = parent.parent) {
        if (enclosing === node && (parent.type === 'compound_statement' || parent.type === 'for_statement')) enclosing = parent;
        if (!inheritedParameters && parent.type === 'parameter_list') inheritedParameters = parent;
      }
      if (active) declarations(node, enclosing, inheritedParameters);
      else {
        // Native preorder filters out expression nodes. Track lexical ranges
        // for declarations inside loops, parameters and statement expressions.
        const scopes = [{ end: Infinity, enclosing, parameters: inheritedParameters }];
        let nestedEnd = -1;
        for (const current of node.descendantsOfType(['function_definition', 'compound_statement', 'for_statement',
          'parameter_list', 'declaration', 'parameter_declaration'])) {
          if (current.id === node.id || current.startIndex < nestedEnd) continue;
          const type = current.type;
          if (type === 'function_definition') { nestedEnd = current.endIndex; continue; }
          while (current.startIndex >= scopes[scopes.length - 1].end) scopes.pop();
          const scope = scopes[scopes.length - 1];
          if (type === 'declaration' || type === 'parameter_declaration') record(current, type, scope.enclosing, scope.parameters);
          else scopes.push({ end: current.endIndex,
            enclosing: type === 'parameter_list' ? scope.enclosing : current,
            parameters: type === 'parameter_list' ? current : scope.parameters });
        }
      }
      const localsByName = new Map<string, FlowLocal[]>();
      for (const local of locals) {
        const matching = localsByName.get(local.name);
        if (matching) matching.push(local);
        else localsByName.set(local.name, [local]);
      }
      const expr=(value:Node|null|undefined)=>expression(value,localsByName,ranges,id);
      const hasRegistrationEffect=(value:Node):boolean=>{
        if (value.type==='call_expression'||value.type==='assignment_expression') return true;
        if (value.type==='update_expression') {
          let target=value.childForFieldName('argument');
          while (target?.type==='parenthesized_expression') target=target.namedChildren[0];
          if (target?.type==='field_expression') return true;
          // A typedef may hide a pointer. Retain such updates without building
          // expression graphs for ordinary scalar increments.
          if (target?.type==='identifier' && localsByName.get(target.text)?.some(({type})=>
            type?.layers[0]==='pointer' || type && !type.layers.length && !type.tag && identifier.test(type.name) &&
              !builtinTypeKeyword.test(type.name) && !/^(?:u?int\d+_t|size_t|ptrdiff_t|bool)$/.test(type.name))) return true;
        }
        return value.namedChildren.some(hasRegistrationEffect);
      };
      let structuralConditions=new Set<string>();
      const guarded=(anchor:Node|undefined,result:Statement[]):Statement[]=>{
        if(!namespace||!anchor||!(context?.(anchor)??[]).some(condition=>!functionConditions.includes(condition)&&!structuralConditions.has(condition)))return result;
        return[{kind:'branch',condition:{kind:'unknown',location:locate(anchor)},then:result,otherwise:[]}];
      };
      function indexGuard(condition: Node | null, label?: Node): Extract<Statement, {kind:'branch'}>['indexGuard'] {
        if (!condition || basic) return;
        if (condition.type === 'parenthesized_expression') return indexGuard(condition.namedChildren[0], label);
        if (!label) {
          const operator = condition.childForFieldName('operator')?.text;
          if (operator === '&&') {
            const left = indexGuard(condition.childForFieldName('left')), right = indexGuard(condition.childForFieldName('right'));
            if (left && right && left.local === right.local) left.values.push(...right.values);
            return left ?? right;
          }
          if (operator !== '!=') return;
          const value = condition.childForFieldName('right');
          const guard = value && indexGuard(condition.childForFieldName('left'), value);
          return guard ? { ...guard, exclude: true } : undefined;
        }
        if (condition.type !== 'identifier' || !['identifier','number_literal'].includes(label.type)) return;
        const selector = expr(condition);
        if (selector.kind === 'name' && selector.localId && !selector.alternatives && !selector.globalFallback)
          return { local: selector.localId, values: [expr(label)] };
      }
      function statements(current:Node|null|undefined):Statement[] {
        if(!current||!present(current))return[];
        const statementType = current.type;
        if(statementType==='function_definition')return[];
        if(['alignof_expression','type_definition','preproc_def','preproc_function_def','preproc_include','preproc_call'].includes(statementType))return[];
        if(statementType==='return_statement')return guarded(current,[{kind:'return',value:expr(current.namedChildren[0])}]);
        if(statementType==='declaration')return current.childrenForFieldName('declarator').flatMap(child=>{
          const value=child.childForFieldName('value'), target=child.childForFieldName('declarator'),name=target&&declarator(target).name;
          if(!name)return[];
          const own=locals.find(local=>ranges.get(local.id)?.declaration===name.startIndex);
          if(own?.persistent){initializers.push({id:own.id,value:value?expr(value):{kind:'initializer',entries:[],location:own.location},location:value?locate(value):own.location});return[];}
          if(!value)return[];
          const left:Expr={kind:'name',name:name.text,localId:own?.id,location:locate(name)};
          return guarded(name,[{kind:'expression' as const,value:{kind:'assign' as const,left,right:expr(value),operator:'=',location:locate(child)}}]);
        });
        if(statementType==='expression_statement')return current.namedChildren.filter(n=>n.type!=='comment'&&(!basic||hasRegistrationEffect(n))).flatMap(n=>guarded(n,[{kind:'expression',value:expr(n)}]));
        if(statementType==='if_statement'){
          const condition = current.childForFieldName('condition');
          const guard = indexGuard(condition);
          const index = guard && !condition?.descendantsOfType(['assignment_expression','update_expression','pointer_expression']).length ? guard : undefined;
          return [{kind:'branch',condition:expr(condition),indexGuard:index,then:statements(current.childForFieldName('consequence')),otherwise:statements(current.childForFieldName('alternative'))}];
        }
        if(statementType==='switch_statement'){
          // A preprocessor directive can leave subsequent case statements as
          // siblings of the label in Tree-sitter's switch body.
          const cases:Node[][]=[], labels:(Node|null)[]=[];
          for(const child of current.childForFieldName('body')?.namedChildren??[]){
            if(child.type==='case_statement'){
              const label=child.childForFieldName('value');
              labels.push(label);
              cases.push(child.namedChildren.filter(node=>node.id!==label?.id));
            }else cases.at(-1)?.push(child);
          }
          const arms=cases.map(nodes=>{
            const stop=nodes.findIndex(node=>node.type==='break_statement');
            return {body:statementList(stop<0?nodes:nodes.slice(0,stop)),stops:stop>=0};
          });
          // Preserve case boundaries without expanding fall-through paths.
          if(basic)return arms.map(arm=>({kind:'branch',condition:{kind:'unknown',location:locate(current)},then:arm.body,otherwise:[]}));
          let otherwise:Statement[]=[],path:Statement[]=[];
          for(const arm of arms.reverse()){
            path=arm.stops?arm.body:arm.body.concat(path);
            const label = labels.pop();
            const guard = label ? indexGuard(current.childForFieldName('condition'), label) : undefined;
            otherwise=[{kind:'branch',condition:{kind:'unknown',location:locate(current)},indexGuard:guard,then:path,otherwise}];
          }
          return[{kind:'expression',value:expr(current.childForFieldName('condition'))},...otherwise];
        }
        if(['while_statement','do_statement','for_statement'].includes(statementType)){
          const init=current.childForFieldName('initializer'),update=current.childForFieldName('update');
          const before=init?(init.type==='declaration'?statements(init):[{kind:'expression' as const,value:expr(init)}]):[];
          const condition = current.childForFieldName('condition'), body = statements(current.childForFieldName('body'));
          const loop: Extract<Statement,{kind:'loop'}> = {kind:'loop',condition:expr(condition),body};
          if (statementType !== 'do_statement' && condition && literalCondition(condition) === false) loop.zeroIterations = true;
          // Keep the source and destination indices correlated in simple table copies.
          const start = before.length === 1 && before[0].kind === 'expression' && before[0].value;
          if (!basic && start && start.kind === 'assign' && start.operator === '=' && start.left.kind === 'name' && start.left.localId &&
              start.right.kind === 'number' && /^0[uUlL]*$/.test(start.right.value) && condition?.childForFieldName('operator')?.text === '<' &&
              condition.childForFieldName('left')?.text === start.left.name && update?.type === 'update_expression' &&
              update.childForFieldName('operator')?.text === '++' && update.childForFieldName('argument')?.text === start.left.name) {
            const local = start.left.localId;
            const indexed = (e: Expr) => e.kind === 'index' && e.index.kind === 'name' && e.index.localId === local;
            if (body.length && body.every(s => s.kind === 'expression' && s.value.kind === 'assign' && s.value.operator === '=' &&
                indexed(s.value.left.kind === 'member' ? s.value.left.object : s.value.left) && indexed(s.value.right)) &&
                !current.childForFieldName('body')?.descendantsOfType(['break_statement','continue_statement','call_expression','update_expression']).length)
              loop.copyRange = {local, limit:expr(condition.childForFieldName('right'))};
          }
          if (update) body.push({kind:'expression',value:expr(update)});
          return [...before, loop];
        }
        if(['preproc_if','preproc_elif','preproc_ifdef','preproc_elifdef'].includes(statementType)){
          const alternative=current.childForFieldName('alternative'),condition=current.childForFieldName('condition')??current.childForFieldName('name');
          const yes=current.namedChildren.filter(c=>c.id!==alternative?.id&&c.id!==condition?.id).flatMap(statements),no=statements(alternative);
          const literal=condition?.text.replace(/[()\s]/g,'');
          if(skipInactive && (literal==='0'||literal==='1'))return literal==='0'?no:yes;
          return[{kind:'branch',condition:{kind:'unknown',location:locate(current)},then:yes,otherwise:no}];
        }
        if(statementType.endsWith('_expression'))return basic&&!hasRegistrationEffect(current)?[]:[{kind:'expression',value:expr(current)}];
        return statementList(current.namedChildren);
      }
      function statementList(nodes:Node[]):Statement[]{
        const children=nodes.filter(child=>child.type!=='comment'),result:Statement[]=[];
        for(let n=0;n<children.length;n++){
          const split=splitStatement(children[n],children[n+1]);
          if(split){result.push(...completeSplit(children[n],split),...(split.trailing??[]).flatMap(statements));if(!split.embeddedEndif)n++;}else result.push(...statements(children[n]));
        }
        return result;
      }
      function completeSplit(current:Node,split:SplitStatement):Statement[]{
        if(split.prefix?.has(current.id))return statements(current);
        const mode=split.headers.get(current.id);
        if(mode){
          const previous=structuralConditions;structuralConditions=new Set([...previous,...(context?.(current)??[])]);
          const result:Statement[]=[{kind:'branch',condition:expr(current.childForFieldName('condition')),then:statements(mode==='body'?split.shared:current.childForFieldName('consequence')),otherwise:mode==='else'?statements(split.shared):statements(split.sharedAlternative)}];
          structuralConditions=previous;return result;
        }
        const condition=current.childForFieldName('condition')??current.childForFieldName('name'),alternative=current.childForFieldName('alternative');
        const literal=condition && literalCondition(condition);
        if(skipInactive && literal===false)return alternative?completeSplit(alternative,split):statements(split.shared);
        if(!alternative && !split.sharedAlternative && condition && (!skipInactive || typeof literal !== 'boolean')){
          const header=current.namedChildren.find(child=>split.headers.get(child.id)==='body');
          if(header){
            const effects=current.namedChildren.filter(child=>split.prefix?.has(child.id))
              .flatMap(child=>child.namedChildren.filter(n=>n.type!=='comment' && (!basic||hasRegistrationEffect(n))).map(expr));
            effects.push(expr(header.childForFieldName('condition')));
            return[{kind:'branch',optionalGuard:true,condition:effects.length===1?effects[0]:{kind:'sequence',values:effects,location:locate(current)},
              then:statements(split.shared),otherwise:[]}];
          }
        }
        const yes=current.namedChildren.filter(child=>child.id!==condition?.id&&child.id!==alternative?.id&&child.type!=='comment'&&!split.errors.has(child.id)&&!split.trailing?.some(tail=>tail.id===child.id)).flatMap(child=>completeSplit(child,split));
        if(current.type==='preproc_else' || skipInactive && literal===true)return yes;
        const no=alternative?completeSplit(alternative,split):statements(split.shared);
        return[{kind:'branch',condition:{kind:'unknown',location:locate(current)},then:yes,otherwise:no}];
      }
      const entry: Statement[] = parameterBounds(outerParams).filter(hasSideEffects).map(size => ({kind:'expression',value:expr(size)}));
      programs.push({id,locals,params,body:entry.concat(statements(body))});return;
    }
    if(node.type==='declaration' && !withinFunction)for(const child of node.childrenForFieldName('declarator')){
      const value=child.childForFieldName('value'),target=child.childForFieldName('declarator'),name=target&&declarator(target).name;
      if(value&&name)initializers.push({id:`${locationKey(locate(name))}#${locate(name).start}`,value:expression(value,new Map(),new Map(),'global'),location:locate(value)});
    }
    if (!unmaskedUnit) for(const child of node.namedChildren)collect(child);
  }
  if (unmaskedUnit) {
    // Tree-sitter enumerates matching declarations in source order. Functions
    // collect their own locals, including declarations inside compound bodies.
    let functionEnd = -1;
    for (const node of root.descendantsOfType(['function_definition', 'declaration'])) {
      if (node.startIndex < functionEnd) continue;
      if (node.type === 'function_definition' && !isNamespaceBlock(node)) functionEnd = node.endIndex;
      collect(node);
    }
  } else collect(root);
  return {programs,initializers};
}
