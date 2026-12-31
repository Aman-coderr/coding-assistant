import { sanitizeBuildText } from "../utils/sanitizeBuildText.js";

function redact(text) {
  return sanitizeBuildText(text)
    ?.replace(/((?:PostgreSQL setup failed|PostgreSQL schema initialization failed):)[\s\S]*/, "$1 [command output omitted]")
    .slice(0, 4000);
}

export function describeBuildError(error, omitMessage = false) {
  const name = redact(error?.name || "Error");
  const message = omitMessage ? undefined : redact(error?.message ?? (typeof error === "string" ? error : undefined));
  // V8 ends the stack with the frames after the error header and message.
  const frames = typeof error?.stack === "string" ? /(?:\n[ \t]+at [^\n]+)+$/.exec(error.stack)?.[0] : undefined;
  const stack = redact(frames?.trimStart());
  const code = typeof error?.code === "number" ? error.code : redact(error?.code);
  return { name, message, code, stack };
}
