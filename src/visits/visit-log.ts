import { isIP } from 'node:net';
import { open, stat, truncate, type FileHandle } from 'node:fs/promises';

/**
 * Access log lives on tmpfs (`/dev/shm`). Xray opens it with O_APPEND, so
 * truncating to 0 is safe: the next line is written at the start, not into a hole.
 * A FIFO is not used — a stuck reader would block Xray.
 */
export const ACCESS_LOG_MAX_BYTES = 4 * 1024 * 1024;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const LINE_RE = /accepted (?:tcp|udp):(\[[^\]]+\]|[^:\s]+):\d+\b.*?email:\s*([0-9a-f-]{36})/i;
/** Xray writes `from tcp:203.0.113.9:1` or `from tcp:[2001:db8::1]:1`. Tests also use `from 203.0.113.9:1`. */
const FROM_RE = /\bfrom (?:tcp:|udp:)?(\[[^\]]+\]|(?:\d{1,3}\.){3}\d{1,3}):\d+/i;

export interface VisitHit {
  userKeyId: string;
  host: string;
  hits: number;
}

export interface ClientIp {
  userKeyId: string;
  ip: string;
}

export type HitMap = Map<string, VisitHit>;
export type IpMap = Map<string, ClientIp>;

export interface AccessSlice {
  hits: HitMap;
  ips: IpMap;
}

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
 * One address, no port. IPv6 is compressed to one spelling so `2001:0db8::1` and
 * `2001:db8::1` share a row. Returns null for anything that is not an IP.
 */
export function normalizeIp(raw: string): string | null {
  let text = raw.trim().toLowerCase();
  if (text.startsWith('[') && text.endsWith(']')) text = text.slice(1, -1);
  const kind = isIP(text);
  if (kind === 4) return text;
  if (kind === 6) return canonicalIpv6(text);
  return null;
}

/**
 * One Xray access-log line. Keeps the client address from `from` (without the port)
 * and `accepted tcp|udp:<host>:<port>` plus `email: <uuid>`.
 * A destination that is an IP drops the host and still keeps the client address.
 */
export function parseAccessLine(
  line: string,
): { userKeyId: string; host: string | null; ip: string | null } | null {
  if (!line.includes(' accepted ')) return null;
  const match = LINE_RE.exec(line);
  if (!match) return null;
  const userKeyId = (match[2] ?? '').toLowerCase();
  if (!UUID_RE.test(userKeyId)) return null;
  const host = normalizeHost(match[1] ?? '');
  const from = FROM_RE.exec(line);
  const ip = from ? normalizeIp(from[1] ?? '') : null;
  if (!host && !ip) return null;
  return { userKeyId, host, ip };
}

export function bump(map: HitMap, userKeyId: string, host: string, hits = 1): void {
  const key = `${userKeyId}\n${host}`;
  const prev = map.get(key);
  if (prev) prev.hits += hits;
  else map.set(key, { userKeyId, host, hits });
}

export function bumpIp(map: IpMap, userKeyId: string, ip: string): void {
  map.set(`${userKeyId}\n${ip}`, { userKeyId, ip });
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
  flush: (slice: AccessSlice) => Promise<void>,
  maxBytes = ACCESS_LOG_MAX_BYTES,
): Promise<void> {
  const chunk = await takeChunk(logPath, state, maxBytes);
  if (!chunk) return;

  const lines = (state.partial + chunk.text).split('\n');
  const partial = lines.pop() ?? '';
  const hits: HitMap = new Map();
  const ips: IpMap = new Map();
  for (const line of lines) {
    const visit = parseAccessLine(line);
    if (!visit) continue;
    if (visit.host) bump(hits, visit.userKeyId, visit.host);
    if (visit.ip) bumpIp(ips, visit.userKeyId, visit.ip);
  }
  if (hits.size > 0 || ips.size > 0) await flush({ hits, ips });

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

/** RFC 5952: lowercase, no leading zeros, the longest run of zeros (the first, when tied) becomes `::`. */
function canonicalIpv6(ip: string): string {
  const head = ip.split('%', 1)[0] ?? ip;
  const halves = head.split('::');
  if (halves.length > 2) return head;
  const expand = (side: string): string[] => {
    if (!side) return [];
    const groups = side.split(':');
    const last = groups[groups.length - 1] ?? '';
    if (!last.includes('.')) return groups;
    const parts = last.split('.').map((part) => Number(part));
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n > 255)) return groups;
    const hex = (n: number) => n.toString(16).padStart(2, '0');
    return [
      ...groups.slice(0, -1),
      `${hex(parts[0])}${hex(parts[1])}`,
      `${hex(parts[2])}${hex(parts[3])}`,
    ];
  };
  const left = expand(halves[0] ?? '');
  const right = halves.length === 2 ? expand(halves[1] ?? '') : [];
  const missing = halves.length === 2 ? 8 - left.length - right.length : 0;
  if (missing < 0) return head;
  const groups =
    halves.length === 2 ? [...left, ...Array<string>(missing).fill('0'), ...right] : left;
  if (groups.length !== 8) return head;
  const nums = groups.map((group) => Number.parseInt(group, 16));
  if (nums.some((n) => !Number.isInteger(n) || n > 0xffff)) return head;

  let bestStart = -1;
  let bestLen = 0;
  let index = 0;
  while (index < 8) {
    if (nums[index] !== 0) {
      index += 1;
      continue;
    }
    let end = index;
    while (end < 8 && nums[end] === 0) end += 1;
    if (end - index > bestLen) {
      bestStart = index;
      bestLen = end - index;
    }
    index = end;
  }
  const hex = nums.map((n) => n.toString(16));
  if (bestLen < 2) return hex.join(':');
  return `${hex.slice(0, bestStart).join(':')}::${hex.slice(bestStart + bestLen).join(':')}`;
}
