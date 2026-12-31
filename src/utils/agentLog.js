import { AsyncLocalStorage } from "node:async_hooks";

const context = new AsyncLocalStorage();

export const withAgentContext = (options, run) => context.run(options, run);
export const agentContext = () => context.getStore();

export const agentLog = {
  log: (...args) => agentContext()?.logger?.log(...args),
  warn: (...args) => agentContext()?.logger?.warn(...args),
  error: (...args) => agentContext()?.logger?.error(...args),
  diagnostic: (...args) => agentContext()?.onDiagnostic?.(...args),
};
