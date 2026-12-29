/**
 * ntfy.sh notifications. Without a topic every call is a no-op, so local runs
 * stay quiet. One HTTP call, no shell script.
 */
export function createNotifier({ topic, server = "https://ntfy.sh", fetch: fetchImpl = globalThis.fetch, log = () => {} } = {}) {
  return async function notify({ title, message, priority = "default", tags = [], click } = {}) {
    if (!topic) return false;
    // Fetch headers are byte strings. Encode non-ASCII titles as RFC 2047 words.
    const encoded = /[^\x20-\x7e]/.test(title) ? `=?UTF-8?B?${Buffer.from(title).toString("base64")}?=` : title;
    const headers = { title: encoded, priority, tags: tags.join(","), markdown: "no" };
    if (click) headers.click = click;
    try {
      const res = await fetchImpl(`${server.replace(/\/$/, "")}/${topic}`, { method: "POST", headers, body: message, signal: AbortSignal.timeout(15_000) });
      if (!res.ok) log(`ntfy answered ${res.status}`);
      return res.ok;
    } catch {
      log("notification delivery failed");
      return false;
    }
  };
}
