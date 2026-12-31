function redact(text) {
  if (typeof text !== "string") return undefined;
  // SDK errors can echo configuration or include credential-bearing URLs.
  for (const [key, value] of Object.entries(process.env)) {
    if (value && /key|token|secret|password|credential|auth|url/i.test(key)) {
      text = text.replaceAll(value, "[redacted]");
    }
  }
  return text
    .replace(/\b(?!file:\/\/)[a-z][\w+.-]*:\/\/[^\s'"<>]+/gi, "[redacted URL]")
    .replace(/\b(?:bearer|basic)\s+[^\s,;"']+/gi, "[redacted credential]")
    .replace(/\b(?:authorization|[\w-]*(?:key|token|secret|password|credential))["']?\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;}]+)/gi, "[redacted credential]")
    .replace(/-----BEGIN [^-\r\n]+-----[\s\S]*?-----END [^-\r\n]+-----/g, "[redacted key]")
    .replace(/\b(?:AIza[\w-]+|e2b_[\w-]+|[\w-]{32,}(?:\.[\w-]+)*)\b/g, "[redacted token]")
    .replace(/((?:PostgreSQL setup failed|PostgreSQL schema initialization failed):)[\s\S]*/, "$1 [command output omitted]")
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
