import type { MCPMessage } from "./mcp.js";

const FIVE_MINUTES = 5 * 60_000;

/** 每个 WebSocket 单独学习对端的 MCP 心跳节奏。 */
export class McpSessionActivity {
  private lastMessageAt = performance.now();
  private previousPingAt?: number;
  private previousInterval?: number;
  private silenceLimit?: number;

  record(message: MCPMessage, initialized: boolean): void {
    if (message?.jsonrpc !== "2.0") return;
    const hasId =
      typeof message.id === "number" || typeof message.id === "string";
    if (
      typeof message.method !== "string" &&
      !(hasId && ("result" in message || "error" in message))
    )
      return;
    const now = performance.now();
    this.lastMessageAt = now;
    if (!initialized || message.method !== "ping" || !hasId) return;

    const previousPingAt = this.previousPingAt;
    this.previousPingAt = now;
    if (previousPingAt === undefined) return;

    const interval = now - previousPingAt;
    const previous = this.previousInterval;
    this.previousInterval = interval;
    // 三次相邻 ping、两段间隔相差不超过 25%；忽略短时连发的请求。
    if (
      previous !== undefined &&
      Math.min(previous, interval) >= 15_000 &&
      Math.max(previous, interval) <= Math.min(previous, interval) * 1.25
    ) {
      this.silenceLimit = Math.max(
        FIVE_MINUTES,
        5 * Math.max(previous, interval)
      );
    }
  }

  timeoutReason(): string | undefined {
    const now = performance.now();
    if (
      this.silenceLimit !== undefined &&
      now - this.lastMessageAt >= this.silenceLimit
    ) {
      return `MCP 心跳超时：已 ${Math.floor((now - this.lastMessageAt) / 1000)} 秒未收到消息`;
    }
    return undefined;
  }
}
