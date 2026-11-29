import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { AccessSlice, ClientIp, VisitHit } from './visit-log';

/**
 * On-disk summary for one node (D26). `current.json` is the live buffer.
 * A pull renames it to `pending.json` and leaves a stable `batchId` there.
 * Further visits go into a new `current.json` and are not mixed into the pending batch.
 * `pending.json` is removed only after the orchestrator has stored the batch.
 */

export interface VisitSnapshot {
  batchId: string;
  entries: VisitHit[];
  ips: ClientIp[];
}

const LOCK = 'lock';

export async function addHits(dir: string, slice: AccessSlice): Promise<void> {
  if (slice.hits.size === 0 && slice.ips.size === 0) return;
  await mkdir(dir, { recursive: true });
  await withLock(dir, async () => {
    const file = path.join(dir, 'current.json');
    const snapshot = (await readSnapshot(file)) ?? { batchId: '', entries: [], ips: [] };
    for (const hit of slice.hits.values()) {
      const row = snapshot.entries.find(
        (entry) => entry.userKeyId === hit.userKeyId && entry.host === hit.host,
      );
      if (row) row.hits += hit.hits;
      else snapshot.entries.push({ ...hit });
    }
    for (const ip of slice.ips.values()) {
      const known = snapshot.ips.some((row) => row.userKeyId === ip.userKeyId && row.ip === ip.ip);
      if (!known) snapshot.ips.push({ ...ip });
    }
    await writeAtomic(file, canonical(snapshot));
  });
}

/** Bytes of `pending.json`, or of `current.json` after it is moved. Empty when there is nothing to take. */
export async function pullVisits(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  return withLock(dir, async () => {
    const pending = path.join(dir, 'pending.json');
    const current = path.join(dir, 'current.json');
    if (await exists(pending)) return (await readFile(pending, 'utf8')).trim();

    const snapshot = await readSnapshot(current);
    if (!snapshot || (snapshot.entries.length === 0 && snapshot.ips.length === 0)) {
      await rm(current, { force: true });
      return '';
    }
    if (!snapshot.batchId) snapshot.batchId = randomUUID();
    const body = canonical(snapshot);
    await writeAtomic(current, body);
    await rename(current, pending);
    return body.trim();
  });
}

/** Removes `pending.json`. A second call is success and does not touch `current.json`. */
export async function ackVisits(dir: string): Promise<void> {
  await rm(path.join(dir, 'pending.json'), { force: true });
}

/**
 * Xray matches `loglevel` and `logLevel` case-insensitively, and `none` disables
 * every log, including access. `warning` keeps the access file and, with
 * `error` left at `none`, still writes no error log.
 */
const ACCESS_LOG_LEVEL = 'warning';

/**
 * Points `log.access` at the tmpfs file and replaces a `none` log level.
 * `error` is not changed. Returns false when the file is already correct or does not exist yet.
 */
export async function ensureAccessLog(configPath: string, accessPath: string): Promise<boolean> {
  let raw: string;
  try {
    raw = await readFile(configPath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
  const config = JSON.parse(raw) as { log?: Record<string, unknown> };
  if (!config.log || typeof config.log !== 'object' || Array.isArray(config.log)) config.log = {};
  const levelOk = logLevel(config.log) !== 'none' && logLevel(config.log) !== '';
  if (config.log.access === accessPath && levelOk) return false;
  config.log.access = accessPath;
  if (!levelOk) {
    if ('logLevel' in config.log) config.log.logLevel = ACCESS_LOG_LEVEL;
    else config.log.loglevel = ACCESS_LOG_LEVEL;
  }
  const tmp = `${configPath}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(config, null, 2)}\n`);
  await rename(tmp, configPath);
  return true;
}

/** The level Xray will apply: an exact `logLevel` key wins over `loglevel`. */
function logLevel(log: Record<string, unknown>): string {
  const raw = 'logLevel' in log ? log.logLevel : log.loglevel;
  return typeof raw === 'string' ? raw.toLowerCase() : '';
}

function canonical(snapshot: VisitSnapshot): string {
  const entries = [...snapshot.entries].sort((a, b) =>
    a.userKeyId === b.userKeyId
      ? a.host.localeCompare(b.host)
      : a.userKeyId.localeCompare(b.userKeyId),
  );
  const ips = [...snapshot.ips].sort((a, b) =>
    a.userKeyId === b.userKeyId ? a.ip.localeCompare(b.ip) : a.userKeyId.localeCompare(b.userKeyId),
  );
  return `${JSON.stringify({ batchId: snapshot.batchId, entries, ips })}\n`;
}

async function readSnapshot(file: string): Promise<VisitSnapshot | null> {
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  const text = raw.trim();
  if (!text) return { batchId: '', entries: [], ips: [] };
  const parsed: unknown = JSON.parse(text);
  if (!parsed || typeof parsed !== 'object') throw new Error(`bad visits file: ${file}`);
  const rec = parsed as { batchId?: unknown; entries?: unknown; ips?: unknown };
  if (typeof rec.batchId !== 'string' || !Array.isArray(rec.entries)) {
    throw new Error(`bad visits file: ${file}`);
  }
  const entries: VisitHit[] = [];
  for (const row of rec.entries) {
    if (!row || typeof row !== 'object') continue;
    const item = row as { userKeyId?: unknown; host?: unknown; hits?: unknown };
    if (typeof item.userKeyId !== 'string' || typeof item.host !== 'string') continue;
    if (typeof item.hits !== 'number' || !Number.isInteger(item.hits) || item.hits < 1) continue;
    entries.push({ userKeyId: item.userKeyId, host: item.host, hits: item.hits });
  }
  const ips: ClientIp[] = [];
  if (Array.isArray(rec.ips)) {
    for (const row of rec.ips) {
      if (!row || typeof row !== 'object') continue;
      const item = row as { userKeyId?: unknown; ip?: unknown };
      if (typeof item.userKeyId !== 'string' || typeof item.ip !== 'string') continue;
      ips.push({ userKeyId: item.userKeyId, ip: item.ip });
    }
  }
  return { batchId: rec.batchId, entries, ips };
}

async function writeAtomic(file: string, body: string): Promise<void> {
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, body);
  await rename(tmp, file);
}

async function exists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

async function withLock<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const lock = path.join(dir, LOCK);
  const started = Date.now();
  for (;;) {
    try {
      await mkdir(lock);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      if (Date.now() - started > 10_000) {
        const locked = await stat(lock).catch(() => null);
        if (locked && Date.now() - locked.mtimeMs > 30_000) {
          await rm(lock, { recursive: true, force: true });
          continue;
        }
        throw new Error('visits lock timeout', { cause: err });
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  try {
    return await fn();
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}
