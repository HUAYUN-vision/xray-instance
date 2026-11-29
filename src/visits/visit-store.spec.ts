import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { bump, bumpIp, type AccessSlice, type HitMap, type IpMap } from './visit-log';
import { ackVisits, addHits, ensureAccessLog, pullVisits } from './visit-store';

const ID = '0b3f2c1e-8a7d-4c3b-9e2f-1a2b3c4d5e6f';

function slice(hosts: string[], ips: string[] = []): AccessSlice {
  const hits: HitMap = new Map();
  const addresses: IpMap = new Map();
  for (const host of hosts) bump(hits, ID, host);
  for (const ip of ips) bumpIp(addresses, ID, ip);
  return { hits, ips: addresses };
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
    await addHits(
      dir,
      slice(['example.com', 'example.com', 'news.example'], ['203.0.113.9', '203.0.113.9']),
    );
    const first = JSON.parse(await pullVisits(dir)) as {
      batchId: string;
      entries: { host: string; hits: number }[];
      ips: { ip: string }[];
    };
    expect(first.batchId).toMatch(/^[0-9a-f-]{36}$/);
    expect(first.entries).toEqual([
      { userKeyId: ID, host: 'example.com', hits: 2 },
      { userKeyId: ID, host: 'news.example', hits: 1 },
    ]);
    expect(first.ips).toEqual([{ userKeyId: ID, ip: '203.0.113.9' }]);
    await expect(readFile(path.join(dir, 'current.json'), 'utf8')).rejects.toThrow();

    await addHits(dir, slice(['later.example'], ['2001:db8::1']));
    const again = JSON.parse(await pullVisits(dir)) as {
      batchId: string;
      entries: { host: string }[];
      ips: { ip: string }[];
    };
    expect(again.batchId).toBe(first.batchId);
    expect(again.entries.map((entry) => entry.host)).toEqual(['example.com', 'news.example']);
    expect(again.ips.map((row) => row.ip)).toEqual(['203.0.113.9']);

    const live = JSON.parse(await readFile(path.join(dir, 'current.json'), 'utf8')) as {
      entries: { host: string }[];
      ips: { ip: string }[];
    };
    expect(live.entries.map((entry) => entry.host)).toEqual(['later.example']);
    expect(live.ips.map((row) => row.ip)).toEqual(['2001:db8::1']);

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

  it('pulls a batch that has only a client address', async () => {
    await addHits(dir, slice([], ['203.0.113.4']));
    const batch = JSON.parse(await pullVisits(dir)) as {
      entries: unknown[];
      ips: { ip: string }[];
    };
    expect(batch.entries).toEqual([]);
    expect(batch.ips).toEqual([{ userKeyId: ID, ip: '203.0.113.4' }]);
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
