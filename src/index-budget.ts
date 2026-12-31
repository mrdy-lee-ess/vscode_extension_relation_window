// Reserve fixed bookkeeping space per source in addition to the URI. This
// bounds tiny-file inventories and also accounts for unusually long paths.
export const maxIndexMetadataBytes = 32 * 1024 * 1024;
const bookkeepingBytes = 1024;
export const maxIndexEntries = maxIndexMetadataBytes / bookkeepingBytes;

export class SourceInventory {
  private readonly paths = new Set<string>();
  private bytes = 0;

  constructor(private readonly limit = maxIndexMetadataBytes) {}

  get size() { return this.paths.size; }

  has(uri: string) { return this.paths.has(uri); }

  reserve(uri: string) {
    if (this.paths.has(uri)) return true;
    const cost = bookkeepingBytes + Buffer.byteLength(uri);
    if (cost > this.limit - this.bytes) return false;
    this.paths.add(uri);
    this.bytes += cost;
    return true;
  }

  delete(uri: string) {
    if (!this.paths.delete(uri)) return false;
    this.bytes -= bookkeepingBytes + Buffer.byteLength(uri);
    return true;
  }

  clear() {
    this.paths.clear();
    this.bytes = 0;
  }

  [Symbol.iterator]() { return this.paths.values(); }
}
