import "dotenv/config";
import { connectCheckpointer } from "../utils/redisCheckpointer.js";
import { createBuildStore } from "./buildStore.js";

async function main() {
  const action = process.argv[2];
  if (!["pause", "resume"].includes(action) || !process.env.REDIS_URL) {
    throw new Error("Set REDIS_URL and run npm run build-control -- pause or resume");
  }
  const saver = await connectCheckpointer(process.env.REDIS_URL);
  try {
    await createBuildStore(saver.client).setPaused(action === "pause");
    console.log(action === "pause" ? "New build execution and sandbox creation paused" : "Redis pause lifted");
  } finally {
    await saver.end();
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
