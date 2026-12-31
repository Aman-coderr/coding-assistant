import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const directory = path.resolve(process.env.DEVFORGE_CONFIG_DIR || path.join(homedir(), ".config", "devforge"));
const filename = path.join(directory, "credentials.json");
const run = promisify(execFile);

async function restrictWindowsFile(file) {
  const { stdout } = await run("whoami.exe", ["/user", "/fo", "csv", "/nh"], { windowsHide: true });
  const sid = stdout.match(/"(S-\d+(?:-\d+)+)"/)?.[1];
  if (!sid) throw new Error("Could not determine the Windows user for private credential storage.");
  await run("icacls.exe", [file, "/inheritance:r", "/grant:r", `*${sid}:(F)`], { windowsHide: true });
}

export async function loadCredentials() {
  try {
    const file = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > 4096
          || (process.platform !== "win32" && ((info.mode & 0o077) || info.uid !== process.getuid()))) {
        throw new Error(`Credential file must be a private regular file. Remove ${filename} and sign in again.`);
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

export async function saveCredentials(apiUrl, token, session = false) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory);
  if (!info.isDirectory() || (process.platform !== "win32" && ((info.mode & 0o022) || info.uid !== process.getuid()))) {
    throw new Error("Use a credential directory owned by you and writable only by you.");
  }
  const temporary = path.join(directory, `.credentials-${randomUUID()}`);
  try {
    const file = await open(temporary, "wx", 0o600);
    try {
      if (process.platform === "win32") await restrictWindowsFile(temporary);
      await file.writeFile(JSON.stringify({ apiUrl, token, ...(session && { session: true }) }));
    } finally {
      await file.close();
    }
    await rename(temporary, filename);
  } finally {
    await unlink(temporary).catch(() => {});
  }
}

export async function removeCredentials() {
  await unlink(filename).catch(error => { if (error.code !== "ENOENT") throw error; });
}
