export class ResourceLimitError extends Error {
  constructor(message, retryAfter = 60, status = 429) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

export function integerSetting(name, fallback, { min = 1, max = 2147483647 } = {}) {
  const value = Number(process.env[name] || fallback);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer from ${min} to ${max}`);
  }
  return value;
}

export function resourcePolicy() {
  const enabled = process.env.BUILDS_ENABLED || "true";
  if (!["true", "false"].includes(enabled)) throw new Error("BUILDS_ENABLED must be true or false");
  const dailyBuildLimits = process.env.DAILY_BUILD_LIMITS_ENABLED ?? "true";
  if (!["true", "false"].includes(dailyBuildLimits)) throw new Error("DAILY_BUILD_LIMITS_ENABLED must be true or false");
  const llmTokenLimits = process.env.LLM_TOKEN_LIMITS_ENABLED ?? "true";
  if (!["true", "false"].includes(llmTokenLimits)) throw new Error("LLM_TOKEN_LIMITS_ENABLED must be true or false");
  return {
    enabled: enabled === "true",
    dailyBuildLimitsEnabled: dailyBuildLimits === "true",
    daily: integerSetting("MAX_BUILDS_PER_USER_PER_DAY", 2),
    globalDaily: integerSetting("MAX_GLOBAL_BUILDS_PER_DAY", 10),
    perUser: integerSetting("MAX_CONCURRENT_BUILDS_PER_USER", 1),
    global: integerSetting("MAX_GLOBAL_CONCURRENT_BUILDS", 2),
    api: integerSetting("MAX_API_REQUESTS_PER_USER_PER_MINUTE", 120),
    sandboxBudgetMs: integerSetting("MAX_GLOBAL_SANDBOX_MINUTES_PER_DAY", 120, { max: 100000 }) * 60000,
    sandboxPerBuildMs: integerSetting("MAX_SANDBOX_MINUTES_PER_BUILD", 40, { max: 100000 }) * 60000,
    llmTokenLimitsEnabled: llmTokenLimits === "true",
    llmTokens: integerSetting("MAX_LLM_TOKENS_PER_BUILD", 120000, { min: 1024 }),
    globalLlmTokens: integerSetting("MAX_GLOBAL_LLM_TOKENS_PER_DAY", 1200000, { min: 1024 }),
    llmOutputTokens: integerSetting("MAX_LLM_OUTPUT_TOKENS_PER_CALL", 8192, { min: 256 }),
    orphanGraceMs: integerSetting("ORPHAN_SANDBOX_GRACE_MS", 120000, { min: 10000 }),
  };
}
