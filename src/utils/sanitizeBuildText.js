export function sanitizeBuildText(text) {
  if (typeof text !== "string") return undefined;
  text = text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
  // SDK errors can echo configuration or include credential-bearing URLs.
  for (const [key, value] of Object.entries(process.env)) {
    if (value && /key|token|secret|password|credential|auth|url/i.test(key)) {
      text = text.replaceAll(value, "[redacted]");
    }
  }
  return text
    .replace(/\b(?!file:\/\/)[a-z][\w+.-]*:\/\/[^\s'"<>]+/gi, "[redacted URL]")
    .replace(/\b(?:authorization|[\w-]*(?:key|token|secret|password|credential))["']?\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|(?:(?:bearer|basic)[ \t]+)?[^\s,;}]+)/gi, "[redacted credential]")
    .replace(/\b(?:bearer|basic)\s+[^\s,;"']+/gi, "[redacted credential]")
    .replace(/-----BEGIN [^-\r\n]+-----[\s\S]*?-----END [^-\r\n]+-----/g, "[redacted key]")
    .replace(/\b(?:AIza[\w-]+|e2b_[\w-]+|[\w-]{32,}(?:\.[\w-]+)*)\b/g, "[redacted token]")
    .replace(/\r\n?/g, "\n")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "");
}
