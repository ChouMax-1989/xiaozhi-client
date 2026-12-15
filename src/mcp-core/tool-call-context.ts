import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

// 使用本机生成的随机号串联接入点与工具日志，不持久化对话或模型提供的 ID。
const calls = new AsyncLocalStorage<string>();

export function withToolCallId<T>(work: () => T): T {
  return calls.run(randomUUID(), work);
}

export function getToolCallId(): string | undefined {
  return calls.getStore();
}
