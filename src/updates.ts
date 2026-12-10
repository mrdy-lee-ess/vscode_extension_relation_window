import { createHash } from 'node:crypto';

const DISTRIBUTION_REPOSITORY = 'mrdy-lee-ess/dyTools';
const DISTRIBUTION_URL = `https://github.com/${DISTRIBUTION_REPOSITORY}`;
const RELEASE_API = `https://api.github.com/repos/${DISTRIBUTION_REPOSITORY}/releases`;
const tagPrefix = 'dynsight-v';
export function releaseDownloadUrl(version: string, filename: string) {
  return `${DISTRIBUTION_URL}/releases/download/${tagPrefix}${version}/${filename}`;
}
export const CHECK_INTERVAL = 24 * 60 * 60 * 1000;
export const MAX_VSIX_BYTES = 32 * 1024 * 1024;
const MAX_CHECKSUM_BYTES = 128 * 1024;
export interface Release {
  version: string; notes: string; url: string; downloadUrl: string; size: number; digest?: string; checksumUrl?: string;
}
function versionParts(value: string): number[] | undefined {
  if (!/^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value)) return undefined;
  const parts = value.replace(/^v/, '').split('.').map(Number);
  return parts.every(Number.isSafeInteger) ? parts : undefined;
}
function stableVersion(value: unknown): number[] | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { draft, prerelease, tag_name: tag } = value as Record<string, unknown>;
  if (draft !== false || prerelease !== false || typeof tag !== 'string' || !tag.startsWith(tagPrefix)) return undefined;
  const version = tag.slice(tagPrefix.length);
  return !version.startsWith('v') ? versionParts(version) : undefined;
}
function isNewer(next: number[], current: number[]) {
  const different = next.findIndex((part, i) => part !== current[i]);
  return different !== -1 && next[different] > current[different];
}
export function selectRelease(value: unknown, current: string): Release | undefined {
  if (!value || typeof value !== 'object') throw new Error('Cannot read the release response.');
  const data = value as Record<string, unknown>;
  const next = stableVersion(data), installed = versionParts(current);
  if (!next || !installed || !isNewer(next, installed)) return undefined;
  const version = next.join('.'), filename = `dynsight-${version}.vsix`;
  const downloadUrl = releaseDownloadUrl(version, filename);
  const assets = Array.isArray(data.assets) ? data.assets : [];
  const asset = assets.find(a => a?.name === filename);
  if (!asset || asset.browser_download_url !== downloadUrl || !Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > MAX_VSIX_BYTES)
    throw new Error(`Release ${tagPrefix}${version} does not contain a valid ${filename} asset.`);
  let checksumUrl: string | undefined;
  if (asset.digest == null) {
    const checksum = assets.find(a => a?.name === 'SHA256SUMS.txt');
    checksumUrl = releaseDownloadUrl(version, 'SHA256SUMS.txt');
    if (checksum?.browser_download_url !== checksumUrl || !Number.isSafeInteger(checksum.size) || checksum.size <= 0 || checksum.size > MAX_CHECKSUM_BYTES)
      throw new Error('The release does not contain a valid installer checksum.');
  } else if (typeof asset.digest !== 'string' || !/^sha256:[a-f0-9]{64}$/i.test(asset.digest)) {
    throw new Error('The installer checksum format is invalid.');
  }
  return { version, notes: typeof data.body === 'string' ? data.body : '', url: `${DISTRIBUTION_URL}/releases/tag/${tagPrefix}${version}`,
    downloadUrl, size: asset.size, ...(checksumUrl ? { checksumUrl } : { digest: asset.digest }) };
}
export interface UpdateHost {
  currentVersion: string; now(): number; lastCheck(): number; saveCheck(time: number): Promise<void>;
  latest(): Promise<unknown | undefined>; confirm(release: Release): Promise<boolean>;
  install(release: Release): Promise<void>; inform(message: string, error?: boolean): Promise<void>;
}
export class UpdateChecker {
  private busy = false;
  private current: string;
  constructor(private host: UpdateHost) { this.current = host.currentVersion; }
  async check(manual = false) {
    if (this.busy) return 'busy';
    const now = this.host.now(), last = this.host.lastCheck();
    if (!manual && last > 0 && now >= last && now - last < CHECK_INTERVAL) return 'throttled';
    this.busy = true;
    let approved = false;
    try {
      const value = await this.host.latest();
      const release = value === undefined ? undefined : selectRelease(value, this.current);
      await this.host.saveCheck(now);
      if (value === undefined) {
        if (manual) await this.host.inform('No stable release has been published yet.');
        return 'unavailable';
      }
      if (!release) {
        if (manual) await this.host.inform(`No stable version newer than v${this.current} is available.`);
        return 'current';
      }
      approved = await this.host.confirm(release);
      if (!approved) return 'declined';
      await this.host.install(release);
      this.current = release.version;
      return 'installed';
    } catch (error) {
      if (manual || approved) await this.host.inform(`Update ${approved ? 'installation' : 'check'} failed: ${error instanceof Error ? error.message : String(error)}`, true);
      return 'failed';
    } finally { this.busy = false; }
  }
}

async function readResponse(response: Response, limit: number): Promise<Buffer> {
  if (!response.ok) throw new Error(`GitHub response: HTTP ${response.status}`);
  if (!response.body) throw new Error('The download response is empty.');
  const reader = response.body.getReader(), chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) throw new Error('Download size limit exceeded.');
      chunks.push(value);
    }
  } finally { await reader.cancel(); reader.releaseLock(); }
  return Buffer.concat(chunks);
}
export async function fetchLatestRelease(fetcher: typeof fetch = fetch): Promise<unknown | undefined> {
  const signal = AbortSignal.timeout(10000);
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'Dynsight' };
  let latest: unknown, version: number[] | undefined;
  for (let page = 1; ; page++) {
    const response = await fetcher(`${RELEASE_API}?per_page=100&page=${page}`, { headers, signal });
    if (page === 1 && response.status === 404) { await response.body?.cancel(); return undefined; }
    const releases: unknown = JSON.parse((await readResponse(response, 2 * 1024 * 1024)).toString('utf8'));
    if (!Array.isArray(releases)) throw new Error('Cannot read the release response.');
    for (const candidate of releases) {
      const next = stableVersion(candidate);
      if (next && (!version || isNewer(next, version))) { latest = candidate; version = next; }
    }
    // Use the public repository endpoint for every page, including links that use a numeric repository ID.
    if (!/;\s*rel="next"/.test(response.headers.get('link') ?? '')) return latest;
  }
}

export async function downloadRelease(release: Release, fetcher: typeof fetch = fetch): Promise<Buffer> {
  let digest = release.digest;
  const signal = AbortSignal.timeout(60000);
  if (!digest && release.checksumUrl) {
    const response = await fetcher(release.checksumUrl, { signal });
    const filename = `dynsight-${release.version}.vsix`;
    const checksums = (await readResponse(response, MAX_CHECKSUM_BYTES)).toString('utf8').replace(/^\uFEFF/, '')
      .split(/\r?\n/).map(line => /^([a-f0-9]{64}) [ *](.+)$/i.exec(line)).filter(match => match?.[2] === filename);
    if (checksums.length !== 1) throw new Error('The installer checksum is missing or ambiguous.');
    digest = 'sha256:' + checksums[0]![1];
  }
  if (!digest) throw new Error('The installer checksum is missing.');
  const response = await fetcher(release.downloadUrl, { signal });
  const bytes = await readResponse(response, MAX_VSIX_BYTES);
  if (bytes.length !== release.size) throw new Error('Installer size does not match the release metadata.');
  if (`sha256:${createHash('sha256').update(bytes).digest('hex')}` !== digest.toLowerCase())
    throw new Error('Installer checksum does not match.');
  return bytes;
}
