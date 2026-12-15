/**
 * Endpoint 类
 * 管理单个小智接入点的 WebSocket 连接
 * 实现 MCP (Model Context Protocol) 协议通信
 *
 * 使用方式：
 * ```typescript
 * const mcpManager = new SharedMCPAdapter(globalMCPManager);
 * const endpoint = new Endpoint("ws://...", mcpManager);
 * await endpoint.connect();
 * ```
 */

import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import WebSocket from "ws";
import {
  getToolCallId,
  isMemoryToolName,
  withToolCallId,
} from "../mcp-core/index.js";
import { McpSessionActivity } from "./mcp-session-activity.js";
import type { ExtendedMCPMessage, MCPMessage } from "./mcp.js";
import type {
  EndpointConnectionStatus,
  EndpointHeartbeatOptions,
  IMCPServiceManager,
  ToolCallResult,
} from "./types.js";
import {
  ConnectionState,
  EndpointConnectionCancelledError,
  ToolCallError as ToolCallErrorClass,
  ToolCallErrorCode as ToolCallErrorCodeEnum,
  ensureToolJSONSchema as ensureToolJSONSchemaFn,
} from "./types.js";
import { sliceEndpoint, validateToolCallParams } from "./utils.js";

// 导出错误类型供外部使用
export {
  ToolCallErrorCodeEnum as ToolCallErrorCode,
  ToolCallErrorClass as ToolCallError,
};

// Node 会把超出定时器范围的延迟缩短为 1ms。
function validTimerDelay(value: number | undefined, fallback: number): number {
  return value !== undefined &&
    Number.isInteger(value) &&
    value > 0 &&
    value <= 2_147_483_647
    ? value
    : fallback;
}

/**
 * Endpoint.create() 工厂方法配置接口
 */
export interface EndpointCreateConfig extends EndpointHeartbeatOptions {
  /** 小智接入点 URL */
  endpointUrl: string;
  /** MCP 服务器配置（声明式） */
  mcpServers: Record<string, import("./types.js").MCPServerConfig>;
  /** 可选：重连延迟（毫秒），默认 2000 */
  reconnectDelay?: number;
}

/**
 * Endpoint 类
 * 负责管理单个小智接入点的 WebSocket 连接
 *
 * 使用方式 1：直接使用构造函数（需要先创建 MCPManager）
 * ```typescript
 * const mcpManager = new MCPManager();
 * mcpManager.addServer("calculator", { command: "npx", args: ["-y", "@xiaozhi-client/calculator-mcp"] });
 * await mcpManager.connect();
 * const mcpAdapter = new SharedMCPAdapter(mcpManager);
 * const endpoint = new Endpoint("ws://...", mcpAdapter, 2000);
 * ```
 *
 * 使用方式 2：使用工厂方法（推荐，更简洁）
 * ```typescript
 * const endpoint = await Endpoint.create({
 *   endpointUrl: "ws://...",
 *   mcpServers: {
 *     calculator: { command: "npx", args: ["-y", "@xiaozhi-client/calculator-mcp"] }
 *   },
 *   reconnectDelay: 2000,
 * });
 * ```
 */
export class Endpoint {
  private endpointUrl: string;
  private ws: WebSocket | null = null;
  private connectionStatus = false;
  private serverInitialized = false;
  private mcpAdapter: IMCPServiceManager;

  // 连接状态管理
  private connectionState: ConnectionState = ConnectionState.DISCONNECTED;

  // 最后一次错误信息
  private lastError: string | null = null;

  // 连接超时定时器
  private connectionTimeout: NodeJS.Timeout | null = null;
  private rejectHandshake?: (reason: Error) => void;
  private heartbeatTimer?: NodeJS.Timeout;
  private initializationTimer?: NodeJS.Timeout;
  private lifecycle = 0;

  // 工具调用超时配置
  private toolCallTimeout = 30000;
  private reconnectDelay: number; // 重连延迟（毫秒）
  private onUnexpectedDisconnect?: (error?: string) => void;

  /**
   * 构造函数
   *
   * @param endpointUrl - 小智接入点 URL
   * @param mcpManager - MCP 服务管理器（依赖注入）
   * @param reconnectDelay - 可选的重连延迟（毫秒）
   */
  constructor(
    endpointUrl: string,
    mcpManager: IMCPServiceManager,
    reconnectDelay?: number,
    private readonly heartbeat: EndpointHeartbeatOptions = {}
  ) {
    this.endpointUrl = endpointUrl;
    this.reconnectDelay = reconnectDelay ?? 2000;

    // 使用注入的 MCP 管理器
    this.mcpAdapter = mcpManager;
  }

  /**
   * 工厂方法：使用声明式配置创建 Endpoint 实例
   *
   * 这是一个便捷方法，用于简化 Endpoint 的创建流程。
   * 内部会自动创建并配置 MCPManager，然后创建 Endpoint 实例。
   *
   * @param config - 配置对象
   * @returns Promise<Endpoint> - 已创建的 Endpoint 实例
   *
   * @example
   * ```typescript
   * const endpoint = await Endpoint.create({
   *   endpointUrl: "wss://api.xiaozhi.me/mcp/?token=...",
   *   mcpServers: {
   *     calculator: {
   *       command: "npx",
   *       args: ["-y", "@xiaozhi-client/calculator-mcp"]
   *     }
   *   },
   *   reconnectDelay: 2000
   * });
   * ```
   */
  static async create(config: EndpointCreateConfig): Promise<Endpoint> {
    // 动态导入相关模块
    const { InternalMCPManagerAdapter } = await import(
      "./internal-mcp-manager.js"
    );

    // 创建内部 MCP 管理器适配器配置
    const endpointConfig = {
      mcpServers: config.mcpServers,
      reconnectDelay: config.reconnectDelay,
    };

    // 使用 InternalMCPManagerAdapter 创建 MCP 管理器
    const internalMCPManager = new InternalMCPManagerAdapter(endpointConfig);

    try {
      // 初始化 MCP 管理器（这会连接所有 MCP 服务）
      await internalMCPManager.initialize();
    } catch (error) {
      // 清理已启动的资源
      await internalMCPManager.cleanup();
      throw error;
    }

    // 创建并返回 Endpoint 实例
    return new Endpoint(
      config.endpointUrl,
      internalMCPManager,
      config.reconnectDelay,
      config
    );
  }

  /**
   * 获取 Endpoint URL
   */
  getUrl(): string {
    return this.endpointUrl;
  }

  setDisconnectHandler(handler?: (error?: string) => void): void {
    this.onUnexpectedDisconnect = handler;
  }

  /**
   * 获取当前所有工具列表
   */
  getTools(): Tool[] {
    try {
      const allTools = this.mcpAdapter.getAllTools();

      return allTools.map((toolInfo) => ({
        name: toolInfo.name,
        description: toolInfo.description,
        inputSchema: ensureToolJSONSchemaFn(toolInfo.inputSchema),
      }));
    } catch {
      console.error("获取工具列表失败");
      return [];
    }
  }

  /**
   * 连接小智接入点
   */
  public async connect(): Promise<void> {
    if (this.connectionState === ConnectionState.CONNECTING) {
      throw new Error("连接正在进行中，请等待连接完成");
    }
    this.cleanupConnection();
    this.connectionState = ConnectionState.CONNECTING;
    const lifecycle = ++this.lifecycle;
    try {
      await this.mcpAdapter.initialize();
      if (lifecycle !== this.lifecycle)
        throw new EndpointConnectionCancelledError();
      await this.attemptConnection();
    } catch (error) {
      if (lifecycle === this.lifecycle) this.cleanupConnection();
      throw error;
    }
  }

  /**
   * 尝试建立连接
   */
  private async attemptConnection(): Promise<void> {
    console.debug(`正在连接小智接入点: ${sliceEndpoint(this.endpointUrl)}`);

    return new Promise((resolve, reject) => {
      this.rejectHandshake = reject;
      // 设置连接超时
      this.connectionTimeout = setTimeout(() => {
        const error = new Error("连接超时 (10000ms)");
        this.handleConnectionError(error);
      }, 10000);

      const socket: WebSocket = new WebSocket(this.endpointUrl);
      this.ws = socket;
      let activity: McpSessionActivity;

      socket.on("open", () => {
        this.rejectHandshake = undefined;
        this.handleConnectionSuccess();
        // 每个新连接单独等待初始化，不能让传输层 pong 无限延长等待。
        this.initializationTimer = setTimeout(() => {
          if (this.ws === socket && !this.serverInitialized) {
            this.handleConnectionError(
              new Error("MCP 连接五分钟仍未完成初始化")
            );
          }
        }, 5 * 60_000).unref();
        activity = new McpSessionActivity();
        this.startHeartbeat(socket, activity);
        resolve();
      });

      socket.on("message", (data) => {
        try {
          const message: MCPMessage = JSON.parse(data.toString());
          void this.handleMessage(message, socket).catch(() => {
            console.error("处理 MCP 消息失败");
          });
          activity.record(message, this.serverInitialized);
        } catch {
          console.error("MCP 消息解析错误");
        }
      });

      socket.on("close", (code) => {
        this.handleConnectionClose(code);
      });

      socket.on("error", () => {
        this.handleConnectionError(new Error("WebSocket 连接异常"));
      });
    });
  }

  /** 用传输层探活，MCP 长期没有工具调用也可以保持连接。 */
  private startHeartbeat(
    socket: WebSocket,
    activity: McpSessionActivity
  ): void {
    const interval = validTimerDelay(this.heartbeat.heartbeatInterval, 30000);
    const timeout = validTimerDelay(this.heartbeat.heartbeatTimeout, 10000);
    let sequence = 0;
    let pendingPing: string | undefined;

    const sendProbe = (id: string, retry: boolean) => {
      if (socket.readyState !== WebSocket.OPEN) return;
      socket.ping(id);
      this.heartbeatTimer = setTimeout(() => {
        if (retry) {
          this.handleConnectionError(
            new Error(`WebSocket 心跳连续两次超时 (${timeout}ms/次)`)
          );
        } else {
          // 沿用相同标识，第一次探测的迟到响应也有效。
          sendProbe(id, true);
        }
      }, timeout).unref();
    };

    const schedulePing = () => {
      this.heartbeatTimer = setTimeout(() => {
        pendingPing = String(++sequence);
        sendProbe(pendingPing, false);
      }, interval).unref();
    };

    socket.on("pong", (data: Buffer) => {
      if (pendingPing === undefined || data.toString() !== pendingPing) return;
      clearTimeout(this.heartbeatTimer);
      pendingPing = undefined;
      const reason = activity.timeoutReason();
      if (reason) {
        this.handleConnectionError(new Error(reason));
        return;
      }
      schedulePing();
    });
    schedulePing();
  }

  /**
   * 处理连接成功
   */
  private handleConnectionSuccess(): void {
    // 清理连接超时定时器
    if (this.connectionTimeout) {
      clearTimeout(this.connectionTimeout);
      this.connectionTimeout = null;
    }

    this.connectionStatus = true;
    this.connectionState = ConnectionState.CONNECTED;
    this.lastError = null;

    console.debug("MCP WebSocket 连接已建立");
  }

  /**
   * 处理连接错误
   */
  private handleConnectionError(error: Error): void {
    // 记录最后一次错误信息
    this.lastError = error.message;

    // 清理连接超时定时器
    if (this.connectionTimeout) {
      clearTimeout(this.connectionTimeout);
      this.connectionTimeout = null;
    }

    console.error("MCP WebSocket 错误:", error.message);

    // 清理当前连接
    this.cleanupConnection(true, error);
    this.onUnexpectedDisconnect?.(error.message);
  }

  /**
   * 处理连接关闭
   */
  private handleConnectionClose(code: number): void {
    this.cleanupConnection(false, new Error(`连接已关闭 (${code})`));
    console.info(`小智连接已关闭 (代码: ${code})`);
    this.onUnexpectedDisconnect?.();
  }

  /**
   * 清理连接资源
   */
  private cleanupConnection(terminate = false, handshakeError?: Error): void {
    this.rejectHandshake?.(
      handshakeError ?? new EndpointConnectionCancelledError()
    );
    this.rejectHandshake = undefined;
    clearTimeout(this.heartbeatTimer);
    this.heartbeatTimer = undefined;
    clearTimeout(this.initializationTimer);
    this.initializationTimer = undefined;
    // 清理 WebSocket
    if (this.ws) {
      this.ws.removeAllListeners();

      try {
        if (this.ws.readyState === WebSocket.CONNECTING) {
          // ws 中止握手后还会异步发出 error。
          this.ws.once("error", () => {});
          this.ws.terminate();
        } else if (terminate) {
          this.ws.terminate();
        } else if (this.ws.readyState === WebSocket.OPEN) {
          this.ws.close(1000, "Cleaning up connection");
        }
      } catch {
        console.debug("WebSocket 关闭时出现错误（已忽略）");
      }

      this.ws = null;
    }

    // 清理连接超时定时器
    if (this.connectionTimeout) {
      clearTimeout(this.connectionTimeout);
      this.connectionTimeout = null;
    }

    // 重置连接状态
    this.connectionStatus = false;
    this.serverInitialized = false;

    // 重置连接状态为已断开
    this.connectionState = ConnectionState.DISCONNECTED;
  }

  /**
   * 处理 MCP 消息
   */
  private async handleMessage(
    message: MCPMessage,
    socket = this.ws
  ): Promise<void> {
    if (message?.jsonrpc !== "2.0" || !message.method) return;
    switch (message.method) {
      case "initialize": {
        if (typeof message.id !== "string" && typeof message.id !== "number")
          return;
        const sent = await this.sendFrame(socket, {
          jsonrpc: "2.0",
          id: message.id,
          result: {
            protocolVersion: "2024-11-05",
            capabilities: {
              tools: { listChanged: false },
              logging: {},
            },
            serverInfo: {
              name: "xiaozhi-mcp-server",
              version: "1.0.0",
            },
          },
        });
        if (sent && this.ws === socket) {
          clearTimeout(this.initializationTimer);
          this.serverInitialized = true;
          console.debug("MCP 服务器初始化完成");
        }
        break;
      }

      case "notifications/initialized":
        // 通知无需应答，也不能替代 initialize 请求和响应。
        break;

      case "tools/list": {
        const tools = this.getTools();
        if (
          await this.sendFrame(socket, {
            jsonrpc: "2.0",
            id: message.id,
            result: { tools },
          })
        ) {
          console.debug(`MCP 工具列表已发送 (${tools.length}个工具)`);
        }
        break;
      }

      case "tools/call":
        await withToolCallId(() => this.handleToolCall(message, socket));
        break;

      case "ping":
        await this.sendFrame(socket, {
          jsonrpc: "2.0",
          id: message.id,
          result: {},
        });
        break;

      default:
        console.warn("未知的 MCP 请求");
    }
  }

  /** 所有回包只写入原请求的连接。发送回调只代表本地写出，不代表对端已读取。 */
  private async sendFrame(
    socket: WebSocket | null,
    response: ExtendedMCPMessage
  ): Promise<boolean> {
    const callId = getToolCallId();
    if (socket !== this.ws) {
      console.warn("丢弃旧连接响应", { callId });
      return false;
    }
    if (!this.connectionStatus || socket?.readyState !== WebSocket.OPEN) {
      console.error("无法发送响应", {
        callId,
        isConnected: this.connectionStatus,
        wsReadyState: socket?.readyState,
      });
      return false;
    }
    try {
      const data = JSON.stringify(response);
      await new Promise<void>((resolve, reject) => {
        socket.send(data, (error) => (error ? reject(error) : resolve()));
      });
      console.debug("响应已写出", {
        callId,
        responseSize: Buffer.byteLength(data),
      });
      return true;
    } catch {
      console.error("发送响应失败", { callId });
      return false;
    }
  }

  /**
   * 获取服务器状态
   */
  public getStatus(): EndpointConnectionStatus {
    const availableTools = this.mcpAdapter.getAllTools().length;

    return {
      connected: this.connectionStatus,
      initialized: this.serverInitialized,
      url: this.endpointUrl,
      availableTools,
      connectionState: this.connectionState,
      lastError: this.lastError,
    };
  }

  /**
   * 检查连接状态
   */
  public isConnected(): boolean {
    return this.connectionStatus;
  }

  public isInitialized(): boolean {
    return this.serverInitialized;
  }

  /**
   * 主动断开小智连接
   */
  public async disconnect(): Promise<void> {
    console.info("主动断开小智连接");
    this.lifecycle++;

    // 清理 WebSocket 连接
    this.cleanupConnection();
    await this.mcpAdapter.cleanup();
  }

  /**
   * 重连小智接入点
   */
  public async reconnect(delay = this.reconnectDelay): Promise<void> {
    console.info(`重连小智接入点: ${sliceEndpoint(this.endpointUrl)}`);

    // 此后的主动停用或其他连接操作会使本次重连失效。
    const disconnecting = this.disconnect();
    const lifecycle = this.lifecycle;
    await disconnecting;
    await new Promise((resolve) => setTimeout(resolve, delay));
    if (lifecycle !== this.lifecycle)
      throw new EndpointConnectionCancelledError();
    await this.connect();
  }

  /**
   * 处理工具调用请求
   */
  private async handleToolCall(
    request: MCPMessage,
    socket = this.ws
  ): Promise<void> {
    const callId = getToolCallId();
    if (request.id === undefined || request.id === null) {
      throw new ToolCallErrorClass(
        ToolCallErrorCodeEnum.INVALID_PARAMS,
        "请求 ID 不能为空"
      );
    }

    const requestId = request.id;
    const startTime = Date.now();
    const memoryCall = isMemoryToolName(
      (request.params as { name?: unknown } | undefined)?.name
    );
    // 为 768 字节工具结果及 JSON-RPC 外层保留空间，不截断请求 ID。
    if (memoryCall && Buffer.byteLength(JSON.stringify(requestId)) > 128) {
      console.warn("工具请求编号过长", { callId });
      socket?.close(1009, "Memory request ID exceeds 128 encoded bytes");
      return;
    }

    try {
      const params = validateToolCallParams(request.params);

      console.info("开始处理工具调用", {
        callId,
        toolName: params.name,
        hasArguments: !!params.arguments,
      });

      const result = await this.executeToolWithTimeout(
        params.name,
        params.arguments || {},
        this.toolCallTimeout
      );

      const response = {
        jsonrpc: "2.0" as const,
        id: requestId,
        result: {
          content: result.content || [
            { type: "text", text: JSON.stringify(result) },
          ],
          isError: !!result.isError,
        },
      };
      const oversized =
        memoryCall && Buffer.byteLength(JSON.stringify(response)) > 1024;
      if (oversized) {
        response.result = {
          isError: true,
          content: [
            {
              type: "text",
              text: "记忆响应超过传输上限，未完整送达。请重新读取；写入重试须保持原 requestId，不要重复新建。",
            },
          ],
        };
      }
      const sent = await this.sendFrame(socket, response);
      const summary = {
        callId,
        toolName: params.name,
        duration: `${Date.now() - startTime}ms`,
        sent,
      };
      if (response.result.isError) {
        console.error("工具调用失败", {
          ...summary,
          reason: oversized ? "响应超限" : "工具返回错误",
        });
      } else if (sent) {
        console.info("工具调用成功", summary);
      } else {
        console.warn("工具结果未发送", summary);
      }
    } catch (error) {
      await this.handleToolCallError(
        socket,
        error,
        requestId,
        Date.now() - startTime,
        memoryCall ? 1024 : undefined
      );
    }
  }

  /**
   * 带超时控制的工具执行
   */
  private async executeToolWithTimeout(
    toolName: string,
    arguments_: Record<string, unknown>,
    timeoutMs = 30000
  ): Promise<ToolCallResult> {
    return new Promise((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        reject(
          new ToolCallErrorClass(
            ToolCallErrorCodeEnum.TIMEOUT,
            `工具调用超时 (${timeoutMs}ms): ${toolName}`
          )
        );
      }, timeoutMs);

      this.mcpAdapter
        .callTool(toolName, arguments_)
        .then((result: ToolCallResult) => {
          clearTimeout(timeoutId);
          resolve(result);
        })
        .catch((error: unknown) => {
          clearTimeout(timeoutId);

          const errorMessage =
            error instanceof Error ? error.message : String(error);

          if (errorMessage.includes("未找到工具")) {
            reject(
              new ToolCallErrorClass(
                ToolCallErrorCodeEnum.TOOL_NOT_FOUND,
                `工具不存在: ${toolName}`
              )
            );
          } else {
            reject(
              new ToolCallErrorClass(
                ToolCallErrorCodeEnum.TOOL_EXECUTION_ERROR,
                `工具执行失败: ${errorMessage}`
              )
            );
          }
        });
    });
  }

  /**
   * 处理工具调用错误
   */
  private async handleToolCallError(
    socket: WebSocket | null,
    error: unknown,
    requestId: string | number,
    duration: number,
    maxBytes?: number
  ): Promise<void> {
    let errorResponse: {
      code: number;
      message: string;
      data?: unknown;
    };

    if (error instanceof ToolCallErrorClass) {
      errorResponse = {
        code: error.code,
        message: error.message,
        data: error.data,
      };
    } else {
      const errorMessage = error instanceof Error ? error.message : "未知错误";
      errorResponse = {
        code: ToolCallErrorCodeEnum.TOOL_EXECUTION_ERROR,
        message: errorMessage,
        data: { originalError: String(error) || "null" },
      };
    }

    if (
      maxBytes &&
      Buffer.byteLength(
        JSON.stringify({ jsonrpc: "2.0", id: requestId, error: errorResponse })
      ) > maxBytes
    ) {
      errorResponse = {
        code: errorResponse.code,
        message:
          "记忆工具调用未完成，请检查参数或服务状态；写入重试须保持原 requestId。",
      };
    }
    const sent = await this.sendFrame(socket, {
      jsonrpc: "2.0",
      id: requestId,
      error: errorResponse,
    });
    console.error("工具调用失败", {
      callId: getToolCallId(),
      duration: `${duration}ms`,
      code: errorResponse.code,
      sent,
    });
  }
}
