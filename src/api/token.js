import "dotenv/config";
import { createInterface } from "node:readline/promises";
import { hashToken, newToken, normalizeEmail } from "./authStore.js";
import { createBuildStore } from "./buildStore.js";
import { connectCheckpointer } from "../utils/redisCheckpointer.js";

async function main() {
  const [action, input] = process.argv.slice(2);
  const accountAction = ["suspend", "activate", "revoke-sessions"].includes(action);
  const email = accountAction && normalizeEmail(input);
  if ((accountAction && !email) || (!accountAction && !["issue", "revoke"].includes(action))
      || (action === "issue" && !/^[a-zA-Z0-9_-]{1,64}$/.test(input || ""))) {
    throw new Error("Usage: npm run token -- issue <owner-id> | revoke | suspend <email> | activate <email> | revoke-sessions <email>");
  }
  if (!process.env.REDIS_URL) throw new Error("REDIS_URL is required");
  const saver = await connectCheckpointer(process.env.REDIS_URL);
  const store = createBuildStore(saver.client);
  try {
    if (accountAction) {
      if (!await store.manageAccount(email, action)) throw new Error("Account not found");
      console.log(action === "suspend" ? "Account suspended" : action === "activate" ? "Account active" : "Sessions revoked");
    } else if (action === "issue") {
      const token = newToken();
      if (!await store.issueToken(hashToken(token), input)) throw new Error("Token identifier collision");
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
