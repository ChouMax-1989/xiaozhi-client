import { type Socket, createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import type WebSocket from "ws";
import { WebSocketServer } from "ws";
import { EndpointManager } from "../manager.js";
import type { IMCPServiceManager } from "../types.js";

async function waitFor(condition: () => boolean, timeout = 800) {
  const end = Date.now() + timeout;
  while (!condition() && Date.now() < end) await delay(10);
  expect(condition()).toBe(true);
}

describe("端点真实 WebSocket 恢复", () => {
  let server: WebSocketServer | undefined;
  let stalledUpgrade: Socket | undefined;
  let manager: EndpointManager | undefined;
  afterEach(async () => {
    vi.useRealTimers();
    await manager?.cleanup();
    stalledUpgrade?.destroy();
    stalledUpgrade = undefined;
    for (const client of server?.clients ?? []) client.terminate();
    if (server)
      await new Promise<void>((resolve) => server?.close(() => resolve()));
    manager = undefined;
    server = undefined;
    vi.restoreAllMocks();
  });
  const adapter: IMCPServiceManager = {
    initialize: async () => {},
    cleanup: async () => {},
    getAllTools: () => [],
    callTool: async () => ({ content: [] }),
  };

  it.each(["连接超时", "主动断开", "手动重连"])(
    "清理仍在握手的真实 WebSocket：%s，连接请求能结束且异步错误不会使进程退出",
    async (operation) => {
      let attempts = 0;
      server = new WebSocketServer({
        host: "127.0.0.1",
        port: 0,
        verifyClient(info, done) {
          // 第一次升级始终不应答，后续连接正常。
          if (++attempts > 1) done(true);
          else stalledUpgrade = info.req.socket;
        },
      });
      await new Promise<void>((resolve) => server?.once("listening", resolve));
      const address = server.address();
      if (!address || typeof address === "string")
        throw new Error("没有监听地址");
      const url = `ws://127.0.0.1:${address.port}`;
      manager = new EndpointManager({ defaultReconnectDelay: 30 });
      manager.setMcpManager(adapter);
      manager.addEndpoint(url);
      if (operation === "连接超时")
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const first = manager.connect(url).then(
        () => "已结束",
        (error: Error) => error.message
      );
      await waitFor(() => attempts === 1);

      if (operation === "连接超时") {
        await vi.advanceTimersByTimeAsync(10_000);
        expect(await first).toContain("连接超时");
        await vi.advanceTimersByTimeAsync(30);
      } else {
        if (operation === "主动断开") await manager.disconnect(url);
        else await manager.reconnectEndpoint(url);
        expect(await Promise.race([first, delay(350, "未结束")])).toBe(
          "已结束"
        );
      }
      if (operation === "主动断开") {
        await delay(120);
        expect(attempts).toBe(1);
        expect(manager.isEndpointConnected(url)).toBe(false);
      } else {
        await waitFor(() => manager?.isEndpointConnected(url) === true);
        expect(attempts).toBe(2);
      }
    }
  );

  it.each([false, true])(
    "旧会话工具完成后不会把回包送往同编号的新会话，工具抛错：%s",
    async (throws) => {
      let finish!: () => void;
      const pending = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const callTool = vi.fn(async () => {
        await pending;
        if (throws) throw new Error("旧会话私密错误");
        return { content: [{ type: "text", text: "旧会话私密结果" }] };
      });
      const warn = vi.spyOn(console, "warn");
      const info = vi.spyOn(console, "info");
      const error = vi.spyOn(console, "error");
      server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
      await new Promise<void>((resolve) => server?.once("listening", resolve));
      const address = server.address();
      if (!address || typeof address === "string")
        throw new Error("没有监听地址");
      const url = `ws://127.0.0.1:${address.port}`;
      const clients: WebSocket[] = [];
      const received: string[] = [];
      server.on("connection", (client) => {
        clients.push(client);
        if (clients.length === 2)
          client.on("message", (m) => received.push(m.toString()));
      });
      manager = new EndpointManager({ defaultReconnectDelay: 25 });
      manager.setMcpManager({ ...adapter, callTool });
      manager.addEndpoint(url);
      await manager.connect();
      clients[0].send(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 27,
          method: "tools/call",
          params: { name: "memory__memory_search", arguments: {} },
        })
      );
      await waitFor(() => callTool.mock.calls.length === 1);
      clients[0].terminate();
      await waitFor(
        () => clients.length === 2 && !!manager?.isEndpointConnected(url)
      );
      clients[1].send(
        JSON.stringify({ jsonrpc: "2.0", id: 27, method: "initialize" })
      );
      await waitFor(() => received.length === 1);
      finish();
      await waitFor(() =>
        warn.mock.calls.some(([msg]) => msg === "丢弃旧连接响应")
      );
      // 新连接再发一次请求，等该响应到达后排除旧响应还在途中。
      clients[1].send(
        JSON.stringify({ jsonrpc: "2.0", id: 28, method: "ping" })
      );
      await waitFor(() => received.length >= 2);
      expect(received.map((m) => JSON.parse(m).id)).toEqual([27, 28]);
      expect(callTool).toHaveBeenCalledOnce();
      const callId = info.mock.calls.find(
        ([msg]) => msg === "开始处理工具调用"
      )?.[1].callId;
      expect(callId).toEqual(expect.any(String));
      expect(warn).toHaveBeenCalledWith("丢弃旧连接响应", { callId });
      const logs = JSON.stringify([
        warn.mock.calls,
        info.mock.calls,
        error.mock.calls,
      ]);
      expect(logs).not.toMatch(/旧会话私密|工具调用成功/);
    }
  );

  it("首次和常规重连都限时等待初始化，初始化后空闲不重连，停用后不再重试", async () => {
    server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => server?.once("listening", resolve));
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("没有监听地址");
    const url = `ws://127.0.0.1:${address.port}`;
    const clients: WebSocket[] = [];
    server.on("connection", (client) => clients.push(client));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    manager = new EndpointManager({
      defaultReconnectDelay: 30,
      heartbeatInterval: 1_000_000,
    });
    manager.setMcpManager(adapter);
    manager.addEndpoint(url);
    await manager.connect();
    const retry = async (count: number) => {
      await vi.advanceTimersByTimeAsync(30);
      await waitFor(
        () => clients.length === count && !!manager?.isEndpointConnected(url)
      );
    };
    const expire = async () => {
      await vi.advanceTimersByTimeAsync(299_999);
      expect(manager?.isEndpointConnected(url)).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(manager?.getEndpointStatus(url)).toMatchObject({
        connected: false,
        initialized: false,
        lastError: expect.stringContaining("初始化"),
      });
    };
    await expire();
    await retry(2);
    clients[1].terminate();
    await waitFor(() => !manager?.isEndpointConnected(url));
    await retry(3);
    await expire();
    await retry(4);
    clients[3].send(
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })
    );
    await waitFor(() => !!manager?.getEndpointStatus(url)?.initialized);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(clients).toHaveLength(4);
    expect(manager.getEndpointStatus(url)?.initialized).toBe(true);
    clients[3].terminate();
    await waitFor(() => !manager?.isEndpointConnected(url));
    await retry(5);
    await expire();
    await manager.disconnect(url);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(clients).toHaveLength(5);
  });

  it("手动重连等待期间主动关闭，不会再建立连接", async () => {
    server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => server?.once("listening", resolve));
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("没有监听地址");
    const url = `ws://127.0.0.1:${address.port}`;
    let connections = 0;
    server.on("connection", () => connections++);
    manager = new EndpointManager({ defaultReconnectDelay: 30 });
    manager.setMcpManager(adapter);
    manager.addEndpoint(url);
    await manager.connect();
    const reconnecting = manager.reconnect(url, 60);
    await manager.disconnect(url);
    await reconnecting;
    await delay(80);
    expect(connections).toBe(1);
    expect(manager.isEndpointConnected(url)).toBe(false);
  });

  it("云端规律 MCP 心跳消失时即使仍回 pong 也能恢复，普通空闲连接不受影响", async () => {
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => server?.once("listening", resolve));
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("没有监听地址");
    const url = `ws://127.0.0.1:${address.port}`;
    let connections = 0;
    let probes = 0;
    let responses = 0;
    let socket: WebSocket | undefined;
    server.on("connection", (client) => {
      connections++;
      socket = client;
      client.on("ping", () => probes++);
      client.on("message", () => responses++);
    });
    manager = new EndpointManager({
      defaultReconnectDelay: 20,
      heartbeatInterval: 15,
    });
    manager.setMcpManager(adapter);
    manager.addEndpoint(url);
    await manager.connect();
    const advance = async (ms: number) => {
      now += ms;
      const before = probes;
      await waitFor(() => probes >= before + 2);
    };
    const send = async (method: string) => {
      const before = responses;
      socket?.send(JSON.stringify({ jsonrpc: "2.0", id: before + 1, method }));
      await waitFor(() => responses > before);
    };

    // 仅出现过一次 ping，无法证明对端会定期发心跳。
    expect(manager.getEndpointStatus(url)?.initialized).toBe(false);
    await send("initialize");
    await send("ping");
    await advance(600_000);
    expect(connections).toBe(1);
    await send("ping");
    await advance(60_000);
    await send("ping");
    await advance(60_000);
    await send("ping");
    await advance(240_000);
    await send("tools/list");
    await advance(240_000);
    expect(connections).toBe(1);
    await advance(61_000);
    await waitFor(() => connections === 2);
    expect(manager.getEndpointStatus(url)?.initialized).toBe(false);

    await send("initialize");
    await advance(600_000);
    expect(connections).toBe(2);
    expect(manager.getEndpointStatus(url)?.initialized).toBe(true);
  });

  it("已初始化的连接静默失联后自动重连，新连接重新完成 MCP 握手", async () => {
    server = new WebSocketServer({
      host: "127.0.0.1",
      port: 0,
      autoPong: false,
    });
    await new Promise<void>((resolve) => server?.once("listening", resolve));
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("没有监听地址");
    const url = `ws://127.0.0.1:${address.port}`;
    let connections = 0;
    let probes = 0;
    let reply = true;
    let socket: WebSocket | undefined;
    const responses: string[] = [];
    server.on("connection", (client) => {
      const first = ++connections === 1;
      let attempts = 0;
      socket = client;
      client.on("message", (data) => responses.push(data.toString()));
      client.on("ping", (data) => {
        probes++;
        attempts++;
        if (!first && attempts === 1) client.pong("无关控制帧");
        if (!first && attempts > 1 && reply) client.pong(data);
      });
    });
    manager = new EndpointManager({
      defaultReconnectDelay: 150,
      heartbeatInterval: 40,
      heartbeatTimeout: 160,
    });
    manager.setMcpManager(adapter);
    manager.addEndpoint(url);
    await manager.connect();
    const initialize = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
    });
    socket?.send(initialize);
    await waitFor(() => responses.length === 1);
    expect(manager.getEndpointStatus(url)?.initialized).toBe(true);

    await waitFor(
      () => manager?.getEndpointStatus(url)?.connected === false,
      2500
    );
    expect(manager.getEndpointStatus(url)).toMatchObject({
      initialized: false,
      lastError: expect.stringContaining("心跳"),
    });
    await waitFor(
      () => connections === 2 && manager?.isEndpointConnected(url) === true
    );
    expect(manager.getConnectionStatus()[0].initialized).toBe(false);
    socket?.send(initialize);
    socket?.send(
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })
    );
    await waitFor(() => responses.length === 3);
    expect(JSON.parse(responses[2]).result.tools).toEqual([]);
    expect(manager.getConnectionStatus()[0].initialized).toBe(true);

    // 第二个连接只回传输层 pong，持续空闲也应保持已初始化。
    await waitFor(() => probes >= 7, 2500);
    expect(connections).toBe(2);
    expect(manager.isEndpointConnected(url)).toBe(true);

    // 在等待 pong 时主动停用，已作废的探测不应再触发报错或重连。
    reply = false;
    const previous = probes;
    await waitFor(() => probes > previous);
    await manager.disconnect(url);
    await delay(400);
    expect(connections).toBe(2);
    expect(manager.getEndpointStatus(url)).toMatchObject({
      connected: false,
      initialized: false,
      lastError: undefined,
    });
  });

  it("无 id 初始化通知不产生响应，远端断开后重连且主动停止后不重连", async () => {
    server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => server?.once("listening", resolve));
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("没有监听地址");
    let connections = 0;
    let socket: WebSocket | undefined;
    const messages: string[] = [];
    server.on("connection", (client) => {
      connections++;
      socket = client;
      client.on("message", (data) => messages.push(data.toString()));
    });
    manager = new EndpointManager({ defaultReconnectDelay: 30 });
    manager.setMcpManager(adapter);
    manager.addEndpoint(`ws://127.0.0.1:${address.port}`);
    await manager.connect();
    await waitFor(() => !!socket);
    socket?.send(
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })
    );
    await waitFor(() => messages.length === 1);
    expect(JSON.parse(messages[0]).result.capabilities.tools.listChanged).toBe(
      false
    );
    socket?.send(
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })
    );
    await delay(60);
    socket?.terminate();
    await waitFor(() => manager?.getConnectionStatus()[0].connected === false);
    await waitFor(() => connections >= 2);
    expect(messages).toHaveLength(1);
    expect(manager.getConnectionStatus()[0].connected).toBe(true);
    await manager.disconnect();
    const stoppedAt = connections;
    await delay(100);
    expect(connections).toBe(stoppedAt);
  });

  it("首次连接失败后服务恢复时自动连接", async () => {
    const reservation = createServer();
    await new Promise<void>((resolve) =>
      reservation.listen(0, "127.0.0.1", resolve)
    );
    const address = reservation.address();
    if (!address || typeof address === "string")
      throw new Error("没有保留端口");
    const port = address.port;
    await new Promise<void>((resolve) => reservation.close(() => resolve()));
    manager = new EndpointManager({ defaultReconnectDelay: 30 });
    manager.setMcpManager(adapter);
    manager.addEndpoint(`ws://127.0.0.1:${port}`);
    await manager.connect();
    expect(manager.getConnectionStatus()[0].connected).toBe(false);
    server = new WebSocketServer({ host: "127.0.0.1", port });
    await new Promise<void>((resolve) => server?.once("listening", resolve));
    await waitFor(() => manager?.getConnectionStatus()[0].connected === true);
  });

  it("手动重连失败不会报告已连接，服务恢复后继续重试", async () => {
    server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => server?.once("listening", resolve));
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("没有监听地址");
    const port = address.port;
    const url = `ws://127.0.0.1:${port}`;
    manager = new EndpointManager({ defaultReconnectDelay: 30 });
    manager.setMcpManager(adapter);
    manager.addEndpoint(url);
    await manager.connect();
    for (const client of server.clients) client.terminate();
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    server = undefined;
    await expect(manager.reconnectEndpoint(url)).rejects.toThrow();
    expect(manager.getConnectionStatus()[0]).toMatchObject({
      connected: false,
      initialized: false,
    });
    server = new WebSocketServer({ host: "127.0.0.1", port });
    await new Promise<void>((resolve) => server?.once("listening", resolve));
    await waitFor(() => manager?.getConnectionStatus()[0].connected === true);
  });
});
