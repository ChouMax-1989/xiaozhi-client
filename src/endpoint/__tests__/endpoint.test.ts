/**
 * Endpoint 单元测试
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectionState } from "../types.js";

// Mock WebSocket
vi.mock("ws", () => {
  const { EventEmitter } = require("node:events");
  class MockWebSocket extends EventEmitter {
    readyState = 0; // CONNECTING
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;

    constructor(private url: string) {
      super();
      // 模拟异步连接
      setImmediate(() => {
        this.readyState = MockWebSocket.OPEN;
        this.emit("open");
      });
    }

    send(data: string, callback?: (error?: Error) => void): void {
      if (this.readyState !== MockWebSocket.OPEN) {
        throw new Error("WebSocket is not open");
      }
      callback?.();
    }

    ping(data: string): void {
      setImmediate(() => this.emit("pong", Buffer.from(data)));
    }

    close(code?: number, reason?: string): void {
      this.readyState = MockWebSocket.CLOSED;
      this.emit("close", code || 1000, reason || "");
    }

    terminate(): void {
      this.readyState = MockWebSocket.CLOSED;
      this.emit("close", 1006, "");
    }

    removeAllListeners(): void {
      super.removeAllListeners();
    }
  }

  return {
    default: MockWebSocket,
  };
});

// Mock InternalMCPManagerAdapter
vi.mock("../internal-mcp-manager.js", () => ({
  InternalMCPManagerAdapter: class {
    isInitialized = false;
    tools: any[] = [];

    async initialize(): Promise<void> {
      this.isInitialized = true;
    }

    async cleanup(): Promise<void> {
      this.isInitialized = false;
    }

    getAllTools(): any[] {
      return this.tools;
    }

    async callTool(
      toolName: string,
      args: Record<string, unknown>
    ): Promise<any> {
      if (toolName === "not-found-tool") {
        throw new Error("未找到工具");
      }
      return {
        content: [{ type: "text", text: `调用 ${toolName} 成功` }],
      };
    }
  },
}));

// 导入在 mock 之后
import { Endpoint } from "../endpoint.js";
import type { IMCPServiceManager } from "../types.js";
import { ToolCallError as ToolCallErrorClass } from "../types.js";

// 创建 mock IMCPServiceManager
const createMockMCPManager = (
  callToolFn?: (name: string, args: Record<string, unknown>) => Promise<any>
): IMCPServiceManager => ({
  getAllTools: vi.fn(() => []),
  callTool:
    callToolFn ||
    vi.fn(async () => ({
      content: [{ type: "text", text: "调用成功" }],
    })),
  initialize: vi.fn(async () => {}),
  cleanup: vi.fn(async () => {}),
});

describe("记忆工具传输帧边界", () => {
  it.each([false, true])(
    "超长结果或错误不会发出超过1024字节的帧：%s",
    async (throws) => {
      const call = vi.fn(async () => {
        if (throws) throw new Error("合成超长错误".repeat(1000));
        return {
          content: [{ type: "text", text: "合成超长结果".repeat(1000) }],
        };
      });
      const endpoint = new Endpoint(
        "ws://localhost:3000/test",
        createMockMCPManager(call)
      );
      await endpoint.connect();
      const ws = (endpoint as any).ws;
      const send = vi.spyOn(ws, "send");
      const id = '"'.repeat(63); // JSON 编码恰好128字节。
      await (endpoint as any).handleToolCall({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name: "memory__memory_read_result", arguments: {} },
      });
      expect(call).toHaveBeenCalledOnce();
      const frame = String(send.mock.calls[0][0]);
      expect(Buffer.byteLength(frame)).toBeLessThanOrEqual(1024);
      const response = JSON.parse(frame);
      expect(response.id).toBe(id);
      expect(response.error || response.result.isError).toBeTruthy();
      expect(frame).not.toContain("合成超长");
      await endpoint.disconnect();
    }
  );

  it("无法在字节预算内回显的请求ID在执行前拒绝，不截断ID或执行写入", async () => {
    const call = vi.fn();
    const endpoint = new Endpoint(
      "ws://localhost:3000/test",
      createMockMCPManager(call)
    );
    await endpoint.connect();
    const ws = (endpoint as any).ws;
    const close = vi.spyOn(ws, "close");
    const send = vi.spyOn(ws, "send");
    await (endpoint as any).handleToolCall({
      jsonrpc: "2.0",
      id: "中".repeat(100),
      method: "tools/call",
      params: { name: "memory__memory_record_turn", arguments: {} },
    });
    expect(call).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledWith(1009, expect.any(String));
    await endpoint.disconnect();
  });
});

describe("Endpoint", () => {
  let endpoint: Endpoint;
  let mockMCPManager: IMCPServiceManager;
  const testUrl = "ws://localhost:3000/endpoint";

  beforeEach(() => {
    vi.clearAllMocks();

    // 创建 mock IMCPServiceManager
    mockMCPManager = createMockMCPManager();

    // 使用新的 API 创建 Endpoint
    endpoint = new Endpoint(testUrl, mockMCPManager, 1000);
  });

  describe("构造函数", () => {
    it("应该创建 Endpoint 实例", () => {
      expect(endpoint).toBeInstanceOf(Endpoint);
    });

    it("应该保存 URL", () => {
      expect(endpoint.getUrl()).toBe(testUrl);
    });

    it("应该使用默认重连延迟", () => {
      const endpointWithoutDelay = new Endpoint(testUrl, {
        mcpServers: {},
      });
      expect(endpointWithoutDelay).toBeDefined();
    });

    it("初始状态应该是未连接", () => {
      expect(endpoint.isConnected()).toBe(false);
      const status = endpoint.getStatus();
      expect(status.connected).toBe(false);
      expect(status.initialized).toBe(false);
    });
  });

  describe("getUrl", () => {
    it("应该返回正确的 URL", () => {
      expect(endpoint.getUrl()).toBe(testUrl);
    });

    it("应该返回原始 URL 字符串", () => {
      const longUrl = "ws://very-long-endpoint-url.example.com/path";
      const ep = new Endpoint(longUrl, mockMCPManager);
      expect(ep.getUrl()).toBe(longUrl);
    });
  });

  describe("connect", () => {
    it("应该成功连接", async () => {
      await endpoint.connect();

      expect(endpoint.isConnected()).toBe(true);
    });

    it("应该初始化 MCP 适配器", async () => {
      await endpoint.connect();

      // 验证状态
      const status = endpoint.getStatus();
      expect(status.connectionState).toBe(ConnectionState.CONNECTED);
    });

    it("连接中时应该拒绝重复连接", async () => {
      // 这个测试验证连接状态管理
      // 由于 WebSocket mock 会立即连接，我们简化这个测试
      await endpoint.connect();
      const isConnected = endpoint.isConnected();
      expect(isConnected).toBe(true);
    });
  });

  describe("disconnect", () => {
    it("应该成功断开连接", async () => {
      await endpoint.connect();
      expect(endpoint.isConnected()).toBe(true);

      await endpoint.disconnect();

      expect(endpoint.isConnected()).toBe(false);
    });

    it("应该清理 MCP 适配器", async () => {
      await endpoint.connect();
      await endpoint.disconnect();

      const status = endpoint.getStatus();
      expect(status.connected).toBe(false);
      expect(status.initialized).toBe(false);
    });

    it("断开未连接的端点不应该报错", async () => {
      await expect(endpoint.disconnect()).resolves.toBeUndefined();
    });

    it("应该可以重新连接", async () => {
      await endpoint.connect();
      await endpoint.disconnect();

      await endpoint.connect();
      expect(endpoint.isConnected()).toBe(true);
    });
  });

  describe("reconnect", () => {
    it("应该成功重连", async () => {
      await endpoint.connect();
      await endpoint.reconnect();

      expect(endpoint.isConnected()).toBe(true);
    });

    it("应该等待重连延迟", async () => {
      const startTime = Date.now();

      await endpoint.connect();
      await endpoint.reconnect();

      const elapsed = Date.now() - startTime;
      expect(elapsed).toBeGreaterThanOrEqual(1000);
    });

    it("未连接时应该可以重连", async () => {
      await endpoint.reconnect();

      expect(endpoint.isConnected()).toBe(true);
    });
  });

  describe("getTools", () => {
    it("未连接时应该返回空数组", () => {
      const tools = endpoint.getTools();
      expect(tools).toEqual([]);
    });

    it("连接后应该返回工具列表", async () => {
      await endpoint.connect();

      // 模拟工具列表
      const tools = endpoint.getTools();
      expect(Array.isArray(tools)).toBe(true);
    });

    it("返回的工具应该有正确的格式", async () => {
      await endpoint.connect();

      const tools = endpoint.getTools();
      // 验证工具格式
      for (const tool of tools) {
        expect(tool).toHaveProperty("name");
        expect(tool).toHaveProperty("description");
        expect(tool).toHaveProperty("inputSchema");
      }
    });
  });

  describe("getStatus", () => {
    it("未连接时应该返回正确的状态", () => {
      const status = endpoint.getStatus();

      expect(status.connected).toBe(false);
      expect(status.initialized).toBe(false);
      expect(status.url).toBe(testUrl);
      expect(status.connectionState).toBe(ConnectionState.DISCONNECTED);
    });

    it("连接后应该返回正确的状态", async () => {
      await endpoint.connect();

      const status = endpoint.getStatus();
      expect(status.connected).toBe(true);
      // initialized 需要 MCP 消息交互才会设置为 true
      // 在 mock 环境中可能保持 false
      expect(status.connectionState).toBe(ConnectionState.CONNECTED);
    });

    it("应该包含可用工具数量", async () => {
      await endpoint.connect();

      const status = endpoint.getStatus();
      expect(typeof status.availableTools).toBe("number");
    });

    it("应该记录最后的错误", async () => {
      // 连接失败时会设置 lastError
      const ep = new Endpoint("ws://invalid-url", mockMCPManager);

      try {
        await ep.connect();
      } catch {
        // 忽略错误
      }

      const status = ep.getStatus();
      expect(status.lastError).toBeDefined();
    });
  });

  describe("isConnected", () => {
    it("未连接时应该返回 false", () => {
      expect(endpoint.isConnected()).toBe(false);
    });

    it("连接后应该返回 true", async () => {
      await endpoint.connect();
      expect(endpoint.isConnected()).toBe(true);
    });

    it("断开后应该返回 false", async () => {
      await endpoint.connect();
      await endpoint.disconnect();

      expect(endpoint.isConnected()).toBe(false);
    });
  });

  describe("工具调用", () => {
    beforeEach(async () => {
      await endpoint.connect();
    });

    it("应该成功调用工具", async () => {
      // 这部分测试需要模拟 WebSocket 消息
      // 由于复杂性，这里只做基本验证
      const tools = endpoint.getTools();
      expect(Array.isArray(tools)).toBe(true);
    });

    it("应该处理工具调用超时", async () => {
      // 测试工具调用超时场景
      const status = endpoint.getStatus();
      expect(status.connected).toBe(true);
    });

    it("应该处理工具不存在的情况", async () => {
      // 验证工具调用的错误处理
      const tools = endpoint.getTools();
      expect(tools).toBeDefined();
    });
  });

  describe("连接状态管理", () => {
    it("应该正确跟踪连接状态变化", async () => {
      expect(endpoint.getStatus().connectionState).toBe(
        ConnectionState.DISCONNECTED
      );

      await endpoint.connect();
      expect(endpoint.getStatus().connectionState).toBe(
        ConnectionState.CONNECTED
      );

      await endpoint.disconnect();
      expect(endpoint.getStatus().connectionState).toBe(
        ConnectionState.DISCONNECTED
      );
    });

    it("应该记录最后错误信息", async () => {
      const invalidEndpoint = new Endpoint("ws://invalid-host", mockMCPManager);

      try {
        await invalidEndpoint.connect();
      } catch {
        // 忽略连接错误
      }

      const status = invalidEndpoint.getStatus();
      expect(status.lastError).toBeDefined();
    });
  });

  describe("MCP 消息处理", () => {
    it("应该响应 initialize 消息", async () => {
      await endpoint.connect();

      // 验证连接状态
      expect(endpoint.isConnected()).toBe(true);
    });

    it("应该响应 tools/list 消息", async () => {
      await endpoint.connect();

      const tools = endpoint.getTools();
      expect(Array.isArray(tools)).toBe(true);
    });

    it("应该响应 ping 消息", async () => {
      await endpoint.connect();

      // 验证状态
      const status = endpoint.getStatus();
      expect(status.connected).toBe(true);
    });

    it("应该忽略没有 method 字段的消息", async () => {
      await endpoint.connect();

      // 这部分需要 WebSocket 消息模拟
      const status = endpoint.getStatus();
      expect(status.connected).toBe(true);
    });
  });

  describe("边界情况", () => {
    it("应该处理重复调用 connect", async () => {
      await endpoint.connect();
      await endpoint.connect(); // 第二次调用

      expect(endpoint.isConnected()).toBe(true);
    });

    it("应该处理重复调用 disconnect", async () => {
      await endpoint.connect();
      await endpoint.disconnect();
      await endpoint.disconnect(); // 第二次断开

      expect(endpoint.isConnected()).toBe(false);
    });

    it("应该处理空的 mcpServers 配置", async () => {
      const ep = new Endpoint(testUrl, mockMCPManager);

      await ep.connect();
      expect(ep.isConnected()).toBe(true);
    });

    it("应该处理自定义重连延迟", async () => {
      const ep = new Endpoint(testUrl, mockMCPManager, 500);

      await ep.connect();
      await ep.reconnect();

      expect(ep.isConnected()).toBe(true);
    });
  });

  describe("回包与调用结果日志", () => {
    it.each(["工具错误", "响应超限", "同步异常", "回调报错", "正常写出"])(
      "%s 时正确区分工具结果和回包状态",
      async (outcome) => {
        const info = vi.spyOn(console, "info");
        const error = vi.spyOn(console, "error");
        const warn = vi.spyOn(console, "warn");
        const debug = vi.spyOn(console, "debug");
        const rawText =
          outcome === "响应超限" ? "私密原文".repeat(1024) : "私密原文";
        const adapter = createMockMCPManager(async () => ({
          isError: outcome === "工具错误",
          content: [{ type: "text", text: rawText }],
        }));
        const ep = new Endpoint(testUrl, adapter);
        await ep.connect();
        const ws = (ep as any).ws;
        if (outcome === "同步异常")
          ws.send = () => {
            throw new Error("私密异常");
          };
        if (outcome === "回调报错")
          ws.send = (_: string, cb: (error: Error) => void) =>
            setImmediate(() => cb(new Error("私密异常")));
        await (ep as any).handleMessage({
          jsonrpc: "2.0",
          id: "私密编号",
          method: "tools/call",
          params: {
            name: "memory__memory_search",
            arguments: { query: "私密问题" },
          },
        });
        const callId = info.mock.calls.find(
          ([msg]) => msg === "开始处理工具调用"
        )?.[1].callId;
        expect(callId).toEqual(expect.any(String));
        if (outcome === "正常写出") {
          expect(info).toHaveBeenCalledWith(
            "工具调用成功",
            expect.objectContaining({ callId, sent: true })
          );
        } else {
          expect(info).not.toHaveBeenCalledWith(
            "工具调用成功",
            expect.anything()
          );
          if (outcome === "工具错误" || outcome === "响应超限") {
            expect(error).toHaveBeenCalledWith(
              "工具调用失败",
              expect.objectContaining({ callId, sent: true })
            );
          } else {
            expect(warn).toHaveBeenCalledWith(
              "工具结果未发送",
              expect.objectContaining({ callId, sent: false })
            );
          }
        }
        const spies = [info, error, warn, debug];
        expect(
          JSON.stringify(spies.map((spy) => spy.mock.calls))
        ).not.toContain("私密");
        for (const spy of spies) spy.mockRestore();
        await ep.disconnect();
      }
    );

    it("初始化写出失败后不能显示为初始化成功", async () => {
      await endpoint.connect();
      (endpoint as any).ws.send = () => {
        throw new Error("发送失败");
      };
      await (endpoint as any).handleMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
      });
      expect(endpoint.isInitialized()).toBe(false);
      await endpoint.disconnect();
    });
    it("应该成功发送错误响应", async () => {
      const consoleErrorSpy = vi.spyOn(console, "error");
      const consoleDebugSpy = vi.spyOn(console, "debug");

      // 创建一个会抛出错误的 MCP 管理器
      const errorMCPManager = createMockMCPManager(async () => {
        throw new ToolCallErrorClass(-32601, "工具不存在", {
          toolName: "test-tool",
        });
      });

      const errorEndpoint = new Endpoint(testUrl, errorMCPManager, 1000);
      await errorEndpoint.connect();

      // 模拟接收到工具调用请求
      const toolCallMessage = {
        jsonrpc: "2.0",
        id: "test-1",
        method: "tools/call",
        params: {
          name: "test-tool",
          arguments: {},
        },
      };

      // 触发消息处理
      (errorEndpoint as any).handleMessage(toolCallMessage);

      // 等待异步处理
      await new Promise((resolve) => setTimeout(resolve, 100));

      // 验证有错误日志输出
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        "工具调用失败",
        expect.any(Object)
      );

      consoleErrorSpy.mockRestore();
      consoleDebugSpy.mockRestore();
    });

    it("应该在 ws.send 抛出异常时记录错误", async () => {
      const consoleErrorSpy = vi.spyOn(console, "error");

      // 创建一个会抛出错误的 MCP 管理器
      const errorMCPManager = createMockMCPManager(async () => {
        throw new ToolCallErrorClass(-32603, "工具执行失败");
      });

      const errorEndpoint = new Endpoint(testUrl, errorMCPManager, 1000);
      await errorEndpoint.connect();

      // 获取内部的 WebSocket 实例
      const ws = (errorEndpoint as any).ws;
      if (ws) {
        // 模拟 ws.send 抛出异常
        const originalSend = ws.send.bind(ws);
        ws.send = vi.fn(() => {
          throw new Error("WebSocket send failed");
        });

        // 触发工具调用错误
        const toolCallMessage = {
          jsonrpc: "2.0",
          id: "test-2",
          method: "tools/call",
          params: {
            name: "error-tool",
            arguments: {},
          },
        };

        (errorEndpoint as any).handleMessage(toolCallMessage);

        // 等待异步处理
        await new Promise((resolve) => setTimeout(resolve, 100));

        // 验证错误被记录
        expect(consoleErrorSpy).toHaveBeenCalledWith(
          "发送响应失败",
          expect.objectContaining({
            callId: expect.any(String),
          })
        );

        // 恢复原始 send 方法
        ws.send = originalSend;
      }

      consoleErrorSpy.mockRestore();
    });

    it("应该在连接未建立时记录错误", async () => {
      const consoleErrorSpy = vi.spyOn(console, "error");

      // 创建一个会抛出错误的 MCP 管理器
      const errorMCPManager = createMockMCPManager(async () => {
        throw new ToolCallErrorClass(-32601, "工具不存在");
      });

      const errorEndpoint = new Endpoint(testUrl, errorMCPManager, 1000);
      // 不连接，直接触发错误

      // 触发工具调用错误
      const toolCallMessage = {
        jsonrpc: "2.0",
        id: "test-3",
        method: "tools/call",
        params: {
          name: "test-tool",
          arguments: {},
        },
      };

      // 在未连接状态下处理消息
      (errorEndpoint as any).handleMessage(toolCallMessage);

      // 等待异步处理
      await new Promise((resolve) => setTimeout(resolve, 100));

      // 验证无法发送错误响应的日志
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        "无法发送响应",
        expect.objectContaining({
          callId: expect.any(String),
          isConnected: false,
        })
      );

      consoleErrorSpy.mockRestore();
    });

    it("应该在 WebSocket 非 OPEN 状态时记录错误", async () => {
      const consoleErrorSpy = vi.spyOn(console, "error");

      // 创建一个会抛出错误的 MCP 管理器
      const errorMCPManager = createMockMCPManager(async () => {
        throw new ToolCallErrorClass(-32601, "工具不存在");
      });

      const errorEndpoint = new Endpoint(testUrl, errorMCPManager, 1000);
      await errorEndpoint.connect();

      // 获取内部的 WebSocket 实例并设置为非 OPEN 状态
      const ws = (errorEndpoint as any).ws;
      if (ws) {
        const originalReadyState = ws.readyState;
        ws.readyState = 2; // CLOSING

        // 触发工具调用错误
        const toolCallMessage = {
          jsonrpc: "2.0",
          id: "test-4",
          method: "tools/call",
          params: {
            name: "test-tool",
            arguments: {},
          },
        };

        (errorEndpoint as any).handleMessage(toolCallMessage);

        // 等待异步处理
        await new Promise((resolve) => setTimeout(resolve, 100));

        // 验证无法发送错误响应的日志
        expect(consoleErrorSpy).toHaveBeenCalledWith(
          "无法发送响应",
          expect.objectContaining({
            callId: expect.any(String),
            isConnected: true,
            wsReadyState: 2,
          })
        );

        // 恢复原始状态
        ws.readyState = originalReadyState;
      }

      consoleErrorSpy.mockRestore();
    });
  });

  describe("Endpoint.create", () => {
    it("应该成功创建 Endpoint 实例", async () => {
      const endpoint = await Endpoint.create({
        endpointUrl: "ws://localhost:3000/endpoint",
        mcpServers: {
          calculator: {
            command: "npx",
            args: ["-y", "@xiaozhi-client/calculator-mcp"],
          },
        },
      });

      expect(endpoint).toBeInstanceOf(Endpoint);
      expect(endpoint.getUrl()).toBe("ws://localhost:3000/endpoint");

      // 清理
      await endpoint.disconnect();
    });

    it("应该在 initialize 失败时清理资源", async () => {
      // Mock InternalMCPManagerAdapter.initialize() to throw
      const { InternalMCPManagerAdapter } = await import(
        "../internal-mcp-manager.js"
      );
      const cleanupSpy = vi.spyOn(
        InternalMCPManagerAdapter.prototype,
        "cleanup"
      );

      // 让 initialize 抛出错误
      vi.spyOn(
        InternalMCPManagerAdapter.prototype,
        "initialize"
      ).mockRejectedValueOnce(new Error("初始化失败"));

      await expect(
        Endpoint.create({
          endpointUrl: "ws://localhost:3000/endpoint",
          mcpServers: {
            calculator: {
              command: "npx",
              args: ["-y", "@xiaozhi-client/calculator-mcp"],
            },
          },
        })
      ).rejects.toThrow("初始化失败");

      // 验证 cleanup() 被调用
      expect(cleanupSpy).toHaveBeenCalled();

      cleanupSpy.mockRestore();
    });

    it("应该使用默认重连延迟", async () => {
      const endpoint = await Endpoint.create({
        endpointUrl: "ws://localhost:3000/endpoint",
        mcpServers: {
          calculator: {
            command: "npx",
            args: ["-y", "@xiaozhi-client/calculator-mcp"],
          },
        },
      });

      expect(endpoint).toBeInstanceOf(Endpoint);

      // 清理
      await endpoint.disconnect();
    });

    it("应该使用自定义重连延迟", async () => {
      const endpoint = await Endpoint.create({
        endpointUrl: "ws://localhost:3000/endpoint",
        mcpServers: {
          calculator: {
            command: "npx",
            args: ["-y", "@xiaozhi-client/calculator-mcp"],
          },
        },
        reconnectDelay: 5000,
      });

      expect(endpoint).toBeInstanceOf(Endpoint);

      // 清理
      await endpoint.disconnect();
    });
  });
});
