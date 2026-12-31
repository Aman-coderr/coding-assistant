import { Algorithm, hash, verify } from "@node-rs/argon2";
import { integerSetting, ResourceLimitError } from "../utils/resourcePolicy.js";
import { newToken, normalizeEmail } from "./authStore.js";

const argon2id = { algorithm: Algorithm.Argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 };
const validPassword = password => typeof password === "string" && password.isWellFormed()
  && password.length >= 8 && [...password].length >= 8 && Buffer.byteLength(password) <= 1024;
const invalidLogin = { error: "Invalid email or password" };

export function accountAuthSettings() {
  return {
    sessionSeconds: integerSetting("SESSION_TTL_SECONDS", 30 * 86400),
    registrations: integerSetting("MAX_REGISTRATIONS_PER_IP_PER_HOUR", 3),
    loginFailures: integerSetting("MAX_FAILED_LOGINS_PER_IP_PER_15_MINUTES", 5),
  };
}

export function accountAuth(store, {
  sessionSeconds, registrations, loginFailures,
} = accountAuthSettings()) {
  let dummyHash;

  async function limit(req, kind, maximum, seconds) {
    const ip = (req.ip || req.socket.remoteAddress || "unknown").replace(/^::ffff:/i, "");
    const { release, wait } = await store.reserveAttempt(kind, ip, maximum, seconds);
    if (wait) throw new ResourceLimitError("Too many attempts from this IP. Try again later.", wait);
    return release;
  }

  return {
    async register(req, res) {
      await limit(req, "registration", registrations, 3600);
      const email = normalizeEmail(req.body?.email);
      const password = req.body?.password;
      if (!email) return res.status(400).json({ error: "Enter a valid email address" });
      if (!validPassword(password)) {
        return res.status(400).json({ error: "Use a password of at least 8 characters and at most 1024 UTF-8 bytes" });
      }
      const session = await store.register(email, await hash(password, argon2id), sessionSeconds);
      if (!session) return res.status(409).json({ error: "An account with that email already exists" });
      return res.status(201).json(session);
    },
    async login(req, res) {
      const release = await limit(req, "login", loginFailures, 900);
      const email = normalizeEmail(req.body?.email);
      const password = req.body?.password;
      if (!email || !validPassword(password)) return res.status(401).json(invalidLogin);
      const account = await store.accountForEmail(email);
      const digest = account?.passwordHash ?? await (dummyHash ??= hash(newToken(), argon2id));
      if (!await verify(digest, password, argon2id) || !account || account.status !== "active") {
        return res.status(401).json(invalidLogin);
      }
      const session = await store.issueSession(account, sessionSeconds);
      if (!session) return res.status(401).json(invalidLogin);
      await release();
      return res.json(session);
    },
  };
}
