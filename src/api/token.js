import "dotenv/config";
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { hashToken } from "./app.js";
import { createBuildStore } from "./buildStore.js";
import { connectCheckpointer } from "../utils/redisCheckpointer.js";

async function main() {
  const [action, input] = process.argv.slice(2);
  if (!["issue", "revoke"].includes(action) || (action === "issue" && !/^[a-zA-Z0-9_-]{1,64}$/.test(input || ""))) {
    throw new Error("Usage: npm run token -- issue <owner-id> or npm run token -- revoke");
  }
  if (!process.env.REDIS_URL) throw new Error("REDIS_URL is required");
  const saver = await connectCheckpointer(process.env.REDIS_URL);
  const store = createBuildStore(saver.client);
  try {
    if (action === "issue") {
      const token = randomBytes(32).toString("base64url");
      await store.issueToken(hashToken(token), input);
      process.stdout.write(`${token}\n`);
    } else {
      // Read the token on stdin to keep it out of shell arguments.
      const readline = createInterface({ input: process.stdin, terminal: false });
      for await (const line of readline) {
        const token = line.trim();
        if (!/^[\w-]{43}$/.test(token)) throw new Error("Invalid access token on stdin");
        console.log(await store.revokeToken(hashToken(token)) ? "Token revoked" : "Token not found");
        break;
      }
      readline.close();
    }
  } finally {
    await saver.end();
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
