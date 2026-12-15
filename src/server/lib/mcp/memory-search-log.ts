import type { ToolCallResult } from "@/mcp-core";

const diagnostics = [
  "INVALID_ARGUMENTS",
  "REQUEST_ID_CONFLICT",
  "CURSOR_EXPIRED",
  "INVALID_OFFSET",
  "SOURCE_CHANGED",
  "MEMORY_ERROR",
  "INTERNAL_ERROR",
  "CALL_FAILED",
  "RECORDED",
  "DUPLICATE",
  "MORE_SEGMENTS",
  "LAST_SEGMENT",
] as const;
export type MemoryDiagnostic = (typeof diagnostics)[number];

export function safeDiagnostic(code: unknown): MemoryDiagnostic | undefined {
  return diagnostics.find((value) => value === code);
}

/** 只记录固定分类，绝不把模型的参数、回执文本或异常原文当成日志字段。 */
export function memoryDiagnostic(
  name: string,
  result: ToolCallResult
): MemoryDiagnostic | undefined {
  const item = result.content?.[0];
  if (item?.type === "text" && typeof item.text === "string") {
    try {
      const payload = JSON.parse(item.text);
      if (result.isError) {
        const code = safeDiagnostic(payload?.code);
        return code &&
          !["RECORDED", "DUPLICATE", "MORE_SEGMENTS", "LAST_SEGMENT"].includes(
            code
          )
          ? code
          : "MEMORY_ERROR";
      }
      if (payload?.segmented === true)
        return payload.nextOffset === null ? "LAST_SEGMENT" : "MORE_SEGMENTS";
      if (
        name === "memory_record_turn" &&
        typeof payload?.duplicate === "boolean"
      )
        return payload.duplicate ? "DUPLICATE" : "RECORDED";
    } catch {
      // 非标准或旧版回执不尝试按正文推测原因。
    }
  }
  return result.isError ? "MEMORY_ERROR" : undefined;
}

export function isMemorySearch(name: unknown): boolean {
  return typeof name === "string" && /(?:^|__)memory_search$/u.test(name);
}

export function loggedChatStart(
  args: Record<string, unknown> | undefined
): boolean | "omitted" | "invalid" {
  if (!args || !Object.hasOwn(args, "chatStart")) return "omitted";
  return typeof args.chatStart === "boolean" ? args.chatStart : "invalid";
}

export function loggedAutoExtract(
  result: ToolCallResult
): "present" | "absent" | "unknown" {
  const content = result.content;
  if (result.isError || !Array.isArray(content) || content.length !== 1)
    return "unknown";
  const item = content[0];
  if (item?.type !== "text" || typeof item.text !== "string") return "unknown";
  try {
    const response = JSON.parse(item.text);
    if (!response || typeof response !== "object") return "unknown";
    if (typeof response.autoExtract === "string" && response.autoExtract.length)
      return "present";
    // 旧版分段信封没有任务字段，不能从 chunk 中的原话推断。
    if (
      response.segmented === true ||
      Object.hasOwn(response, "autoExtract") ||
      !Array.isArray(response.memories)
    )
      return "unknown";
    return "absent";
  } catch {
    return "unknown";
  }
}
