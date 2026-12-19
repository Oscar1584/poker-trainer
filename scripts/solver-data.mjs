// Downloads the solver data named in content/solver-data.json into public/solver/.
//
//   npm run solver-data          download it, or update it if a newer release is pinned
//   node scripts/solver-data.mjs --if-installed
//                                update it only if some solver data is already there
//                                (runs before `npm run dev`; never fails the dev server)
//
// The data is a public GitHub release asset, so no account or token is needed.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdtempSync, renameSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const REPO = 'Oscar1584/poker-trainer';
const root = fileURLToPath(new URL('..', import.meta.url));
const target = join(root, 'public', 'solver');
const marker = join(target, '.release');
const ifInstalled = process.argv.includes('--if-installed');

const { release, sha256 } = JSON.parse(readFileSync(join(root, 'content', 'solver-data.json'), 'utf8'));
const installed = existsSync(marker) ? readFileSync(marker, 'utf8').trim() : existsSync(join(target, 'index.json')) ? 'unknown' : null;

if (!release) {
  console.log('Solver data: none pinned in content/solver-data.json. Postflop answers come from the estimate model.');
  process.exit(0);
}
if (installed === release && existsSync(join(target, 'index.json'))) {
  if (!ifInstalled) console.log(`Solver data: ${release} is already installed.`);
  process.exit(0);
}
if (ifInstalled && !installed) {
  console.log('Solver data: not installed, so flop and turn answers use the estimate model. Run "npm run solver-data" to download it (about 210 MB).');
  process.exit(0);
}

let staging;
let preserveBackup = false;
try {
  if (!/^solver-data-[\w.-]+$/.test(release) || !/^[a-f0-9]{64}$/.test(sha256)) throw new Error('Invalid release or missing checksum');
  const url = `https://github.com/${REPO}/releases/download/${release}/solver.tar`;
  console.log(`Solver data: downloading ${release} (about 210 MB)...`);
  const res = await fetch(url, { signal: AbortSignal.timeout(600000) });
  if (!res.ok || !res.body) throw new Error(`download failed: HTTP ${res.status} for ${url}`);
  staging = mkdtempSync(join(root, '.solver-install-'));
  const tar = join(staging, 'solver.tar');
  await pipeline(Readable.fromWeb(res.body), createWriteStream(tar));
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(tar)) hash.update(chunk);
  if (hash.digest('hex') !== sha256) throw new Error('Archive checksum mismatch');
  execFileSync('tar', ['-xf', 'solver.tar'], { cwd: staging, stdio: 'inherit' });
  const candidate = join(staging, 'solver');
  const index = JSON.parse(readFileSync(join(candidate, 'index.json'), 'utf8'));
  if (index.version !== 1 || !index.flops || !Object.keys(index.flops).length) throw new Error('Invalid solver index');
  writeFileSync(join(candidate, '.release'), release + '\n');
  const backup = join(staging, 'previous');
  if (existsSync(target)) renameSync(target, backup);
  try {
    renameSync(candidate, target);
  } catch (error) {
    if (existsSync(backup)) {
      preserveBackup = true;
      renameSync(backup, target);
      preserveBackup = false;
    }
    throw error;
  }
  console.log(`Solver data: ${release} installed in public/solver/.`);
} catch (err) {
  console.error(`Solver data: ${err instanceof Error ? err.message : err}`);
  // Before `npm run dev`, a failed update (offline, say) keeps the old data and lets the server start.
  process.exitCode = ifInstalled ? 0 : 1;
} finally {
  if (preserveBackup) console.error('Previous installation retained in', staging);
  else if (staging) rmSync(staging, { recursive: true, force: true });
}
