import { randomBytes, createHash } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { createX } from "./client.js";
import { stateKey, seal, unseal } from "./store.js";

export const scopes = "tweet.read tweet.write users.read media offline.access";
const random = () => randomBytes(32).toString("base64url");

function requireApp(app) {
  if (!app?.clientId || !app.clientSecret) throw new Error("Set X_CLIENT_ID and X_CLIENT_SECRET");
  return stateKey(app.stateKey);
}

async function exchange(app, fetch, fields) {
  const start = Date.now();
  try {
    const basic = Buffer.from(app.clientId + ":" + app.clientSecret).toString("base64");
    const response = await fetch("https://api.x.com/2/oauth2/token", {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(20000),
      headers: { authorization: "Basic " + basic },
      body: new URLSearchParams(fields),
    });
    if (!response.ok) throw new Error();
    const { access_token: access, refresh_token: refresh, expires_in: seconds, scope, token_type } = await response.json();
    if (typeof access !== "string" || !access || typeof refresh !== "string" || !refresh || refresh === fields.refresh_token ||
        !Number.isSafeInteger(seconds) || seconds <= 0 || !Number.isFinite(new Date(start + seconds * 1000).getTime()) ||
        token_type?.toLowerCase() !== "bearer" ||
        (scope !== undefined && scope.split(/\s+/).sort().join(" ") !== scopes.split(" ").sort().join(" "))) throw new Error();
    return { access, refresh, expires: start + seconds * 1000 };
  } catch {
    throw new Error("X token exchange failed. Reconnect with postkasten x-login");
  }
}

export async function connect({ app, store, userId, fetch, show, port = 8765, timeout = 300000 }) {
  const key = requireApp(app);
  const previous = await store.read();
  const state = random(), verifier = random();
  const server = createServer();
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  const redirect = origin + "/callback";
  const params = new URLSearchParams({
    response_type: "code", client_id: app.clientId, redirect_uri: redirect, scope: scopes, state,
    code_challenge_method: "S256", code_challenge: createHash("sha256").update(verifier).digest("base64url"),
  });
  let timer;
  try {
    const code = await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("X login timed out")), timeout);
      server.on("request", (req, res) => {
        res.setHeader("cache-control", "no-store");
        res.setHeader("referrer-policy", "no-referrer");
        if (req.method !== "GET" || req.headers.host !== new URL(origin).host) return res.writeHead(400).end();
        if (req.url === "/") return res.writeHead(302, { location: "https://x.com/i/oauth2/authorize?" + params }).end();
        if (!req.url.startsWith("/callback?")) return res.writeHead(404).end();
        const q = new URL(req.url, origin).searchParams;
        if (q.get("state") !== state || q.getAll("state").length !== 1) return res.writeHead(403).end();
        res.end("Return to the terminal to check the connection.");
        if (!q.get("code") || q.getAll("code").length !== 1) reject(new Error("X login declined"));
        else resolve(q.get("code"));
      });
      show(origin + "/");
    });
    const tokens = await exchange(app, fetch, { grant_type: "authorization_code", code, redirect_uri: redirect, code_verifier: verifier });
    await createX({ fetch, token: tokens.access }).verify(userId);
    await store.replace(previous, seal(userId, key, tokens));
  } finally {
    clearTimeout(timer);
    server.close();
    server.closeAllConnections();
  }
}

export async function sessionX({ app, userId, store, fetch, doctor = false }) {
  const key = requireApp(app);
  const previous = await store.read();
  let tokens = unseal(userId, key, previous);
  if (doctor && tokens.expires <= Date.now()) {
    return { expires: tokens.expires, expired: true };
  }
  if (!doctor && tokens.expires <= Date.now() + 300000) {
    // Replace the spent generation with a unique durable marker *before*
    // exchange. A crash or uncertain write leaves no token to retry.
    const marker = JSON.stringify({ reconnect: random() });
    try {
      await store.replace(previous, marker);
      tokens = await exchange(app, fetch, { grant_type: "refresh_token", refresh_token: tokens.refresh });
      await store.replace(marker, seal(userId, key, tokens));
    } catch {
      throw new Error("X rotation could not be confirmed. Check for an active run. Reconnect with postkasten x-login");
    }
  }
  const client = createX({ fetch, token: tokens.access });
  await client.verify(userId);
  return { client, expires: tokens.expires };
}
