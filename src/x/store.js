import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const run = promisify(execFile);
const b64 = bytes => bytes.toString("base64");

export function stateKey(value) {
  const key = Buffer.from(value ?? "", "base64");
  if (key.length !== 32 || b64(key) !== value) throw new Error("X_STATE_KEY must encode 32 random bytes in base64");
  return key;
}

export function seal(userId, key, tokens) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(userId));
  const data = Buffer.concat([cipher.update(JSON.stringify(tokens)), cipher.final()]);
  return JSON.stringify({ iv: b64(iv), data: b64(data), tag: b64(cipher.getAuthTag()) });
}

export function unseal(userId, key, value) {
  try {
    const { iv, data, tag } = JSON.parse(value);
    const cipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64"), { authTagLength: 16 });
    cipher.setAAD(Buffer.from(userId));
    cipher.setAuthTag(Buffer.from(tag, "base64"));
    return JSON.parse(Buffer.concat([cipher.update(Buffer.from(data, "base64")), cipher.final()]));
  } catch {
    throw new Error("X connection unavailable or rotation incomplete. Reconnect with postkasten x-login");
  }
}

// Use an isolated index so even an interrupted credential commit cannot be
// included in the next publication commit. Only a fast-forward push wins.
export function gitStore(cwd, config, userId, execute = run) {
  if (!/^[1-9]\d{0,18}$/.test(userId) || !/^[\w][\w./-]*$/.test(config.branch)) throw new Error("Invalid X state destination");
  const path = "state/x-" + userId + ".json";
  const ref = "refs/heads/" + config.branch;
  const command = async (args, env = process.env) => (await execute("git", args, { cwd, env })).stdout.trim();
  async function snapshot() {
    await command(["fetch", "--quiet", "origin", ref]);
    const head = await command(["rev-parse", "FETCH_HEAD"]);
    const value = await command(["ls-tree", head, "--", path]) ? await command(["show", head + ":" + path]) : null;
    return { head, value };
  }
  return {
    async read() {
      try { return (await snapshot()).value; }
      catch { throw new Error("Cannot read X connection state from origin"); }
    },
    async replace(expected, next) {
      const dir = await mkdtemp(join(tmpdir(), "postkasten-index-"));
      const env = { ...process.env, GIT_INDEX_FILE: join(dir, "index") };
      const git = (...args) => command(args, env);
      try {
        const file = join(dir, "sealed");
        await writeFile(file, next + "\n", { mode: 0o600 });
        const oid = await git("hash-object", "-w", file);
        const attempts = 4;
        for (let attempt = 0; attempt <= attempts; attempt++) {
          if (attempt) await sleep(100 * 2 ** (attempt - 1));
          const current = await snapshot().catch(() => null);
          if (!current) continue;
          const { head, value } = current;
          // Even a push without an acknowledgement may have landed.
          if (value === next) return;
          if (value !== expected) throw new Error("X state changed");
          if (attempt === attempts) break;
          await git("read-tree", head);
          await git("update-index", "--add", "--cacheinfo", "100644", oid, path);
          const tree = await git("write-tree");
          const commit = await git("-c", "user.name=" + config.gitUser.name, "-c", "user.email=" + config.gitUser.email,
            "commit-tree", tree, "-p", head, "-m", "Update sealed X connection");
          try {
            await git("push", "-q", "-o", "ci.skip", "origin", commit + ":" + ref);
            return;
          } catch {
            // Read origin again before retrying or reporting failure.
          }
        }
        throw new Error("X state unconfirmed");
      } catch {
        throw new Error("Cannot persist X connection. Check origin and reconnect with postkasten x-login");
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  };
}
