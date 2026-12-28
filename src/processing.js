import { setTimeout as sleep } from "node:timers/promises";

// A pending job must never reach the create endpoint. Bound both the polling
// loop and the individual HTTP requests, including stalled response bodies.
export async function awaitVideo(check, timeout = 300000) {
  const signal = AbortSignal.timeout(timeout);
  try {
    while (!signal.aborted) {
      const result = await check(signal);
      if (result) return result;
      await sleep(2000, undefined, { signal });
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  }
  throw new Error("video processing timed out");
}
