import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

const directory = path.resolve(process.env.DEVFORGE_CONFIG_DIR || path.join(homedir(), ".config", "devforge"));
const filename = path.join(directory, "credentials.json");

export async function loadCredentials() {
  try {
    const file = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > 4096 || (process.platform !== "win32" && (info.mode & 0o077))) {
        throw new Error("Credential file must be a private regular file. Run devforge logout and log in again.");
      }
      return JSON.parse(await file.readFile("utf8"));
    } finally {
      await file.close();
    }
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

export async function saveCredentials(apiUrl, token) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = path.join(directory, `.credentials-${randomUUID()}`);
  try {
    await writeFile(temporary, JSON.stringify({ apiUrl, token }), { mode: 0o600, flag: "wx" });
    await rename(temporary, filename);
  } finally {
    await unlink(temporary).catch(() => {});
  }
}

export async function removeCredentials() {
  await unlink(filename).catch(error => { if (error.code !== "ENOENT") throw error; });
}
