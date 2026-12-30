import { createWriteStream } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import yauzl from "yauzl";

const maxSize = 25 * 1024 * 1024;
const openZip = promisify(yauzl.fromBuffer);

function entryPath(root, name) {
  const pieces = name.replace(/\/$/, "").split("/");
  if (pieces.some(part => !part || part === "." || part === ".." || /[<>:"\\|?*\x00-\x1f\x7f]|[. ]$/.test(part)
      || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
    throw new Error("Archive contains an unsafe file path");
  }
  return path.join(root, ...pieces);
}

export async function extractArchive(response, destination) {
  if (!response.body) throw new Error("Download did not include an archive");
  const chunks = [];
  let compressed = 0;
  for await (const chunk of response.body) {
    compressed += chunk.length;
    if (compressed > maxSize) throw new Error("Archive exceeds the 25 MiB download limit");
    chunks.push(Buffer.from(chunk));
  }

  const zip = await openZip(Buffer.concat(chunks, compressed), {
    lazyEntries: true, strictFileNames: true, validateEntrySizes: true, autoClose: false,
  });
  const root = path.resolve(destination);
  let created = false;
  try {
    if (!zip.entryCount || zip.entryCount > 10000) throw new Error("Archive has an unsupported number of entries");
    try {
      await mkdir(root, { mode: 0o700 });
      created = true;
    } catch (error) {
      if (error.code === "EEXIST") throw new Error("Destination already exists. Choose a new directory.");
      throw error;
    }
    let total = 0;
    await new Promise((resolve, reject) => {
      zip.once("error", reject);
      zip.once("end", resolve);
      zip.on("entry", async entry => {
        try {
          const file = entryPath(root, entry.fileName);
          const type = (entry.externalFileAttributes >>> 16) & 0o170000;
          const directory = entry.fileName.endsWith("/");
          if (type && type !== (directory ? 0o040000 : 0o100000)) throw new Error("Archive contains a link or special file");
          total += entry.uncompressedSize;
          if (total > maxSize) throw new Error("Extracted project exceeds the 25 MiB limit");
          if (directory) await mkdir(file, { recursive: true, mode: 0o700 });
          else {
            await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
            const input = await promisify(zip.openReadStream.bind(zip))(entry);
            await pipeline(input, createWriteStream(file, { flags: "wx", mode: 0o600 }));
          }
          zip.readEntry();
        } catch (error) { reject(error); }
      });
      zip.readEntry();
    });
    return root;
  } catch (error) {
    if (created) await rm(root, { recursive: true, force: true });
    throw error;
  } finally {
    zip.close();
  }
}
