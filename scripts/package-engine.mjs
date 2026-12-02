// Run from the extension root. --local-node packages one trusted development runtime offline.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { parseArgs } from 'node:util';
import { createGunzip, createGzip } from 'node:zlib';

const nodeVersion = '22.23.5';
// https://nodejs.org/dist/v22.23.5/SHASUMS256.txt.asc (Unix tar.gz, Windows node.exe)
const checksums = {
  'darwin-arm64': 'e7131995759b61a0170b646010d2ad35a5d37b4cb0d471f3e8317eac6f742f3d',
  'darwin-x64': 'c53383238206b9ae4db23c5d8a63645e2e753bec8ab51a49cc81939aa64e9422',
  'linux-arm64': '8bd3dc69eee8f3f226315a80d7d1d4faccf217a4c8fae500168ac2e38f3bdba3',
  'linux-x64': 'c54118104acc524633b5abe106bbf44a53126ec8b4e5fa105cb92b5d7de8a1a1',
  'win32-arm64': 'c2eaa48231229b966bfef21554df203221862a9fc94ec2a6908aad5eaa6c0ba0',
  'win32-x64': '247e9693d316da9857e44990e5e11709f596f18112251b8026ec6eed80bdf38a',
};
const licenseName = 'dynsight-engine-LICENSE.txt';
const stampName = '.engine-release-cache.json';
const { values } = parseArgs({ options: { ensure: { type: 'boolean' }, 'local-node': { type: 'string' }, 'local-license': { type: 'string' } } });
if (values['local-license'] && !values['local-node']) throw new Error('--local-license requires --local-node');
if (values.ensure && values['local-node']) throw new Error('--ensure requires a complete release build');
const { version } = JSON.parse(await readFile('package.json', 'utf8'));
const assetName = key => 'dynsight-engine-' + key + '.gz';
const licenseDigest = async file => createHash('sha256').update(await readFile(file)).digest('hex');

async function verifiedCache() {
  const cache = JSON.parse(await readFile(path.join('artifacts', stampName), 'utf8'));
  if (cache.nodeVersion !== nodeVersion || await licenseDigest(path.join('artifacts', licenseName)) !== cache.licenseSha256) return;
  const assets = {};
  for (const key of Object.keys(checksums)) {
    const hash = createHash('sha256');
    let bytes = 0;
    await pipeline(createReadStream(path.join('artifacts', assetName(key))), createGunzip(), async chunks => {
      for await (const chunk of chunks) {
        hash.update(chunk);
        bytes += chunk.length;
      }
    });
    const sha256 = hash.digest('hex');
    if (sha256 !== cache.assets[key]?.sha256 || bytes !== cache.assets[key]?.bytes) return;
    assets[key] = { sha256, bytes };
  }
  return assets;
}

async function downloadRuntime(key, temporary) {
  const windows = key.startsWith('win32-');
  const folder = 'node-v' + nodeVersion + '-' + key;
  const resource = windows ? key.replace('win32-', 'win-') + '/node.exe' : folder + '.tar.gz';
  const url = 'https://nodejs.org/dist/v' + nodeVersion + '/' + resource;
  const response = await fetch(url);
  if (!response.ok) throw new Error('Download failed: ' + response.status + ' ' + url);
  const file = path.join(temporary, key + '.download');
  const hash = createHash('sha256');
  await pipeline(response.body, async function* (chunks) {
    for await (const chunk of chunks) {
      hash.update(chunk);
      yield chunk;
    }
  }, createWriteStream(file));
  if (hash.digest('hex') !== checksums[key]) throw new Error('upstream SHA-256 mismatch for ' + resource);
  if (windows) return { file };
  execFileSync('tar', ['-xzf', file, '-C', temporary, folder + '/bin/node', folder + '/LICENSE']);
  return { file: path.join(temporary, folder, 'bin/node'), license: path.join(temporary, folder, 'LICENSE') };
}

async function localRuntime(input) {
  const file = await realpath(input);
  const probe = "const { DatabaseSync } = require('node:sqlite'); new DatabaseSync(':memory:').close(); console.log(process.platform + '-' + process.arch)";
  const key = execFileSync(file, ['--no-warnings', '-e', probe], { encoding: 'utf8' }).trim();
  if (!Object.hasOwn(checksums, key)) throw new Error('Unsupported platform ' + key);
  const directory = path.dirname(file);
  const license = values['local-license'] || [path.join(directory, 'LICENSE'), path.resolve(directory, '../LICENSE')].find(existsSync);
  if (!license) throw new Error('Supply the Node distribution license with --local-license PATH');
  return { key, file, license };
}

async function buildAssets(stage) {
  const local = values['local-node'] && await localRuntime(values['local-node']);
  const assets = {};
  for (const key of local ? [local.key] : Object.keys(checksums)) {
    const temp = await mkdtemp(path.join(stage, 'upstream-'));
    const { file, license } = local || await downloadRuntime(key, temp);
    if (license) await copyFile(license, path.join(stage, licenseName));
    const hash = createHash('sha256');
    const source = createReadStream(file);
    source.on('data', chunk => hash.update(chunk));
    await pipeline(source, createGzip(), createWriteStream(path.join(stage, assetName(key))));
    assets[key] = { sha256: hash.digest('hex'), bytes: source.bytesRead };
    await rm(temp, { recursive: true });
  }
  for (const key of Object.keys(assets)) {
    const filename = assetName(key);
    await rename(path.join(stage, filename), path.join('artifacts', filename));
  }
  await rename(path.join(stage, licenseName), path.join('artifacts', licenseName));
  if (!local) {
    const licenseSha256 = await licenseDigest(path.join('artifacts', licenseName));
    await writeFile(path.join(stage, stampName), JSON.stringify({ nodeVersion, assets, licenseSha256 }) + '\n');
    await rename(path.join(stage, stampName), path.join('artifacts', stampName));
  }
  return assets;
}

await mkdir('artifacts', { recursive: true });
const stage = await mkdtemp(path.resolve('artifacts', '.engine-'));
try {
  // Missing or corrupt cache entries trigger a new build from the pinned upstream files.
  const cached = values.ensure && await verifiedCache().catch(() => undefined);
  const assets = cached || await buildAssets(stage);
  await mkdir('dist', { recursive: true });
  await copyFile(path.join('artifacts', licenseName), path.join('dist', licenseName));
  await writeFile(path.join(stage, 'engine-manifest.json'), JSON.stringify({ version, assets }, null, 2) + '\n');
  await rename(path.join(stage, 'engine-manifest.json'), 'dist/engine-manifest.json');
  console.log('Packaged Dynsight ' + version + ' engines: ' + Object.keys(assets).join(', '));
} finally {
  await rm(stage, { recursive: true, force: true });
}
