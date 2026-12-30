import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { integerSetting } from "../utils/resourcePolicy.js";

const variables = ["R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_BUCKET_NAME"];

export function createR2Storage(env = process.env, suppliedClient) {
  if (!variables.some(name => env[name])) return null;
  if (variables.some(name => !env[name]) || !/^[\da-f]{32}$/i.test(env.R2_ACCOUNT_ID)) {
    throw new Error("R2 requires R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, and R2_BUCKET_NAME");
  }
  const client = suppliedClient || new S3Client({
    region: "auto",
    endpoint: `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY },
    maxAttempts: 2,
    forcePathStyle: true,
  });
  const Bucket = env.R2_BUCKET_NAME;
  const send = (command, signal) => client.send(command, {
    abortSignal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000),
  });

  return {
    async put(Key, zip, signal) {
      await send(new PutObjectCommand({ Bucket, Key, Body: zip, ContentType: "application/zip" }), signal);
    },
    async get(Key, signal) {
      const { Body, ContentLength } = await send(new GetObjectCommand({ Bucket, Key }), signal);
      const limit = integerSetting("MAX_PROJECT_BYTES", 25 * 1024 * 1024, { max: 25 * 1024 * 1024 });
      if (!Body || ContentLength > limit) {
        Body?.destroy?.();
        throw new Error("Stored archive is missing or exceeds the project size limit");
      }
      const chunks = [];
      let size = 0;
      for await (const part of Body) {
        size += part.length;
        if (size > limit) throw new Error("Stored archive exceeds the project size limit");
        chunks.push(part);
      }
      return Buffer.concat(chunks, size);
    },
    async remove(Key) { await send(new DeleteObjectCommand({ Bucket, Key })); },
  };
}
