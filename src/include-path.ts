import { posix } from 'node:path';

// Keep the same fallback search in binding, macro expansion and incremental invalidation.
export function includeSuffix(path: string) {
  return posix.normalize(path).replace(/^\/+/, '');
}
