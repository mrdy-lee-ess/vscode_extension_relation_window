import { test } from 'node:test';
import assert from 'node:assert/strict';
import { selectRelease, UpdateChecker, CHECK_INTERVAL, type UpdateHost } from '../src/updates';

const dyTools = 'https://github.com/mrdy-lee-ess/dyTools';
const releaseApi = 'https://api.github.com/repos/mrdy-lee-ess/dyTools/releases';
const latest = (version = '0.2.0') => ({ tag_name: `dynsight-v${version}`, body: '변수 분석 개선', draft: false, prerelease: false,
  assets: [{ name: `dynsight-${version}.vsix`, size: 200,
    browser_download_url: `${dyTools}/releases/download/dynsight-v${version}/dynsight-${version}.vsix`, digest: `sha256:${'a'.repeat(64)}` }] });
function fixture() {
  const calls: string[] = []; let last = 0;
  const host: UpdateHost = {
    currentVersion: '0.1.9', now: () => CHECK_INTERVAL * 2, lastCheck: () => last,
    saveCheck: async time => { last = time; }, latest: async () => { calls.push('fetch'); return latest(); },
    confirm: async () => { calls.push('confirm'); return false; },
    install: async () => { calls.push('install'); }, inform: async (_message, error) => { calls.push(error ? 'error' : 'info'); }
  };
  return { host, calls, checker: new UpdateChecker(host) };
}
test('release selection uses numeric stable versions and only the expected repository asset', () => {
  assert.equal(selectRelease(latest('0.1.10'), '0.1.9')?.version, '0.1.10');
  for (const release of [latest('0.1.9'), latest('0.1.8'), {...latest(), draft:true}, {...latest(), prerelease:true}, latest('0.2.0-beta.1')])
    assert.equal(selectRelease(release, '0.1.9'), undefined);
  assert.throws(() => selectRelease({...latest(), assets: []}, '0.1.9'));
  const foreign = latest(); foreign.assets[0].browser_download_url='https://example.com/update.vsix';
  assert.throws(() => selectRelease(foreign, '0.1.9'));
  const wrong = latest(); wrong.assets[0].name='another-extension.vsix';
  assert.throws(() => selectRelease(wrong, '0.1.9'));
});
test('release selection accepts the current DyTools owner in GitHub asset URLs', () => {
  const release = latest();
  release.assets[0].browser_download_url = 'https://github.com/mrdy-lee-ess/dyTools/releases/download/dynsight-v0.2.0/dynsight-0.2.0.vsix';
  assert.equal(selectRelease(release, '0.1.105')?.downloadUrl, release.assets[0].browser_download_url);
});
test('automatic checks are daily and dismissal never downloads or installs', async () => {
  const f=fixture(); assert.equal(await f.checker.check(), 'declined');
  assert.deepEqual(f.calls, ['fetch','confirm']);
  assert.equal(await f.checker.check(), 'throttled');
  await f.checker.check(true);
  assert.deepEqual(f.calls, ['fetch','confirm','fetch','confirm']);
  f.host.now=()=>CHECK_INTERVAL*3;
  await f.checker.check(); assert.equal(f.calls.filter(c=>c==='fetch').length,3);
});
test('only explicit acceptance installs and the installed version is not offered again', async () => {
  const f=fixture(); f.host.confirm=async()=>{f.calls.push('confirm');return true;};
  assert.equal(await f.checker.check(), 'installed');
  assert.deepEqual(f.calls,['fetch','confirm','install']);
  assert.equal(await f.checker.check(true),'current');
  assert.equal(f.calls.filter(c=>c==='install').length,1);
});
test('missing releases and equal versions stay quiet automatically and explain manual results', async () => {
  const f=fixture(); f.host.latest=async()=>undefined;
  assert.equal(await f.checker.check(),'unavailable'); assert.deepEqual(f.calls,[]);
  await f.checker.check(true); assert.deepEqual(f.calls,['info']);
  f.host.latest=async()=>latest('0.1.9'); await f.checker.check(true);
  assert.deepEqual(f.calls,['info','info']);
});
test('automatic network errors are quiet, manual and approved-install errors are reported', async () => {
  const f=fixture(); f.host.latest=async()=>{throw new Error('offline');};
  assert.equal(await f.checker.check(),'failed'); assert.deepEqual(f.calls,[]);
  await f.checker.check(true); assert.deepEqual(f.calls,['error']);
  f.host.latest=async()=>latest(); f.host.confirm=async()=>true;
  f.host.install=async()=>{throw new Error('install failed');};
  f.host.now=()=>CHECK_INTERVAL*3;
  assert.equal(await f.checker.check(),'failed'); assert.deepEqual(f.calls,['error','error']);
});
test('overlapping checks cannot open duplicate prompts or installations', async () => {
  const f=fixture(); let finish!: (answer:boolean)=>void;
  let confirmStarted!: () => void;
  const showing = new Promise<void>(resolve => { confirmStarted = resolve; });
  f.host.confirm = () => new Promise(resolve => { finish = resolve; confirmStarted(); });
  const pending = f.checker.check();
  await Promise.race([showing, pending]);
  assert.ok(finish, 'update confirmation opened');
  assert.equal(await f.checker.check(true),'busy');
  finish(false); await pending;
  assert.deepEqual(f.calls,['fetch']);
});
test('failed automatic checks do not suppress a later successful retry for a day', async () => {
  const f = fixture();
  f.host.latest = async () => { throw new Error('offline'); };
  assert.equal(await f.checker.check(), 'failed');
  assert.equal(f.host.lastCheck(), 0, 'a failed request is not a completed daily check');
  f.host.latest = async () => latest();
  assert.equal(await f.checker.check(), 'declined', 'recovered connection can discover the release');
  assert.equal(await f.checker.check(), 'throttled', 'successful discovery still respects the daily interval');
});
test('invalid release metadata does not consume the daily check', async () => {
  const f = fixture(); f.host.latest = async () => ({ ...latest(), assets: [] });
  assert.equal(await f.checker.check(), 'failed');
  assert.equal(f.host.lastCheck(), 0);
});

test('release fetch distinguishes absence, HTTP failures and malformed responses', async () => {
  const { fetchLatestRelease } = await import('../src/updates');
  const mock = (body: string, status = 200) => (async (url: unknown, init: RequestInit) => {
    assert.equal(url, releaseApi + '?per_page=100&page=1'); assert.ok(init.signal);
    return new Response(body, { status });
  }) as typeof fetch;
  assert.equal(await fetchLatestRelease(mock('', 404)), undefined);
  assert.equal(await fetchLatestRelease(mock('[]')), undefined);
  await assert.rejects(fetchLatestRelease(mock('', 403)), /403/);
  await assert.rejects(fetchLatestRelease(mock('not json')));
  await assert.rejects(fetchLatestRelease(mock(JSON.stringify(latest()))), /release response/i);
  await assert.rejects(fetchLatestRelease(mock(' '.repeat(2 * 1024 * 1024 + 1))), /size limit/);
  assert.deepEqual(await fetchLatestRelease(mock(JSON.stringify([latest()]))), latest());
});

test('chooses the highest stable Dynsight version across dyTools pages', async () => {
  const { fetchLatestRelease } = await import('../src/updates');
  const newest = latest('0.1.110');
  const calls: string[] = [];
  const fetcher: typeof fetch = async url => {
    calls.push(String(url));
    if (calls.length === 1) {
      return Response.json([
        { ...latest(), tag_name: 'dynote-v99.0.0' },
        { ...latest(), tag_name: 'dyats-v90.0.0' },
        { ...latest(), tag_name: 'v80.0.0' },
        { ...latest('2.0.0'), draft: true },
        { ...latest('1.9.0'), prerelease: true },
        latest('3.0.0-beta.1'),
        latest('0.1.109')
      ], { headers: { Link: '<https://api.github.com/repositories/42/releases?per_page=100&page=2>; rel="next"' } });
    }
    return Response.json([latest('0.1.105'), newest]);
  };
  assert.deepEqual(await fetchLatestRelease(fetcher), newest);
  assert.deepEqual(calls, [releaseApi + '?per_page=100&page=1', releaseApi + '?per_page=100&page=2']);
  assert.equal(selectRelease(newest, '0.1.104')?.version, '0.1.110');
  assert.equal(selectRelease(newest, '0.1.110'), undefined);
});

test('legacy and other product tags are never selected from dyTools', () => {
  for (const tag of ['v8.0.0', '8.0.0', 'dynote-v8.0.0', 'dyats-v8.0.0', 'dynsight-v8.0.0-rc.1'])
    assert.equal(selectRelease({ ...latest(), tag_name: tag }, '0.1.104'), undefined);
});

test('a dyTools transition install can discover a subsequent release', async () => {
  const { fetchLatestRelease } = await import('../src/updates');
  const f = fixture();
  f.host.currentVersion = '0.1.104';
  f.host.latest = () => fetchLatestRelease(async () => Response.json([
    latest('0.1.104'), { ...latest(), tag_name: 'dynote-v9.0.0' }, latest('0.1.105')
  ]));
  f.host.confirm = async release => { assert.equal(release.version, '0.1.105'); return true; };
  const updater = new UpdateChecker(f.host);
  assert.equal(await updater.check(), 'installed');
  assert.equal(await updater.check(true), 'current');
  assert.deepEqual(f.calls, ['install','info']);
});

test('download verifies size and digest before returning installation bytes', async () => {
  const { downloadRelease } = await import('../src/updates');
  const { createHash } = await import('node:crypto');
  const bytes=Buffer.from('test VSIX bytes');
  const release=selectRelease(latest(),'0.1.9')!;
  release.size=bytes.length; release.digest='sha256:'+createHash('sha256').update(bytes).digest('hex');
  const fetcher=(async (url: unknown, init: RequestInit) => {
    assert.equal(url,release.downloadUrl); assert.ok(init.signal);
    return new Response(bytes);
  }) as typeof fetch;
  assert.deepEqual(await downloadRelease(release,fetcher),bytes);
  await assert.rejects(downloadRelease({...release,size:bytes.length+1},fetcher),/size/);
  await assert.rejects(downloadRelease({...release,digest:'sha256:'+'0'.repeat(64)},fetcher),/checksum/);
});

test('missing asset digest requires SHA256SUMS from the same dyTools release', async () => {
  const { downloadRelease } = await import('../src/updates');
  const { createHash } = await import('node:crypto');
  const bytes = Buffer.from('transition VSIX');
  const hash = createHash('sha256').update(bytes).digest('hex');
  const data = latest('0.1.104');
  const { digest: _digest, ...asset } = data.assets[0];
  const filename = asset.name;
  const checksum = { name: 'SHA256SUMS.txt', size: 120,
    browser_download_url: dyTools + '/releases/download/dynsight-v0.1.104/SHA256SUMS.txt' };
  const vsix = { ...asset, size: bytes.length };
  assert.throws(() => selectRelease({ ...data, assets: [vsix] }, '0.1.103'), /checksum/i);
  assert.throws(() => selectRelease({ ...data, assets: [vsix, { ...checksum, browser_download_url: 'https://example.com/SHA256SUMS.txt' }] }, '0.1.103'), /checksum/i);
  const release = selectRelease({ ...data, assets: [vsix, checksum] }, '0.1.103')!;
  const line = hash + '  ' + filename + '\n';
  const calls: string[] = [];
  const fetcher = (manifest: string): typeof fetch => async url => {
    calls.push(String(url));
    return String(url) === checksum.browser_download_url ? new Response(manifest) : new Response(bytes);
  };
  assert.deepEqual(await downloadRelease(release, fetcher(line)), bytes);
  assert.deepEqual(calls, [checksum.browser_download_url, release.downloadUrl]);
  await assert.rejects(downloadRelease(release, fetcher(line + line)), /checksum/i);
  await assert.rejects(downloadRelease(release, fetcher('0'.repeat(64) + '  ' + filename)), /checksum/i);
});
