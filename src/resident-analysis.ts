import { defaultWorkLimits } from './analysis-budget';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { AnalysisCache, PinnedRecord } from './analysis-cache';
import { affectedSources, snapshotDependencies, SnapshotDependencies } from './snapshot-dependencies';
import { FileAnalysis } from './model';
import { localNames } from './worker-references';

export interface FileCounts { sourceChars: number; references: number; programs: number; macroFiles: number }
export function fileCounts(file: FileAnalysis): FileCounts {
  return { sourceChars: file.text.length, references: file.references.length, programs: file.programs?.length ?? 0,
    macroFiles: Number(file.expandMacros !== false) };
}

export function flowWeight(file: FileAnalysis) {
  return file.analysisPolicy?.propagateCallbacks === false ? 0 :
    file.programs?.reduce((sum, p) => sum + 1 + localNames(p).length, 0) ?? 0;
}

export interface ArchivedFile {
  id: number; stamp: number; page: PinnedRecord; counts: FileCounts; weight?: number;
  callbackSamples?: number;
}

// An archived entry owns the exact bytes published for this version. Its old
// dependencies must survive deletion and renaming until the next publication.
export class ResidentAnalysis {
  files = new Map<string, ArchivedFile>();
  dependencies = new Map<string, SnapshotDependencies>();
  validated = false;
  workLimited = false;
  callbacks = true;
  sparse = false;
  recordMode() {
    let weight = 0;
    for (const held of this.files.values()) weight += held.weight ?? 0;
    this.sparse = weight > Math.min(defaultWorkLimits.projectWork, defaultWorkLimits.functionWork);
  }
  private pins?: Map<string, PinnedRecord>;
  private attempted = false;

  pin(cache: AnalysisCache, scratch: string, checkpoint: () => void) {
    if (!this.attempted) {
      this.attempted = true;
      this.pins = cache.pin(scratch, checkpoint, true);
      this.workLimited = !!this.pins && cache.workLimited;
    }
    return this.pins;
  }
  hasPublishedOrder(versions: readonly [string, number, number][]) {
    if (this.pins?.size !== versions.length) return false;
    let i = 0;
    for (const key of this.pins.keys()) if (versions[i++][0] !== key) return false;
    return true;
  }
  previousPage(uri: string) { return this.pins?.get(uri); }
  async clear() {
    const first = this.pins?.values().next().value;
    if (first) await rm(path.dirname(first.filename), { recursive: true, force: true }).catch(() => {});
    this.pins = undefined; this.attempted = false;
    this.files.clear(); this.dependencies.clear(); this.validated = false; this.workLimited = false;
  }
  select(raw: ReadonlyMap<string, {file: FileAnalysis}>, callbacks: boolean) {
    if (!this.validated || callbacks !== this.callbacks) return;
    const edits = new Map<string, SnapshotDependencies | undefined>();
    for (const uri of this.dependencies.keys()) if (!this.files.has(uri) && !raw.has(uri)) edits.set(uri, undefined);
    for (const [uri, input] of raw) edits.set(uri, snapshotDependencies(input.file));
    if (callbacks && [...this.files.values()].some(file => file.weight === undefined)) return;
    return affectedSources(this.dependencies, edits);
  }
}
