import { input, password, select } from "@inquirer/prompts";
import { createApi, normalizeApiUrl } from "./api.js";
import { loadCredentials, removeCredentials, saveCredentials } from "./config.js";

const productionApiUrl = "https://devforge-ai-iqv3.onrender.com";
const tokenPattern = /^[\w-]{43}$/;
const promptContext = { output: process.stderr };

export { productionApiUrl };

async function accountCredentials(mode) {
  const email = await input({
    message: "Email:",
    validate: value => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim()) || "Enter a valid email address.",
  }, promptContext);
  const secret = await password({
    message: "Password:",
    mask: "*",
    validate: value => mode !== "signup" || (value.isWellFormed() && [...value].length >= 8 && Buffer.byteLength(value) <= 1024)
      || "Use a password of at least 8 characters and at most 1024 UTF-8 bytes.",
  }, promptContext);
  if (mode === "signup") {
    await password({
      message: "Confirm password:", mask: "*",
      validate: value => value === secret || "Passwords do not match. Press Ctrl+U to clear and try again.",
    }, promptContext);
  }
  return { email: email.trim(), password: secret };
}

export async function signIn(mode, values, readLine, previous) {
  if (values["token-stdin"] || values.token) mode = "token";
  const interactive = Boolean(process.stdin.isTTY && process.stderr.isTTY);
  if (!interactive && !values["token-stdin"]) {
    throw new Error("Run devforge login or devforge signup in a terminal. For automation, use devforge login --token-stdin.");
  }
  const apiUrl = normalizeApiUrl(values["api-url"] || process.env.DEVFORGE_API_URL || previous?.apiUrl || productionApiUrl);
  if (mode === "choose") {
    console.log("Welcome to DevForge AI!\n");
    mode = await select({
      message: "Select an option:",
      choices: [
        { name: "Login to existing account", value: "login" },
        { name: "Create a new account", value: "signup" },
        { name: "Login with existing access token", value: "token" },
      ],
    }, promptContext);
  }
  const session = mode !== "token";
  let token;
  if (session) {
    const credentials = await accountCredentials(mode);
    ({ token } = await createApi(apiUrl).json(mode === "signup" ? "/auth/register" : "/auth/login", credentials));
  } else {
    token = values["token-stdin"]
      ? await readLine("", { hidden: true })
      : await password({ message: "DevForge access token:", mask: "*" }, promptContext);
    token = token?.trim();
    if (!tokenPattern.test(token || "")) throw new Error("Enter a valid DevForge access token.");
    await createApi(apiUrl, token).json("/auth/login", {});
  }
  if (!tokenPattern.test(token || "")) throw new Error("DevForge returned an invalid session token.");
  try {
    await saveCredentials(apiUrl, token, session);
  } catch (error) {
    if (session) await createApi(apiUrl, token).request("/auth/logout", { method: "POST" }).catch(() => {});
    throw error;
  }

  if (mode === "signup") console.log("✔ Account created successfully\n✔ Logged in successfully");
  else console.log("✔ Authentication successful");
  console.log("✔ Session saved");
  if (mode === "signup") console.log("\nYou are ready to build with DevForge AI.");
  return { apiUrl, token, session };
}

export async function authenticate(values, readLine) {
  const saved = await loadCredentials();
  if (saved?.token) {
    const api = createApi(saved.apiUrl, saved.token);
    const interactive = process.stdin.isTTY && process.stderr.isTTY;
    if (!saved.session && !interactive) return api;
    try {
      await api.json(saved.session ? "/auth/session" : "/auth/me");
      return api;
    } catch (error) {
      if (error.status !== 401) throw error;
      if (!interactive) throw new Error("DevForge rejected the saved session. Run devforge login in a terminal.");
    }
  }
  const { apiUrl, token } = await signIn("choose", values, readLine, saved);
  return createApi(apiUrl, token);
}

export async function logout() {
  const saved = await loadCredentials();
  if (saved?.token && saved.session) {
    try {
      await createApi(saved.apiUrl, saved.token).request("/auth/logout", { method: "POST" });
    } catch (error) {
      if (error.status !== 401) throw error;
    }
  }
  await removeCredentials();
  console.log("Logged out on this device.");
}
