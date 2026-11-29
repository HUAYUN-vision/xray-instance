import { ackVisits, ensureAccessLog, pullVisits } from './visit-store';

/**
 * Quiet commands for `POST /commands`. Stdout is the payload; stderr stays empty on success
 * because the node answers 400 when a command writes to stderr.
 *
 *   node visit-cli.js pull
 *   node visit-cli.js ack
 *   node visit-cli.js ensure-access <config.json> <access.log>
 */
async function main(): Promise<void> {
  const dir = process.env.VISITS_DIR ?? '/xray/data/visits';
  const cmd = process.argv[2];
  if (cmd === 'pull') {
    const body = await pullVisits(dir);
    if (body) process.stdout.write(body);
    return;
  }
  if (cmd === 'ack') {
    await ackVisits(dir);
    return;
  }
  if (cmd === 'ensure-access') {
    const configPath = process.argv[3];
    const accessPath = process.argv[4];
    if (!configPath || !accessPath)
      throw new Error('usage: visit-cli.js ensure-access <config> <log>');
    await ensureAccessLog(configPath, accessPath);
    return;
  }
  throw new Error('usage: visit-cli.js pull|ack|ensure-access');
}

void main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
