import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  drainAccessLog,
  normalizeHost,
  normalizeIp,
  parseAccessLine,
  type DrainState,
} from './visit-log';

const ID = '0b3f2c1e-8a7d-4c3b-9e2f-1a2b3c4d5e6f';

const line = (dest: string, email = ID) =>
  `2026/11/29 00:00:00.000000 from 203.0.113.8:4242 accepted ${dest} [vless-in -> direct] email: ${email}`;

describe('parseAccessLine', () => {
  it('keeps the host and the client address, and drops the port', () => {
    expect(parseAccessLine(line('tcp:Example.COM.:443'))).toEqual({
      userKeyId: ID,
      host: 'example.com',
      ip: '203.0.113.8',
    });
    expect(parseAccessLine(line('udp:News.Example.:80'))).toEqual({
      userKeyId: ID,
      host: 'news.example',
      ip: '203.0.113.8',
    });
  });

  it('reads the tcp: prefix and folds two spellings of one ipv6 address', () => {
    const ipv6 = line('tcp:example.com:443').replace(
      'from 203.0.113.8:4242',
      'from tcp:[2001:0DB8::1]:9',
    );
    expect(parseAccessLine(ipv6)?.ip).toBe('2001:db8::1');
    expect(normalizeIp('2001:db8:0:0:0:0:0:1')).toBe('2001:db8::1');
    expect(normalizeIp('::ffff:192.0.2.1')).toBe('::ffff:c000:201');
    expect(normalizeIp('not-an-ip')).toBeNull();
  });

  it('drops a destination ip, rejected lines and lines without a client uuid', () => {
    expect(parseAccessLine(line('tcp:8.8.8.8:53'))).toEqual({
      userKeyId: ID,
      host: null,
      ip: '203.0.113.8',
    });
    expect(parseAccessLine(line('tcp:[2001:db8::1]:443'))).toEqual({
      userKeyId: ID,
      host: null,
      ip: '203.0.113.8',
    });
    expect(
      parseAccessLine(line('tcp:example.com:443').replace(' accepted ', ' rejected ')),
    ).toBeNull();
    expect(parseAccessLine(line('tcp:example.com:443', 'not-a-uuid'))).toBeNull();
    expect(normalizeHost('localhost')).toBe('localhost');
    expect(normalizeHost('a..b')).toBeNull();
  });
});

describe('drainAccessLog', () => {
  let dir: string;
  let logPath: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'xray-log-'));
    logPath = path.join(dir, 'access.log');
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('counts one host once per line and keeps a partial line for the next read', async () => {
    const state: DrainState = { offset: 0, partial: '' };
    const flushed: { host: string; hits: number }[][] = [];
    await writeFile(
      logPath,
      `${line('tcp:Example.COM.:443')}\n${line('tcp:Example.COM.:443')}\n${line('tcp:8.8.8.8:53')}\npartial`,
    );
    await drainAccessLog(logPath, state, (slice) => {
      flushed.push([...slice.hits.values()]);
      expect([...slice.ips.values()]).toEqual([{ userKeyId: ID, ip: '203.0.113.8' }]);
      return Promise.resolve();
    });
    expect(flushed).toEqual([[{ userKeyId: ID, host: 'example.com', hits: 2 }]]);
    expect(state.partial).toBe('partial');

    await writeFile(logPath, ' example.com:443\n', { flag: 'a' });
    await drainAccessLog(logPath, state, (slice) => {
      flushed.push([...slice.hits.values()]);
      return Promise.resolve();
    });
    // The carried tail was not a full access line, so finishing it does not invent a host.
    expect(flushed).toHaveLength(1);
    expect(state.partial).toBe('');
  });

  it('truncates the file once it passes the size cap, after the new lines are counted', async () => {
    const state: DrainState = { offset: 0, partial: '' };
    const first = `${line('tcp:example.com:443')}\n`;
    await writeFile(logPath, first);
    await drainAccessLog(logPath, state, () => Promise.resolve(), 10_000);
    expect(state.offset).toBe(first.length);

    const extra = `${line('tcp:news.example:80')}\n`;
    await writeFile(logPath, extra, { flag: 'a' });
    const seen: string[] = [];
    await drainAccessLog(
      logPath,
      state,
      (slice) => {
        seen.push(...[...slice.hits.values()].map((hit) => hit.host));
        return Promise.resolve();
      },
      extra.length,
    );
    expect(seen).toEqual(['news.example']);
    expect(await readFile(logPath, 'utf8')).toBe('');
    expect(state.offset).toBe(0);
  });

  it('does not advance the offset when the flush fails', async () => {
    const state: DrainState = { offset: 0, partial: '' };
    await writeFile(logPath, `${line('tcp:example.com:443')}\n`);
    await expect(
      drainAccessLog(logPath, state, () => Promise.reject(new Error('disk'))),
    ).rejects.toThrow('disk');
    expect(state.offset).toBe(0);
    const flushed: number[] = [];
    await drainAccessLog(logPath, state, (slice) => {
      flushed.push([...slice.hits.values()][0]?.hits ?? 0);
      return Promise.resolve();
    });
    expect(flushed).toEqual([1]);
  });
});
