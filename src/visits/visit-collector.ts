import { drainAccessLog, fileSize, type DrainState } from './visit-log';
import { addHits } from './visit-store';

/**
 * Tails the tmpfs access log into `/xray/data/visits/current.json`.
 * This process is started beside Xray and is not supervised by it:
 * if the collector exits, Xray keeps running and the log is still capped by size.
 * Lines already in the file at start are skipped (a downtime loses those events).
 */
const LOG_PATH = process.env.ACCESS_LOG ?? '/dev/shm/xray-access.log';
const VISITS_DIR = process.env.VISITS_DIR ?? '/xray/data/visits';
const INTERVAL_MS = 1000;

async function main(): Promise<void> {
  const state: DrainState = { offset: await fileSize(LOG_PATH), partial: '' };
  for (;;) {
    try {
      await drainAccessLog(LOG_PATH, state, (slice) => addHits(VISITS_DIR, slice));
    } catch (err) {
      console.error(`visit-collector: ${err instanceof Error ? err.message : String(err)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, INTERVAL_MS));
  }
}

void main();
