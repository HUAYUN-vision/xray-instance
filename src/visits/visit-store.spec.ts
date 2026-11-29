import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { bump, type HitMap } from './visit-log';
import { ackVisits, addHits, ensureAccessLog, pullVisits } from './visit-store';

const ID = '0b3f2c1e-8a7d-4c3b-9e2f-1a2b3c4d5e6f';

function hits(...hosts: string[]): HitMap {
  const map: HitMap = new Map();
  for (const host of hosts) bump(map, ID, host);
  return map;
}

describe('visit store', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'xray-visits-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('folds one host into one row and moves that batch to pending', async () => {
    await addHits(dir, hits('example.com', 'example.com', 'news.example'));
    const first = JSON.parse(await pullVisits(dir)) as {
      batchId: string;
      entries: { host: string; hits: number }[];
    };
    expect(first.batchId).toMatch(/^[0-9a-f-]{36}$/);
    expect(first.entries).toEqual([
      { userKeyId: ID, host: 'example.com', hits: 2 },
      { userKeyId: ID, host: 'news.example', hits: 1 },
    ]);
    await expect(readFile(path.join(dir, 'current.json'), 'utf8')).rejects.toThrow();

    await addHits(dir, hits('later.example'));
    const again = JSON.parse(await pullVisits(dir)) as {
      batchId: string;
      entries: { host: string }[];
    };
    expect(again.batchId).toBe(first.batchId);
    expect(again.entries.map((entry) => entry.host)).toEqual(['example.com', 'news.example']);

    const live = JSON.parse(await readFile(path.join(dir, 'current.json'), 'utf8')) as {
      entries: { host: string }[];
    };
    expect(live.entries.map((entry) => entry.host)).toEqual(['later.example']);

    await ackVisits(dir);
    const kept = JSON.parse(await readFile(path.join(dir, 'current.json'), 'utf8')) as {
      entries: { host: string }[];
    };
    expect(kept.entries.map((entry) => entry.host)).toEqual(['later.example']);

    const next = JSON.parse(await pullVisits(dir)) as { batchId: string };
    expect(next.batchId).not.toBe(first.batchId);
    await ackVisits(dir);
    await expect(ackVisits(dir)).resolves.toBeUndefined();
    expect(await pullVisits(dir)).toBe('');
  });

  it('returns nothing for an empty buffer', async () => {
    expect(await pullVisits(dir)).toBe('');
  });

  it('sets the access path and turns loglevel none into warning', async () => {
    const config = path.join(dir, 'config.json');
    await writeFile(
      config,
      `${JSON.stringify({ log: { access: 'none', error: 'none', loglevel: 'none' }, inbounds: [] }, null, 2)}\n`,
    );
    await expect(ensureAccessLog(config, '/dev/shm/xray-access.log')).resolves.toBe(true);
    const saved = JSON.parse(await readFile(config, 'utf8')) as {
      log: { access: string; error: string; loglevel: string };
    };
    expect(saved.log).toEqual({
      access: '/dev/shm/xray-access.log',
      error: 'none',
      loglevel: 'warning',
    });
    await expect(ensureAccessLog(config, '/dev/shm/xray-access.log')).resolves.toBe(false);

    await writeFile(
      config,
      `${JSON.stringify({ log: { access: '/dev/shm/xray-access.log', error: 'none', loglevel: 'none' } })}\n`,
    );
    await expect(ensureAccessLog(config, '/dev/shm/xray-access.log')).resolves.toBe(true);
    const lifted = JSON.parse(await readFile(config, 'utf8')) as { log: { loglevel: string } };
    expect(lifted.log.loglevel).toBe('warning');

    await writeFile(
      config,
      `${JSON.stringify({ log: { access: '/dev/shm/xray-access.log', error: 'none', logLevel: 'none' } })}\n`,
    );
    await expect(ensureAccessLog(config, '/dev/shm/xray-access.log')).resolves.toBe(true);
    const exact = JSON.parse(await readFile(config, 'utf8')) as { log: { logLevel: string } };
    expect(exact.log.logLevel).toBe('warning');

    await expect(
      ensureAccessLog(path.join(dir, 'missing.json'), '/dev/shm/xray-access.log'),
    ).resolves.toBe(false);
  });
});
