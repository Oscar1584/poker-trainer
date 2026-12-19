import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

it('keeps the previous solver until both the checksum and staged index are valid', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'trainer-install-'));
  try {
    for (const dir of ['public/solver', 'scripts', 'content', 'solver']) mkdirSync(join(cwd, dir), { recursive: true });
    copyFileSync('scripts/solver-data.mjs', join(cwd, 'scripts/solver-data.mjs'));
    const marker = join(cwd, 'public/solver/.release');
    writeFileSync(marker, 'previous');
    writeFileSync(join(cwd, 'mock.mjs'), "import { readFileSync } from 'node:fs'; globalThis.fetch = async () => new Response(readFileSync('fixture.tar'));");
    const install = (validDigest: boolean) => {
      execFileSync('tar', ['-cf', 'fixture.tar', 'solver'], { cwd });
      const sha256 = validDigest ? createHash('sha256').update(readFileSync(join(cwd, 'fixture.tar'))).digest('hex') : '0'.repeat(64);
      writeFileSync(join(cwd, 'content/solver-data.json'), JSON.stringify({ release: 'solver-data-test', sha256 }));
      return spawnSync(process.execPath, ['--import', './mock.mjs', 'scripts/solver-data.mjs'], { cwd, encoding: 'utf8' });
    };
    expect(install(false).stderr).toContain('checksum mismatch');
    expect(install(true).status).toBe(1);
    expect(readFileSync(marker, 'utf8')).toBe('previous');
    copyFileSync('tests/fixtures/solver/index.json', join(cwd, 'solver/index.json'));
    expect(install(true).status).toBe(0);
    expect(readFileSync(marker, 'utf8').trim()).toBe('solver-data-test');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
