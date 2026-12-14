import { createHash } from 'node:crypto';
import { closeSync, constants, copyFileSync, fstatSync, openSync, readSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { serialize, deserialize } from 'node:v8';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { navigationFields, navigationKeys, type NavigationPacket, type NavigationKeys } from './navigation-pages';
import type { SearchStore } from './search-store';
import type { FileAnalysis } from './model';
import type { FileCounts } from './resident-analysis';
import type { SnapshotDependencies } from './snapshot-dependencies';
import { hasSharedCallbackLimit } from './callback-graph';

export interface NavigationSnapshot {
  file: FileAnalysis;
  pages?: { layout: NavigationPacket['navigation']; keys: NavigationKeys; bytes: Buffer; format: 'native' | 'portable' };
  dependencies: SnapshotDependencies;
  counts: FileCounts;
  weight: number;
  callbacks: boolean;
}

// Optional representation of the published facts. The canonical analysis record
// remains independently verifiable and readable by older extension versions.
const maximum = 64 * 1024 * 1024;
function filename(directory: string, uri: string) {
  // v2 page ranges omitted struct tags. Repack the saved analysis without reparsing C sources.
  return path.join(directory, 'navigation-3-' + createHash('sha256').update(uri).digest('hex'));
}
function readBounded(filename: string) {
  const fd = openSync(filename, 'r');
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maximum) return;
    const bytes = Buffer.allocUnsafe(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!count) return;
      offset += count;
    }
    return bytes;
  } finally { closeSync(fd); }
}
export function capturePublishedNavigation(snapshot: NavigationSnapshot, layout: NavigationPacket['navigation'], store: SearchStore) {
  const token = layout.search?.paged;
  if (!token || !store.navigationFormat || layout.source?.snapshotPath) return;
  try {
    const bytes = readBounded(store.pageFile(token));
    if (!bytes) return;
    const { file } = snapshot;
    const descriptors = Object.getOwnPropertyDescriptors(file);
    const keys = navigationKeys(file);
    for (const field of navigationFields) {
      if (keys[field]) descriptors[field] = { configurable: true, enumerable: true, writable: true, value: [] };
    }
    const projected = Object.defineProperties({}, descriptors) as FileAnalysis;
    projected.text = '';
    const { search, ...pageLayout } = layout;
    return { ...snapshot, file: projected, pages: { layout: pageLayout, keys, bytes, format: store.navigationFormat } };
  } catch { /* A replaced revision may already have retired its pages. */ }
}
export function restorePublishedNavigation(snapshot: NavigationSnapshot, text: string, store?: SearchStore): FileAnalysis | undefined {
  if (!snapshot.pages) return;
  const { keys, layout, bytes, format } = snapshot.pages;
  if (!store || store.navigationFormat !== format || store.filename === ':memory:') return;
  try {
    const search = store.write(keys, stage => stage!(bytes));
    return { ...snapshot.file, text: layout.source ? '' : text, navigation: { ...layout, search } } as NavigationPacket;
  } catch { /* Rebuild the search entry from its canonical record. */ }
}
function checksum(digest: string, metadata: Buffer, pages: Buffer) {
  return createHash('sha256').update(digest).update(metadata).update(pages).digest();
}
export function readNavigationSnapshot(directory: string, digest: string, uri: string, callbacks: boolean): NavigationSnapshot | undefined {
  try {
    const bytes = readBounded(filename(directory, uri));
    if (!bytes || bytes.length < 36) return;
    const end = 36 + bytes.readUInt32BE(32);
    if (end > bytes.length) return;
    const metadata = bytes.subarray(36, end), pages = bytes.subarray(end);
    if (!checksum(digest, metadata, pages).equals(bytes.subarray(0, 32))) return;
    const snapshot: NavigationSnapshot = deserialize(inflateRawSync(metadata, { maxOutputLength: maximum }));
    if (snapshot.file.uri !== uri || snapshot.callbacks !== callbacks) return;
    // Early v28 navigation pages stored this only on the derived file.
    if (hasSharedCallbackLimit(snapshot.file)) snapshot.dependencies.sharedCallbackLimit = true;
    if (snapshot.pages) snapshot.pages.bytes = pages;
    return snapshot;
  } catch { /* Fall back to the canonical analysis record. */ }
}
export function writeNavigationSnapshot(directory: string, digest: string, snapshot: NavigationSnapshot, remaining: number) {
  if (remaining <= 36) return 0;
  try {
    const pages = snapshot.pages?.bytes ?? Buffer.alloc(0);
    const value = snapshot.pages ? { ...snapshot, pages: { ...snapshot.pages, bytes: undefined } } : snapshot;
    const bytes = serialize(value);
    if (bytes.length > maximum) return 0;
    const metadata = deflateRawSync(bytes, { level: 1 });
    const size = metadata.length + pages.length + 36;
    if (size > Math.min(remaining, maximum)) return 0;
    const header = Buffer.allocUnsafe(36);
    checksum(digest, metadata, pages).copy(header);
    header.writeUInt32BE(metadata.length, 32);
    const name = filename(directory, snapshot.file.uri);
    const fd = openSync(name, 'wx', 0o600);
    try {
      writeFileSync(fd, header);
      writeFileSync(fd, metadata);
      writeFileSync(fd, pages);
    } catch (error) {
      unlinkSync(name);
      throw error;
    } finally { closeSync(fd); }
    return size;
  } catch { return 0; }
}
export function copyNavigationSnapshot(previous: string, directory: string, uri: string, remaining: number) {
  try {
    const source = filename(previous, uri), bytes = statSync(source).size;
    if (bytes > Math.min(maximum, remaining)) return 0;
    copyFileSync(source, filename(directory, uri), constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
    return bytes;
  } catch { return 0; }
}
