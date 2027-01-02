// Each function phase has its own allowance; project usage includes both phases.
export interface AnalysisWorkLimits { functionWork: number; projectWork: number }
export const defaultWorkLimits: AnalysisWorkLimits = { functionWork: 100_000, projectWork: 1_000_000 };
export interface AnalysisWorkUsage { macros: number; callbacks: number; total: number }
type WorkResult = 'ok' | 'function-limit' | 'project-limit';
const extraCallbackBatches = 3;

export class AnalysisWorkBudget {
  private project: AnalysisWorkUsage = {macros: 0, callbacks: 0, total: 0};
  private functions = new Map<string, AnalysisWorkUsage>();
  private readonly limits: AnalysisWorkLimits;
  // An explicitly supplied copy of the defaults still requests hard function limits.
  readonly selective: boolean;
  private readonly callbackLimits = new Map<string, number>();
  private readonly recovery = { functions: 0, batches: 0, work: 0 };
  constructor(limits?: AnalysisWorkLimits, readonly progressive = false) {
    this.limits = limits ?? defaultWorkLimits;
    this.selective = progressive && limits === undefined;
  }
  consumeProject(units = 1, phase: 'macros' | 'callbacks' = 'macros'): 'ok' | 'project-limit' {
    this.project[phase] += units; this.project.total += units;
    return this.projectExhausted ? 'project-limit' : 'ok';
  }
  consume(id: string, units?: number, phase?: 'macros' | 'callbacks'): WorkResult;
  consume(id: string, units: number, phase: 'callbacks', allowBatch: (() => boolean) | undefined): WorkResult | 'stopped';
  consume(id: string, units = 1, phase: 'macros' | 'callbacks' = 'callbacks', allowBatch?: () => boolean): WorkResult | 'stopped' {
    const work = this.functions.get(id) ?? {macros: 0, callbacks: 0, total: 0};
    let limit = this.limits.functionWork;
    if (phase === 'callbacks' && this.selective && work.callbacks + units > limit) {
      const granted = this.continueCallbacks(id, work.callbacks, work.callbacks + units, allowBatch);
      if (granted === undefined) return 'stopped';
      limit = granted;
    }
    this.functions.set(id, work); work[phase] += units; work.total += units;
    this.project[phase] += units; this.project.total += units;
    return this.projectExhausted ? 'project-limit' : work[phase] > limit ? 'function-limit' : 'ok';
  }
  // The caller checks cancellation and memory at each new batch boundary.
  // Share one extra project batch, charging only the overflow actually admitted.
  private continueCallbacks(id: string, used: number, next: number, allowBatch?: () => boolean) {
    const base = this.limits.functionWork, paidThrough = Math.max(base, used);
    let granted = this.callbackLimits.get(id) ?? base;
    if (used > granted) return granted;
    const ceiling = Math.min(base * (1 + extraCallbackBatches), paidThrough + this.remainingCallbackWork);
    if (!allowBatch || next > ceiling) {
      if (used > base) this.recovery.functions--;
      const limit = allowBatch ? ceiling : paidThrough;
      this.callbackLimits.set(id, limit);
      return limit;
    }
    if (next > granted) {
      const batches = Math.ceil((next - granted) / base);
      for (let n = 0; n < batches; n++) if (!allowBatch()) return undefined;
      this.recovery.batches += batches;
      if (used <= base) this.recovery.functions++;
      granted = Math.min(ceiling, granted + batches * base);
      this.callbackLimits.set(id, granted);
    }
    this.recovery.work += next - paidThrough;
    return granted;
  }
  get projectExhausted() { return !this.progressive && this.project.total > this.limits.projectWork; }
  get batches() { return Math.max(1, Math.ceil(this.project.total / this.limits.projectWork)); }
  get callbackRecovery() { return this.recovery.batches ? {...this.recovery} : undefined; }
  private get remainingCallbackWork() { return this.limits.projectWork - this.recovery.work; }
  callbackMaximum(id: string) {
    const granted = this.callbackLimits.get(id);
    if (granted === undefined) return this.limits.functionWork;
    // Other functions may have spent the shared allowance since the last grant.
    return Math.min(granted, this.functions.get(id)!.callbacks + this.remainingCallbackWork);
  }
  exhausted(id: string) {
    const used = this.functions.get(id)?.callbacks ?? 0;
    return used > this.limits.functionWork && used > (this.callbackLimits.get(id) ?? this.limits.functionWork);
  }
  usage(id?: string): AnalysisWorkUsage { return {...(id === undefined ? this.project : this.functions.get(id) ?? {macros: 0, callbacks: 0, total: 0})}; }
  get maximum() { return {...this.limits}; }
}
