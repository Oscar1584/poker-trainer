import { existsSync, readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { setSolverLoader, type SolverLoader } from '../../src/strategy/solver/store';

/** A small real data set: BTN vs BB on AsJh4d, its flop decisions and the 7d turn after every flop line. */
export const FIXTURE = 'tests/fixtures/solver';
/** The full data set, when it is installed (npm run solver-data). */
const FULL = 'public/solver';
export const HAS_FULL_DATA = existsSync(`${FULL}/index.json`);

export const fileLoader =
  (dir: string): SolverLoader =>
  async (path) => {
    const file = `${dir}/${path}`;
    if (!existsSync(file)) return null;
    const raw = readFileSync(file);
    const bytes = file.endsWith('.gz') ? gunzipSync(raw) : raw;
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  };

export const useFixture = (): void => setSolverLoader(fileLoader(FIXTURE));
export const useFullData = (): void => setSolverLoader(fileLoader(FULL));
