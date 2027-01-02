export type Kind = 'function' | 'variable' | 'type' | 'macro' | 'unknown';
export interface FileAnalysisPolicy { expandMacros: boolean; propagateCallbacks: boolean }
export type RelationMode = 'references' | 'callers' | 'callees' | 'both';
export type CalleeSort = 'name' | 'source';
export type CallKind = 'direct' | 'macro' | 'indirect' | 'unresolved' | 'expanded' | 'inferred' | 'ai-candidate' | 'user-confirmed' | 'registered';
export type Access = 'read' | 'write' | 'readwrite' | 'address';
export type AccessFilter = 'all' | Access;
export interface CType {
  name: string; tag?: 'struct' | 'union' | 'enum'; id?: string;
  layers: ('pointer' | 'array' | 'function')[];
}
export type TypedExpression =
  | { kind: 'identifier'; name: string; location: Location }
  | { kind: 'type'; type: CType; location: Location; scope?: { start: number; end: number } }
  | { kind: 'member'; object: TypedExpression; name: string; arrow: boolean }
  | { kind: 'position'; object: TypedExpression; index: number }
  | { kind: 'call'; object: TypedExpression }
  | { kind: 'index'; object: TypedExpression; initializer?: boolean }
  | { kind: 'dereference' | 'address'; object: TypedExpression };
export interface Location {
  context?: string;
  uri: string; start: number; end: number; line: number; column: number;
  endLine: number; endColumn: number;
}
export interface SymbolRecord {
  signature?: { parameters?: string[]; result?: string; variadic: boolean };
  id: string; name: string; kind: Kind; location: Location; extent: Location;
  definition: boolean; storage: 'static' | 'global' | 'local';
  scope?: { start: number; end: number }; conditions: string[]; pointer: boolean;
  type?: CType; aggregate?: CType['tag']; memberOf?: string; containerName?: string;
  anonymousMemberOf?: string;
}
export interface ReferenceRecord {
  manual?: { overrideKey: string; originalTargetId: string; originalTargetName?: string };
  analysis?: { status: 'pending' | 'complete' | 'out-of-scope' | 'missing-definition' | 'work-limit' | 'memory-limit' | 'cancelled' | 'unresolved'; reasons: string[] };
  id: string; name: string; kind: 'call' | 'reference' | 'declaration';
  location: Location; ownerId?: string; functionId?: string; targetId?: string; access?: Access; conditions: string[]; indirect?: boolean;
  member?: Extract<TypedExpression, { kind: 'member' }>;
  expansion?: { chain: { name: string; location: Location }[]; text: string };
  callKind?: CallKind;
  macroIds?: string[];
  macroUncertain?: boolean;
  flowKey?: string;
  // Syntax on an ordinary identifier, independent of its current binding.
  written?: { registration: string; uncertainty?: string } |
    { callee: string; position: number; location: Location; conditional?: boolean };
  inference?: { expression: string; evidence: { location: Location; reason: string }[]; incomplete: boolean; reasons: string[] };
  argument?: { callee: string; position: number; location: Location; inferred?: boolean };
  unresolvedKind?: Kind;
}
export interface CallbackTargets {
  location: Location; expression: string; targets: SymbolRecord[]; localTargetIds: string[];
  incomplete: boolean; reasons: string[];
}
export type FlowExpression = { location: Location } & (
  | { kind: 'name'; name: string; localId?: string; alternatives?: string[]; globalFallback?: boolean }
  | { kind: 'number'; value: string }
  | { kind: 'member'; object: FlowExpression; field: string; arrow: boolean }
  | { kind: 'index'; object: FlowExpression; index: FlowExpression }
  | { kind: 'address' | 'dereference'; object: FlowExpression }
  | { kind: 'cast'; object: FlowExpression; typeName?: string }
  | { kind: 'choice' | 'sequence'; values: FlowExpression[] }
  | { kind: 'assign'; left: FlowExpression; right: FlowExpression; operator: string }
  | { kind: 'call'; callee: FlowExpression; args: FlowExpression[]; key: string }
  | { kind: 'initializer'; entries: { path: (string | number)[]; value: FlowExpression; position?: number }[] }
  | { kind: 'unknown'; children?: FlowExpression[]; reason?: string });
export type FlowStatement =
  | { kind: 'expression' | 'return'; value: FlowExpression }
  | { kind: 'branch'; condition: FlowExpression; then: FlowStatement[]; otherwise: FlowStatement[]; optionalGuard?: true;
      indexGuard?: { local: string; values: FlowExpression[]; exclude?: true } }
  | { kind: 'loop'; condition: FlowExpression; body: FlowStatement[]; zeroIterations?: true; copyRange?: { local: string; limit: FlowExpression } };
export interface FlowLocal { id: string; name: string; type?: CType; location: Location; scope: { start: number; end: number }; parameter?: number; conditions?: string[]; persistent?: boolean }
export interface FlowProgram { id: string; locals: FlowLocal[]; params: string[]; body: FlowStatement[]; incomplete?: string[] }
export interface GlobalInitializer { id: string; value: FlowExpression; location: Location }
export interface MacroBranch { key: string; value: boolean; condition: string; includeGuard?: boolean }
export interface MacroDefinition {
  opaque?: boolean;
  name: string; parameters?: string[]; variadic?: string; body: string;
  location: Location; conditions: string[]; branches?: MacroBranch[];
}
export type PreprocessorEvent =
  | { kind: 'define'; location: Location; conditions: string[]; branches?: MacroBranch[]; macro: MacroDefinition }
  | { kind: 'undef'; location: Location; conditions: string[]; branches?: MacroBranch[]; name: string }
  | { kind: 'include'; location: Location; conditions: string[]; branches?: MacroBranch[]; path: string; system: boolean };
export interface FunctionBody { id: string; location: Location; body: Location; signature?: import('./signature-macros').Signature }
export interface CallbackFallback {
  sites: number;
  withTargets: number;
  added: number;
  unmatched?: number;
}
export function orderedCallbackLimit(message: string) {
  return message.startsWith('Callback function work limit reached') ||
    message.startsWith('Callback alias work limit reached') || message.startsWith('Callback loop propagation limit:');
}
export interface CallbackProgress {
  stage: 'setup' | 'initializers' | 'propagation' | 'candidates' | 'registrations' | 'queue';
  elapsedMs: number; round: number; maxRounds: number;
  functionsDone: number; functionsTotal: number; evaluations: number;
  symbol?: string; scopeElapsedMs: number; scopeEvaluations: number;
  outcome?: 'completed' | 'time' | 'memory' | 'work' | 'cancelled' | 'limited';
  cached?: boolean;
  workBatches?: number;
  callbackRecovery?: {functions: number; batches: number; work: number};
}
export interface QueueAnalysisSummary {
  checks: number; runs: number; added: number; limited: number;
  limits?: Partial<Record<'depth' | 'path' | 'evidence' | 'project', number>>;
  outcome: 'completed' | 'skipped' | 'work' | 'memory' | 'cancelled';
}
export const callbackPropagationLimit = 'Callback propagation limit: 12 project passes; targets may be incomplete';
export interface CallbackAnalysisOptions {
  preservePropagationLimit?: boolean;
  onQueueStart?: () => void;
  onQueue?: (summary: QueueAnalysisSummary) => void;
  // The worker creates a new identity for each request, never across edits.
  registrationSession?: object;
  archivedFlowWeight?: number;
  onFileProgress?: () => void;
  storageLimit?: number;
  workLimits?: import('./analysis-budget').AnalysisWorkLimits;
  workBudget?: import('./analysis-budget').AnalysisWorkBudget;
  shouldCancel?: () => boolean;
  onProgress?: (progress: CallbackProgress) => void;
  now?: () => number;
}
// Legacy snapshots attached every overflow warning to an arbitrary file.
export const omittedCallbackLocations = ' (additional locations omitted; 64 diagnostic records retained)';
// Current snapshots retain one warning per source and cause beyond the sample cap.
export const omittedCallbackSamples = ' (additional examples omitted)';
export const omittedProjectCallbackSample = ' (project example omitted)';
export interface CallbackDiagnostic {
  kind: 'memory' | 'time' | 'work' | 'mutation' | 'loop' | 'array' | 'propagation' | 'cancelled';
  stage: CallbackProgress['stage'];
  message: string; location?: Location; symbol?: string;
  elapsedMs: number; scopeElapsedMs: number;
  evaluations: number; scopeEvaluations: number; slots?: number;
  work?: { project: import('./analysis-budget').AnalysisWorkUsage; scope: import('./analysis-budget').AnalysisWorkUsage; limits: import('./analysis-budget').AnalysisWorkLimits; batches?: number };
  storage?: { operation: 'write' | 'branch-join' | 'call-effects' | 'function-effects' | 'ordered-region' | 'reachable-regions' | 'function-regions';
    retained: number; omitted: string; sample: string[] };
  costs?: { symbol: string; location?: Location; runs: number; cacheHits: number; evaluations: number; elapsedMs: number; invalidations?: Partial<Record<'first-run' | 'parameters' | 'heap' | 'callees' | 'regions' | 'shapes', number>> }[];
}
export interface BuildMacroSummary {
  macros: { name: string; body: string }[];
  macrosTruncated: boolean;
}
export interface FileAnalysis {
  enumValues?: { location: Location; entries: [string, number][] }[];
  context?: { profileId: string; unitId: string; key: string; headerVisits?: number; configurationFingerprint?: string; preprocessingFingerprint?: string;
    prepared: import('./preprocessor-context').PreparedOccurrence; macroSummary?: BuildMacroSummary };
  analysisPolicy?: FileAnalysisPolicy;
  writtenRoles?: true;
  uri: string; text: string; symbols: SymbolRecord[]; references: ReferenceRecord[];
  includes: string[]; issues: string[]; systemIncludes?: string[]; includeSites?: { start: number; system: boolean; conditional: boolean }[];
  preprocessor?: PreprocessorEvent[]; functions?: FunctionBody[];
  macroUndefs?: [name: string, start: number, conditional: boolean][] | null;
  pendingSignatures?: { skipInactive: boolean };
  splitStatements?: {start: number; end: number}[];
  inactive?: { start: number; end: number }[];
  directives?: { start: number; end: number; separator?: true }[];
  guard?: { name: string; condition: string; end?: number };
  projectScoped?: boolean;
  macroOrigins?: string[];
  expandMacros?: boolean;
  programs?: FlowProgram[]; initializers?: GlobalInitializer[];
  packedRegistrations?: { programCount: number; registrationPrograms?: Uint8Array; registrationInitializers?: Uint8Array; statementConditions?: Uint8Array };
  registrationPrograms?: FlowProgram[]; registrationInitializers?: GlobalInitializer[];
  argumentPrograms?: FlowProgram[];
  functionArguments?: ReferenceRecord[];
  callbackRegistrations?: ReferenceRecord[];
  callbackDiagnostics?: CallbackDiagnostic[];
  callbackFallback?: CallbackFallback;
  statementConditions?: { start: number; conditions: string[] }[];
}
// Navigation snapshots carry only the inherited definitions used in AI prompts.
// Keep their order and bounds identical when inspecting full analysis facts.
export function inheritedMacroSummary(context: NonNullable<FileAnalysis['context']>): BuildMacroSummary {
  if (context.macroSummary) return context.macroSummary;
  const macros: BuildMacroSummary['macros'] = [];
  let macrosTruncated = false;
  for (const event of context.prepared.timeline ?? []) {
    if (!event.inherited || event.value.kind !== 'define') continue;
    if (macros.length === 16) { macrosTruncated = true; break; }
    const { name, body } = event.value.macro;
    if (name.length > 64 || body.length > 128) { macrosTruncated = true; continue; }
    macros.push({ name, body });
  }
  return { macros, macrosTruncated };
}
// A paged table may decode into a different array on each read. Revisions
// that share its accessor still publish exactly the same symbols.
export function symbolRevision(file: FileAnalysis): object {
  return Object.getOwnPropertyDescriptor(file, 'symbols')?.get ?? file.symbols;
}
export const fileKey = (file: FileAnalysis) => file.context?.key ?? file.uri;
export const locationKey = (location: Location) => location.context ?? location.uri;
export function symbolNameRank(name: string, query: string, foldedQuery: string) {
  if (name === query) return 0;
  const folded = name.toLowerCase(), start = folded.indexOf(foldedQuery);
  return folded === foldedQuery ? 1 : start === 0 ? 2 : start > 0 ? 3 : -1;
}
export interface RelationSite extends ReferenceRecord { ambiguous: boolean; candidates: string[] }
export interface GraphLinks { root: string; sources: string[]; symbols: [string, string][] }
export interface RelationGroup {
  key: string; symbol?: SymbolRecord; name: string; kind: Kind; sites: RelationSite[]; callKind?: CallKind;
  definitionCandidates?: SymbolRecord[];
}
export interface GraphNode {
  key: string; symbolId?: string; name: string; kind: Kind; location: Location;
  definition?: boolean;
  callKind?: CallKind;
  direction?: 'callers' | 'callees';
  containerName?: string;
  definitionCandidates?: (Pick<SymbolRecord, 'id' | 'location' | 'conditions'> & { definition?: boolean; cycle?: boolean })[];
  conditions: string[]; sites: Omit<RelationSite, 'candidates'>[]; children: GraphNode[];
  cycle: boolean; expanded: boolean; ambiguous: boolean;
}
export interface GraphData { root: GraphNode; callers?: GraphNode[]; truncated: boolean; omittedDirect?: Partial<Record<Exclude<RelationMode, 'both'>, number>> }
