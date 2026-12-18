// Downloads the solver data named in content/solver-data.json into public/solver/.
//
//   npm run solver-data          download it, or update it if a newer release is pinned
//   node scripts/solver-data.mjs --if-installed
//                                update it only if some solver data is already there
//                                (runs before `npm run dev`; never fails the dev server)
//
// The data is a public GitHub release asset, so no account or token is needed.
import { execFileSync } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const REPO = 'Oscar1584/poker-trainer';
const root = fileURLToPath(new URL('..', import.meta.url));
const target = join(root, 'public', 'solver');
const marker = join(target, '.release');
const ifInstalled = process.argv.includes('--if-installed');

const release = JSON.parse(readFileSync(join(root, 'content', 'solver-data.json'), 'utf8')).release;
const installed = existsSync(marker) ? readFileSync(marker, 'utf8').trim() : existsSync(join(target, 'index.json')) ? 'unknown' : null;

if (!release) {
  console.log('Solver data: none pinned in content/solver-data.json. Postflop answers come from the estimate model.');
  process.exit(0);
}
if (installed === release) {
  if (!ifInstalled) console.log(`Solver data: ${release} is already installed.`);
  process.exit(0);
}
if (ifInstalled && !installed) {
  console.log('Solver data: not installed, so flop and turn answers use the estimate model. Run "npm run solver-data" to download it (about 120 MB).');
  process.exit(0);
}

try {
  const url = `https://github.com/${REPO}/releases/download/${release}/solver.tar`;
  console.log(`Solver data: downloading ${release} (about 120 MB)...`);
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new Error(`download failed: HTTP ${res.status} for ${url}`);
  const pub = join(root, 'public');
  mkdirSync(pub, { recursive: true });
  // Relative names for tar: some tar builds read 'C:' in a Windows path as a remote host.
  const tar = join(pub, '.solver-download.tar');
  await pipeline(Readable.fromWeb(res.body), createWriteStream(tar));
  rmSync(target, { recursive: true, force: true });
  execFileSync('tar', ['-xf', '.solver-download.tar'], { cwd: pub, stdio: 'inherit' });
  rmSync(tar, { force: true });
  if (!existsSync(join(target, 'index.json'))) throw new Error('the download did not contain solver/index.json');
  writeFileSync(marker, release + '\n');
  console.log(`Solver data: ${release} installed in public/solver/.`);
} catch (err) {
  rmSync(join(root, 'public', '.solver-download.tar'), { force: true });
  console.error(`Solver data: ${err instanceof Error ? err.message : err}`);
  // Before `npm run dev`, a failed update (offline, say) keeps the old data and lets the server start.
  process.exit(ifInstalled ? 0 : 1);
}
