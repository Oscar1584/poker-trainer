import type { SolverLoader } from '../strategy/solver/store';

async function gunzip(buf: ArrayBuffer): Promise<ArrayBuffer> {
  const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Response(stream).arrayBuffer();
}

export const fetchLoader: SolverLoader = async (path) => {
  const base = (import.meta.env?.BASE_URL as string | undefined) ?? '/';
  const res = await fetch(`${base}solver/${path}`, { signal: AbortSignal.timeout(20000) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Solver download failed (${res.status})`);
  const buf = await res.arrayBuffer();
  // Some servers send .gz files with Content-Encoding: gzip, so the browser has already unpacked
  // them: unpack only when the bytes still start with the gzip magic number.
  const head = new Uint8Array(buf, 0, Math.min(2, buf.byteLength));
  return head[0] === 0x1f && head[1] === 0x8b ? gunzip(buf) : buf;
};
