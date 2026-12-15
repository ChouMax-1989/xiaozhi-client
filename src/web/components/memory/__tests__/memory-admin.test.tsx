import "@testing-library/jest-dom/vitest";
import { MemoryDetailSheet } from "@/components/memory/memory-detail";
import { MemoryEntries } from "@/components/memory/memory-entries";
import { MemoryOperations } from "@/components/memory/memory-history";
import { MemorySettingsForm } from "@/components/memory/memory-settings";
import { memoryApi } from "@/services/memoryApi";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  MemoryAdminSettings,
  MemoryDetailView,
  MemoryRecord,
} from "../../../../types/memory-admin";

vi.mock("@/components/restart-button", () => ({
  RestartButton: () => <button type="button">重启服务</button>,
}));

const settings: MemoryAdminSettings = {
  configured: true,
  serviceName: "local-memory",
  agentId: "agent-example",
  ownerId: "owner-example",
  databasePath: "/data/memory.sqlite",
  tokenConfigured: true,
  syncIntervalSeconds: 0,
  syncMaxRequests: 100,
  identityLocked: true,
  restartRequired: false,
};

const memory: MemoryRecord = {
  id: "memory-example",
  revision: 3,
  scope: "owner-example",
  subject: { kind: "speaker" },
  facet: "饮食偏好",
  value: "喜欢无糖绿茶",
  assertion: "explicit",
  conditions: "平时",
  status: "active",
  observedAt: null,
  validFrom: null,
  validUntil: null,
  sources: [
    { messageId: "message-example", revision: 1, quote: "我喜欢喝无糖绿茶。" },
  ],
  reason: "用户明确表达",
  supersedes: null,
  createdAt: "2026-11-13T08:00:00Z",
};

const detail: MemoryDetailView = {
  memory,
  versions: [memory],
  sources: [
    {
      ...memory.sources[0],
      currentRevision: 2,
      message: {
        id: "message-example",
        sourceId: "official-example",
        chatId: "chat-example",
        role: "user",
        content: "我喜欢喝无糖绿茶。晚上一般不喝。",
        createdAt: "2026-11-13T07:00:00Z",
        revision: 1,
        processedRevision: 1,
      },
    },
  ],
};

const candidate: MemoryDetailView = {
  memory: { ...memory, status: "candidate" },
  versions: [{ ...memory, status: "candidate" }],
  sources: detail.sources.map((source) => ({
    ...source,
    currentRevision: source.revision,
    message: source.message
      ? { ...source.message, origin: "model_reported", createdAt: null }
      : null,
  })),
};

function ok(data: unknown) {
  return new Response(JSON.stringify({ success: true, data }), {
    headers: { "Content-Type": "application/json" },
  });
}

describe("记忆库管理交互", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("翻页后搜索和状态筛选均从第一页重新请求", async () => {
    const requests: URL[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockImplementation(async (input) => {
        const url = new URL(String(input), "http://localhost");
        requests.push(url);
        if (url.pathname.endsWith("/captures")) return ok([]);
        return ok({
          items: [memory],
          page: Number(url.searchParams.get("page")),
          pageSize: 12,
          total: 25,
        });
      })
    );
    const user = userEvent.setup();
    render(<MemoryEntries revision={0} onSelect={vi.fn()} />);
    await screen.findByText("喜欢无糖绿茶");
    await user.click(screen.getByRole("button", { name: "下一页" }));
    await waitFor(() =>
      expect(requests[requests.length - 1]?.searchParams.get("page")).toBe("2")
    );
    await user.type(screen.getByLabelText("搜索记忆"), "绿茶");
    await user.click(screen.getByRole("button", { name: "搜索" }));
    await waitFor(() => {
      expect(requests[requests.length - 1]?.searchParams.get("page")).toBe("1");
      expect(requests[requests.length - 1]?.searchParams.get("query")).toBe(
        "绿茶"
      );
    });
    await user.click(screen.getByLabelText("记忆状态"));
    await user.click(screen.getByRole("option", { name: "候选" }));
    await waitFor(() => {
      const matches = requests.filter((url) =>
        url.pathname.endsWith("/entries")
      );
      const latest = matches[matches.length - 1];
      expect(latest?.searchParams.get("status")).toBe("candidate");
      expect(latest?.searchParams.get("page")).toBe("1");
    });
    expect(await screen.findByText("没有待核验的暂存内容")).toBeInTheDocument();
  });

  it("凭据只提交到专用接口并立即清空，不写浏览器存储", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(ok({ configured: true }));
    vi.stubGlobal("fetch", fetchMock);
    const storage = vi.spyOn(Storage.prototype, "setItem");
    const onCredentialSaved = vi.fn();
    const user = userEvent.setup();
    render(
      <MemorySettingsForm
        settings={settings}
        ready
        onSaved={vi.fn()}
        onCredentialSaved={onCredentialSaved}
      />
    );
    await user.click(screen.getByText("高级设置"));
    const input = screen.getByLabelText("替换访问 Token");
    expect(input).toHaveAttribute("type", "password");
    await user.type(input, "example-test-token");
    await user.click(screen.getByRole("button", { name: "保存凭据" }));
    expect(input).toHaveValue("");
    await waitFor(() => expect(onCredentialSaved).toHaveBeenCalledOnce());
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/memory/credential",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ token: "example-test-token" }),
        cache: "no-store",
      })
    );
    expect(storage).not.toHaveBeenCalled();
    expect(screen.getByLabelText("小智智能体 ID（必填）")).toHaveAttribute(
      "readonly"
    );
    expect(screen.getByLabelText("记忆归属标识（选填）")).toHaveAttribute(
      "readonly"
    );
  });

  it("关闭自动同步保存为零，保存响应明确要求重启", async () => {
    const saved = { ...settings, restartRequired: true };
    const save = vi.spyOn(memoryApi, "saveSettings").mockResolvedValue(saved);
    const onSaved = vi.fn();
    const user = userEvent.setup();
    const props = {
      settings,
      ready: true,
      onSaved,
      onCredentialSaved: vi.fn(),
    };
    const { rerender } = render(<MemorySettingsForm {...props} />);
    await user.click(screen.getByRole("button", { name: "保存设置" }));
    await waitFor(() =>
      expect(save).toHaveBeenCalledWith({
        agentId: settings.agentId,
        ownerId: settings.ownerId,
        syncIntervalSeconds: 0,
        syncMaxRequests: 100,
      })
    );
    expect(onSaved).toHaveBeenCalledWith(saved);
    rerender(<MemorySettingsForm {...props} settings={saved} />);
    expect(screen.getByText("设置已保存，等待重启")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "重启服务" })
    ).toBeInTheDocument();
  });

  it("高级导入选项通过关联表单保存，导出和备份保持独立", async () => {
    const save = vi
      .spyOn(memoryApi, "saveSettings")
      .mockResolvedValue(settings);
    const exportData = vi
      .spyOn(memoryApi, "export")
      .mockResolvedValue(undefined);
    const createBackup = vi
      .spyOn(memoryApi, "backup")
      .mockResolvedValue({ fileName: "test.sqlite", bytes: 4096 });
    const downloadBackup = vi
      .spyOn(memoryApi, "downloadBackup")
      .mockResolvedValue(undefined);
    const user = userEvent.setup();
    render(
      <MemorySettingsForm
        settings={settings}
        ready
        onSaved={vi.fn()}
        onCredentialSaved={vi.fn()}
      />
    );
    await user.click(screen.getByText("高级设置"));
    await user.click(screen.getByLabelText("自动同步对话历史"));
    const intervalInput = screen.getByLabelText(
      "同步间隔（秒）"
    ) as HTMLInputElement;
    const limitInput = screen.getByLabelText(
      "每轮请求上限"
    ) as HTMLInputElement;
    expect(intervalInput.form?.id).toBe("memory-settings-form");
    expect(limitInput.form?.id).toBe("memory-settings-form");
    fireEvent.change(intervalInput, { target: { value: "600" } });
    fireEvent.change(limitInput, { target: { value: "25" } });
    await user.click(screen.getByRole("button", { name: "保存导入选项" }));
    await waitFor(() =>
      expect(save).toHaveBeenCalledWith({
        agentId: settings.agentId,
        ownerId: settings.ownerId,
        syncIntervalSeconds: 600,
        syncMaxRequests: 25,
      })
    );
    await user.click(screen.getByRole("button", { name: "导出完整 JSON" }));
    await waitFor(() => expect(exportData).toHaveBeenCalledOnce());
    await user.click(screen.getByRole("button", { name: "创建并下载备份" }));
    await waitFor(() => expect(createBackup).toHaveBeenCalledOnce());
    await waitFor(() =>
      expect(downloadBackup).toHaveBeenCalledWith("test.sqlite")
    );
  });

  it("容器部署显示 NAS 和 Compose 重启指引，不提供本机重启按钮", () => {
    render(
      <MemorySettingsForm
        settings={{ ...settings, restartRequired: true, containerMode: true }}
        ready
        onSaved={vi.fn()}
        onCredentialSaved={vi.fn()}
      />
    );
    expect(
      screen.getByText(/请在 NAS 容器管理界面重启此容器/)
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "docker compose -f docker/docker-compose.yml restart xiaozhi-client"
      )
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "重启服务" })
    ).not.toBeInTheDocument();
  });

  it("拒绝小于一分钟的自动同步与越界请求上限", async () => {
    const save = vi.spyOn(memoryApi, "saveSettings");
    const user = userEvent.setup();
    render(
      <MemorySettingsForm
        settings={settings}
        ready
        onSaved={vi.fn()}
        onCredentialSaved={vi.fn()}
      />
    );
    await user.click(screen.getByText("高级设置"));
    await user.click(screen.getByLabelText("自动同步对话历史"));
    fireEvent.change(screen.getByLabelText("同步间隔（秒）"), {
      target: { value: "30" },
    });
    const form = screen
      .getByRole("button", { name: "保存设置" })
      .closest("form");
    if (!form) throw new Error("找不到设置表单");
    fireEvent.submit(form);
    expect(
      screen.getByText("自动同步间隔应为 60 到 2147483 秒之间的整数。")
    ).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("同步间隔（秒）"), {
      target: { value: "60" },
    });
    fireEvent.change(screen.getByLabelText("每轮请求上限"), {
      target: { value: "1001" },
    });
    fireEvent.submit(form);
    expect(
      screen.getByText("每轮请求上限应为 1 到 1000 之间的整数。")
    ).toBeInTheDocument();
    expect(save).not.toHaveBeenCalled();
  });

  it("候选默认展示完整原文，手填归属人物并核对后才转为正式，成功刷新详情和列表", async () => {
    const active: MemoryRecord = {
      ...memory,
      revision: 4,
      subject: { kind: "related_person", label: "小林" },
      confirmedAt: "2026-11-16T08:00:00Z",
    };
    vi.spyOn(memoryApi, "detail")
      .mockResolvedValueOnce(candidate)
      .mockResolvedValue({
        ...candidate,
        memory: active,
        versions: [candidate.memory, active],
      });
    const send = vi
      .fn()
      .mockResolvedValue(ok({ id: memory.id, revision: 4, status: "active" }));
    vi.stubGlobal("fetch", send);
    const user = userEvent.setup();
    const onChanged = vi.fn();
    render(
      <MemoryDetailSheet
        selection={{ id: memory.id }}
        onClose={vi.fn()}
        onChanged={onChanged}
      />
    );
    expect(
      await screen.findByText("我喜欢喝无糖绿茶。晚上一般不喝。")
    ).toBeVisible();
    expect(screen.getByText("模型提交")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "确认候选记忆" }));
    const person = screen.getByLabelText("归属人物（必填）");
    const submit = screen.getByRole("button", {
      name: "已核对原话，转为正式记忆",
    });
    expect(person).toHaveValue("");
    await user.type(person, "  ");
    expect(submit).toBeDisabled();
    expect(send).not.toHaveBeenCalled();
    await user.type(person, "小林 ");
    await user.click(submit);
    expect(send).toHaveBeenCalledWith(
      `/api/memory/entries/${memory.id}/confirm`,
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ revision: 3, person: "小林" }),
      })
    );
    expect(await screen.findByText("生效中")).toBeVisible();
    expect(screen.getByText("管理员确认时间")).toBeVisible();
    expect(screen.getByText(/相关人物 · 小林/)).toBeVisible();
    expect(screen.getByText("模型提交")).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "确认候选记忆" })
    ).not.toBeInTheDocument();
    expect(onChanged).toHaveBeenCalledOnce();
    await user.click(screen.getByLabelText("查看版本"));
    await user.click(screen.getByRole("option", { name: /版本 3 · 历史版本/ }));
    expect(screen.getByText("候选")).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "确认候选记忆" })
    ).not.toBeInTheDocument();
  });

  it("候选确认冲突保留输入，取消后重新核对时不沿用原人物", async () => {
    vi.spyOn(memoryApi, "detail").mockResolvedValue(candidate);
    const confirm = vi
      .spyOn(memoryApi, "confirm")
      .mockRejectedValue(new Error("候选记忆已改变，请刷新后重试。"));
    const user = userEvent.setup();
    const onChanged = vi.fn();
    render(
      <MemoryDetailSheet
        selection={{ id: memory.id }}
        onClose={vi.fn()}
        onChanged={onChanged}
      />
    );
    const open = await screen.findByRole("button", { name: "确认候选记忆" });
    await user.click(open);
    await user.type(screen.getByLabelText("归属人物（必填）"), "小陈");
    await user.type(screen.getByLabelText("确认理由（选填）"), "  已核实  ");
    await user.click(
      screen.getByRole("button", { name: "已核对原话，转为正式记忆" })
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "候选记忆已改变"
    );
    expect(confirm).toHaveBeenCalledWith(memory.id, 3, "小陈", "已核实");
    expect(screen.getByLabelText("归属人物（必填）")).toHaveValue("小陈");
    expect(onChanged).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "取消" }));
    await user.click(open);
    expect(screen.getByLabelText("归属人物（必填）")).toHaveValue("");
    expect(confirm).toHaveBeenCalledOnce();
  });

  it.each(["原话改版", "原话缺失", "仅有助手", "引文不符"])(
    "候选%s时不能确认，仍可停用和删除",
    async (scenario) => {
      vi.spyOn(memoryApi, "detail").mockResolvedValue({
        ...candidate,
        sources: candidate.sources.map((source) => ({
          ...source,
          currentRevision: scenario === "原话改版" ? 2 : 1,
          message:
            scenario === "原话缺失" || !source.message
              ? null
              : {
                  ...source.message,
                  role: scenario === "仅有助手" ? "assistant" : "user",
                  content:
                    scenario === "引文不符"
                      ? "不相关的内容"
                      : source.message.content,
                },
        })),
      });
      render(
        <MemoryDetailSheet
          selection={{ id: memory.id }}
          onClose={vi.fn()}
          onChanged={vi.fn()}
        />
      );
      expect(await screen.findByText(/暂时无法确认这条候选记忆/)).toBeVisible();
      expect(
        screen.queryByRole("button", { name: "确认候选记忆" })
      ).not.toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: "停用这条记忆" })
      ).toBeEnabled();
      expect(screen.getByRole("button", { name: "删除记忆" })).toBeEnabled();
    }
  );

  it("展示精确原话与来源变更提示，停用必须带理由和当前版本", async () => {
    vi.spyOn(memoryApi, "detail").mockResolvedValue(detail);
    const retire = vi.spyOn(memoryApi, "retire").mockResolvedValue({
      operationId: "operation-retire",
      memory: { ...memory, revision: 4, status: "retracted" },
    });
    const onChanged = vi.fn();
    const user = userEvent.setup();
    render(
      <MemoryDetailSheet
        selection={{ id: memory.id }}
        onClose={vi.fn()}
        onChanged={onChanged}
      />
    );
    expect(await screen.findByText("我喜欢喝无糖绿茶。")).toBeInTheDocument();
    expect(screen.getByText("原文已有新版本 2")).toBeInTheDocument();
    expect(screen.getByText("消息 ID：message-example")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "查看本版完整原文" }));
    expect(
      screen.getByText("我喜欢喝无糖绿茶。晚上一般不喝。")
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "停用这条记忆" }));
    const confirmation = screen.getByRole("alertdialog");
    expect(
      within(confirmation).getByRole("button", { name: "确认停用" })
    ).toBeDisabled();
    await user.type(
      within(confirmation).getByLabelText("停用原因（必填）"),
      "最近已经改变偏好"
    );
    await user.click(
      within(confirmation).getByRole("button", { name: "确认停用" })
    );
    await waitFor(() =>
      expect(retire).toHaveBeenCalledWith(memory.id, 3, "最近已经改变偏好")
    );
    expect(onChanged).toHaveBeenCalledOnce();
  });

  it("当前和历史版本只展示各自引用的原话，不混用历史证据", async () => {
    const historicalSource = {
      messageId: "message-historical",
      revision: 1,
      quote: "以前我喜欢喝加糖咖啡。",
    };
    const historicalMemory = {
      ...memory,
      revision: 1,
      value: "以前喜欢加糖咖啡",
      sources: [historicalSource],
    };
    vi.spyOn(memoryApi, "detail").mockResolvedValue({
      ...detail,
      versions: [historicalMemory, memory],
      sources: [
        ...detail.sources,
        { ...historicalSource, currentRevision: 1, message: null },
      ],
    });
    const user = userEvent.setup();
    render(
      <MemoryDetailSheet
        selection={{ id: memory.id }}
        onClose={vi.fn()}
        onChanged={vi.fn()}
      />
    );
    expect(await screen.findByText("我喜欢喝无糖绿茶。")).toBeInTheDocument();
    expect(screen.queryByText(historicalSource.quote)).not.toBeInTheDocument();
    await user.click(screen.getByLabelText("查看版本"));
    await user.click(screen.getByRole("option", { name: /版本 1 · 历史版本/ }));
    expect(screen.getByText(historicalSource.quote)).toBeInTheDocument();
    expect(screen.queryByText("我喜欢喝无糖绿茶。")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "停用这条记忆" })
    ).not.toBeInTheDocument();
  });

  it("记忆依据详情保留模型提交来源和拟回复标识", async () => {
    vi.spyOn(memoryApi, "detail").mockResolvedValue({
      ...detail,
      sources: detail.sources.map((source) => ({
        ...source,
        message: source.message
          ? {
              ...source.message,
              origin: "model_reported",
              role: "assistant",
              assistantStage: "draft",
            }
          : null,
      })),
    });
    render(
      <MemoryDetailSheet
        selection={{ id: memory.id }}
        onClose={vi.fn()}
        onChanged={vi.fn()}
      />
    );
    expect(await screen.findByText("模型提交 · 拟回复")).toBeInTheDocument();
    expect(screen.getByText("我喜欢喝无糖绿茶。")).toBeInTheDocument();
  });

  it("只为可撤销的操作提供确认入口，并在成功后刷新", async () => {
    const record = {
      id: "operation-allowed",
      kind: "confirm",
      createdAt: "2026-11-13T08:00:00Z",
      canUndo: true,
      memoryIds: [memory.id],
      reason: "偏好改变",
    };
    const operations = vi
      .spyOn(memoryApi, "operations")
      .mockResolvedValue([
        record,
        { ...record, kind: "retire", id: "operation-blocked", canUndo: false },
      ]);
    const undo = vi
      .spyOn(memoryApi, "undo")
      .mockResolvedValue({ operationId: "operation-undo" });
    const onChanged = vi.fn();
    const user = userEvent.setup();
    render(
      <MemoryOperations revision={0} onChanged={onChanged} onSelect={vi.fn()} />
    );
    await screen.findByText("操作 ID：operation-allowed");
    expect(screen.getByText("确认候选记忆")).toBeVisible();
    expect(screen.getByText("停用记忆")).toBeVisible();
    expect(screen.getAllByRole("button", { name: "撤销此操作" })).toHaveLength(
      1
    );
    await user.click(screen.getByRole("button", { name: "撤销此操作" }));
    expect(undo).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "确认撤销" }));
    await waitFor(() => expect(undo).toHaveBeenCalledWith("operation-allowed"));
    expect(onChanged).toHaveBeenCalledOnce();
    await waitFor(() => expect(operations).toHaveBeenCalledTimes(2));
  });
});
