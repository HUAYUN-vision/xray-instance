import { open, stat, truncate, type FileHandle } from 'node:fs/promises';

/**
 * Access log lives on tmpfs (`/dev/shm`). Xray opens it with O_APPEND, so
 * truncating to 0 is safe: the next line is written at the start, not into a hole.
 * A FIFO is not used — a stuck reader would block Xray.
 */
export const ACCESS_LOG_MAX_BYTES = 4 * 1024 * 1024;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const LINE_RE = /accepted (?:tcp|udp):(\[[^\]]+\]|[^:\s]+):\d+\b.*?email:\s*([0-9a-f-]{36})/i;

export interface VisitHit {
  userKeyId: string;
  host: string;
  hits: number;
}

export type HitMap = Map<string, VisitHit>;

export interface DrainState {
  /** Next byte to read. A collector restart sets this to the file size and skips the backlog. */
  offset: number;
  /** Tail of a line that had no newline yet. */
  partial: string;
}

/** Lowercase domain without a port or a trailing dot. IP addresses are dropped. */
export function normalizeHost(raw: string): string | null {
  if (raw.startsWith('[')) return null;
  const host = raw.toLowerCase().replace(/\.+$/, '');
  if (!host || host.length > 253 || !/[a-z]/.test(host) || isIpv4(host)) return null;
  if (
    !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/.test(host)
  ) {
    return null;
  }
  return host;
}

/**
 * One Xray access-log line. Keeps `accepted tcp|udp:<host>:<port>` plus `email: <uuid>`.
 * The client IP and the port are discarded.
 */
export function parseAccessLine(line: string): { userKeyId: string; host: string } | null {
  if (!line.includes(' accepted ')) return null;
  const match = LINE_RE.exec(line);
  if (!match) return null;
  const host = normalizeHost(match[1] ?? '');
  const userKeyId = (match[2] ?? '').toLowerCase();
  if (!host || !UUID_RE.test(userKeyId)) return null;
  return { userKeyId, host };
}

export function bump(map: HitMap, userKeyId: string, host: string, hits = 1): void {
  const key = `${userKeyId}\n${host}`;
  const prev = map.get(key);
  if (prev) prev.hits += hits;
  else map.set(key, { userKeyId, host, hits });
}

export async function fileSize(path: string): Promise<number> {
  try {
    return (await stat(path)).size;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw err;
  }
}

/**
 * Reads new log lines, counts them and then advances the offset.
 * A failed flush leaves the offset where it was, so the same lines are tried again
 * instead of being counted twice later. When the file is over `maxBytes`, it is
 * truncated after the lines already read are flushed.
 */
export async function drainAccessLog(
  logPath: string,
  state: DrainState,
  flush: (hits: HitMap) => Promise<void>,
  maxBytes = ACCESS_LOG_MAX_BYTES,
): Promise<void> {
  const chunk = await takeChunk(logPath, state, maxBytes);
  if (!chunk) return;

  const lines = (state.partial + chunk.text).split('\n');
  const partial = lines.pop() ?? '';
  const hits: HitMap = new Map();
  for (const line of lines) {
    const visit = parseAccessLine(line);
    if (visit) bump(hits, visit.userKeyId, visit.host);
  }
  if (hits.size > 0) await flush(hits);

  state.partial = partial.length > 8192 ? '' : partial;
  state.offset = chunk.nextOffset;
  if (chunk.truncate) {
    await truncate(logPath, 0);
    state.offset = 0;
    state.partial = '';
  }
}

interface Chunk {
  text: string;
  nextOffset: number;
  truncate: boolean;
}

async function takeChunk(
  logPath: string,
  state: DrainState,
  maxBytes: number,
): Promise<Chunk | null> {
  let fh: FileHandle;
  try {
    fh = await open(logPath, 'r');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  try {
    const size = (await fh.stat()).size;
    const offset = size < state.offset ? 0 : state.offset;
    if (size === offset) {
      if (size > maxBytes) {
        await truncate(logPath, 0);
        state.offset = 0;
        state.partial = '';
      }
      return null;
    }
    const length = size - offset;
    if (length > maxBytes) {
      await truncate(logPath, 0);
      state.offset = 0;
      state.partial = '';
      return null;
    }
    const buf = Buffer.alloc(length);
    await fh.read(buf, 0, length, offset);
    return {
      text: buf.toString('utf8').replaceAll('\0', ''),
      nextOffset: size,
      truncate: size > maxBytes,
    };
  } finally {
    await fh.close();
  }
}

function isIpv4(host: string): boolean {
  const parts = host.split('.');
  return parts.length === 4 && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
}
