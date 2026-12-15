import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { type EndpointStatusResponse, apiClient } from "@/services/api";
import { useConfig, useConfigActions, useMcpEndpoint } from "@/stores/config";
import {
  BadgeInfoIcon,
  CopyIcon,
  Loader2Icon,
  PlusIcon,
  SettingsIcon,
  TrashIcon,
  WifiIcon,
  WifiOffIcon,
} from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";

const STATUS_REFRESH_MS = 5_000;

type EndpointOperation = {
  pending: boolean;
  disconnect: boolean;
};

function endpointLabel(endpoint: string, index: number) {
  const label = `接入点 ${index + 1}`;
  try {
    const url = new URL(endpoint);
    if (url.protocol === "ws:" || url.protocol === "wss:") {
      return `${label} · ${url.protocol}//${url.host}`;
    }
  } catch {
    // 旧配置中的无效地址仍可由用户移除。
  }
  return label;
}

function connectionLabel(status: EndpointStatusResponse) {
  if (status.connected === true) {
    if (status.initialized === true) return "已连接";
    return status.initialized === false ? "等待初始化" : "状态未知";
  }
  if (status.connected !== false) return "状态未知";
  return status.isReconnecting ? "正在重连" : "未连接";
}

function EndpointRow({
  endpoint,
  label,
  operation,
  onToggle,
  onCopy,
  onDelete,
}: {
  endpoint: string;
  label: string;
  operation?: EndpointOperation;
  onToggle: (endpoint: string, disconnect: boolean) => void;
  onCopy: (endpoint: string) => void;
  onDelete: (endpoint: string) => void;
}) {
  const [status, setStatus] =
    useState<ReturnType<typeof connectionLabel>>("状态未知");
  const isOperating = operation?.pending === true;

  useEffect(() => {
    setStatus("状态未知");
    if (operation?.pending) return;

    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      try {
        const next = await apiClient.getEndpointStatus(
          endpoint,
          controller.signal
        );
        if (!controller.signal.aborted) setStatus(connectionLabel(next));
      } catch {
        if (!controller.signal.aborted) setStatus("状态未知");
      }
      if (!controller.signal.aborted)
        timer = setTimeout(refresh, STATUS_REFRESH_MS);
    };

    void refresh();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [endpoint, operation]);

  const ready = status === "已连接";
  const disconnect = isOperating
    ? operation.disconnect
    : ready || status === "等待初始化" || status === "正在重连";
  return (
    <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between p-4 bg-muted/50 rounded-md font-mono gap-3 transition-colors hover:bg-muted">
      <div className="flex flex-col sm:flex-row items-start sm:items-center gap-2 sm:gap-3 flex-1 min-w-0 w-full">
        <span className="min-w-0 max-w-full flex-1 text-ellipsis overflow-hidden whitespace-nowrap text-sm sm:text-base">
          {label}
        </span>
        {/* 连接状态显示 */}
        <Badge
          className={`flex items-center gap-1 transition-all duration-200 text-xs sm:text-sm ${
            ready
              ? "bg-green-100 text-green-800 border-green-200 hover:text-green-800 hover:border-green-200 hover:bg-green-100"
              : "bg-gray-100 text-gray-600 border-gray-200 hover:bg-gray-100 hover:text-gray-600 hover:border-gray-200"
          }`}
        >
          {isOperating || status === "等待初始化" || status === "正在重连" ? (
            <Loader2Icon className="size-3 animate-spin" />
          ) : ready ? (
            <WifiIcon className="size-3" />
          ) : (
            <WifiOffIcon className="size-3" />
          )}
          {isOperating ? "操作中" : status}
        </Badge>
      </div>
      <div className="flex items-center gap-1 sm:gap-2 flex-wrap justify-end">
        <Button
          variant="outline"
          size="icon"
          onClick={() => onCopy(endpoint)}
          title="复制完整地址"
          className="transition-all duration-200 hover:scale-105"
        >
          <CopyIcon className="size-4" />
        </Button>
        {/* 连接/断开按钮 */}
        {disconnect ? (
          <Button
            variant="outline"
            size="icon"
            onClick={() => onToggle(endpoint, true)}
            title="断开连接"
            disabled={isOperating || status === "状态未知"}
            className="text-red-600 hover:text-red-700 hover:bg-red-50 transition-all duration-200 hover:scale-105 disabled:scale-100 disabled:opacity-50"
          >
            {isOperating ? (
              <Loader2Icon className="size-4 animate-spin" />
            ) : (
              <WifiOffIcon className="size-4" />
            )}
          </Button>
        ) : (
          <Button
            variant="outline"
            size="icon"
            onClick={() => onToggle(endpoint, false)}
            title="连接"
            disabled={isOperating || status === "状态未知"}
            className="text-green-600 hover:text-green-700 hover:bg-green-50 transition-all duration-200 hover:scale-105 disabled:scale-100 disabled:opacity-50"
          >
            {isOperating ? (
              <Loader2Icon className="size-4 animate-spin" />
            ) : (
              <WifiIcon className="size-4" />
            )}
          </Button>
        )}
        <Button
          variant="outline"
          size="icon"
          onClick={() => onDelete(endpoint)}
          title="删除此接入点"
          disabled={isOperating}
          className="transition-all duration-200 hover:scale-105 hover:text-red-600"
        >
          <TrashIcon className="size-4 text-red-500" />
        </Button>
      </div>
    </div>
  );
}

// 验证接入点格式
const validateEndpoint = (endpoint: string): string | null => {
  if (!endpoint.trim()) {
    return "请输入接入点地址";
  }

  // 检查是否是有效的 WebSocket URL
  if (!endpoint.startsWith("ws://") && !endpoint.startsWith("wss://")) {
    return "接入点格式无效，请输入正确的WebSocket URL (ws:// 或 wss://)";
  }

  // 检查是否是有效的 URL
  try {
    new URL(endpoint);
  } catch {
    return "接入点格式无效，请输入正确的URL格式";
  }

  return null; // 验证通过
};

export function McpEndpointSettingButton() {
  const [open, setOpen] = useState(false);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [endpointToDelete, setEndpointToDelete] = useState<string>("");
  const [isDeleting, setIsDeleting] = useState(false);
  const [addDialogOpen, setAddDialogOpen] = useState(false);
  const [newEndpoint, setNewEndpoint] = useState("");
  const [isAdding, setIsAdding] = useState(false);
  const [validationError, setValidationError] = useState("");

  const [operations, setOperations] = useState<
    Record<string, EndpointOperation>
  >({});
  const config = useConfig();
  const mcpEndpoint = useMcpEndpoint();
  const { refreshConfig } = useConfigActions();
  const mcpEndpoints = Array.isArray(mcpEndpoint)
    ? mcpEndpoint.filter(Boolean)
    : mcpEndpoint
      ? [mcpEndpoint]
      : [];

  const handleToggle = async (endpoint: string, disconnect: boolean) => {
    const setPending = (pending: boolean) =>
      setOperations((prev) => ({
        ...prev,
        [endpoint]: { pending, disconnect },
      }));
    setPending(true);
    try {
      if (disconnect) {
        await apiClient.disconnectEndpoint(endpoint);
        toast.success("接入点断开成功");
      } else {
        await apiClient.connectEndpoint(endpoint);
        toast.success("已发送连接请求");
      }
    } catch {
      toast.error(disconnect ? "断开失败" : "连接失败");
    } finally {
      setPending(false);
    }
  };

  // 复制接入点地址到剪贴板
  const handleCopy = async (endpoint: string) => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(endpoint);
        toast.success("接入点地址已复制到剪贴板");
      } else {
        // 降级方案：使用传统的复制方法
        const textArea = document.createElement("textarea");
        textArea.value = endpoint;
        textArea.style.position = "fixed";
        textArea.style.opacity = "0";
        document.body.appendChild(textArea);
        textArea.select();
        const successful = document.execCommand("copy");
        document.body.removeChild(textArea);
        if (successful) {
          toast.success("接入点地址已复制到剪贴板");
        } else {
          throw new Error("复制命令执行失败");
        }
      }
    } catch {
      toast.error("复制失败，请手动复制");
    }
  };

  // 删除接入点
  const handleDeleteEndpoint = async () => {
    setIsDeleting(true);
    try {
      // 调用后端 API 删除接入点
      await apiClient.removeEndpoint(endpointToDelete);

      // 刷新配置数据以更新 mcpEndpoints 列表
      await refreshConfig();

      setOperations((prev) => {
        const next = { ...prev };
        delete next[endpointToDelete];
        return next;
      });

      toast.success("接入点已删除");
      setDeleteConfirmOpen(false);
      setEndpointToDelete("");
    } catch {
      toast.error("删除失败");
    } finally {
      setIsDeleting(false);
    }
  };

  // 添加新接入点
  const handleAddEndpoint = async () => {
    const error = validateEndpoint(newEndpoint);
    if (error) {
      setValidationError(error);
      return;
    }

    // 检查是否与现有接入点重复
    const currentEndpoints = Array.isArray(mcpEndpoint)
      ? mcpEndpoint
      : [mcpEndpoint];
    if (currentEndpoints.includes(newEndpoint)) {
      setValidationError("该接入点已存在");
      return;
    }

    if (!config) {
      toast.error("配置数据未加载，请稍后重试");
      return;
    }

    setIsAdding(true);
    try {
      // 调用后端 API 添加接入点
      await apiClient.addEndpoint(newEndpoint);

      // 刷新配置数据以更新 mcpEndpoints 列表
      await refreshConfig();

      toast.success("接入点添加成功");
      setAddDialogOpen(false);
      setNewEndpoint("");
      setValidationError("");
    } catch {
      toast.error("添加失败");
    } finally {
      setIsAdding(false);
    }
  };

  // 打开添加接入点对话框
  const openAddDialog = () => {
    setNewEndpoint("");
    setValidationError("");
    setAddDialogOpen(true);
  };

  // 处理输入变化
  const handleInputChange = (value: string) => {
    setNewEndpoint(value);
    if (validationError) {
      setValidationError("");
    }
  };

  // 打开删除确认对话框
  const openDeleteConfirm = (endpoint: string) => {
    setEndpointToDelete(endpoint);
    setDeleteConfirmOpen(true);
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="outline" size="sm">
          <SettingsIcon className="size-4" />
          接入点设置
        </Button>
      </DialogTrigger>
      <DialogContent className="min-w-0 max-w-[800px] grid-cols-[minmax(0,1fr)] max-h-[80dvh] overflow-y-auto">
        <DialogHeader className="mb-4">
          <DialogTitle>配置小智服务端接入点</DialogTitle>
          <DialogDescription>
            连接并完成 MCP 初始化后，接入点显示为已连接。
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-2">
          {open &&
            mcpEndpoints.map((endpoint, index) => (
              <EndpointRow
                key={endpoint}
                endpoint={endpoint}
                label={endpointLabel(endpoint, index)}
                operation={operations[endpoint]}
                onToggle={handleToggle}
                onCopy={handleCopy}
                onDelete={openDeleteConfirm}
              />
            ))}
          {mcpEndpoints.length === 0 && (
            <div className="flex flex-col items-center flex-1 text-sm text-muted-foreground text-center justify-center gap-2">
              <BadgeInfoIcon />
              <span>暂无接入点，请添加</span>
            </div>
          )}
          <div className="flex flex-col sm:flex-row items-center gap-2 mt-4">
            <Button
              className="flex-1 flex items-center gap-2"
              onClick={openAddDialog}
            >
              <PlusIcon className="size-4" />
              <span className="text-sm sm:text-base">添加小智服务端接入点</span>
            </Button>
            <Button
              variant="outline"
              className="flex-1 flex items-center gap-2"
              onClick={() =>
                window.open("https://xiaozhi.me/console/agents", "_blank")
              }
            >
              <span className="text-sm sm:text-base">打开小智服务端</span>
            </Button>
          </div>
        </div>
      </DialogContent>

      {/* 删除确认对话框 */}
      <AlertDialog open={deleteConfirmOpen} onOpenChange={setDeleteConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>确认删除接入点</AlertDialogTitle>
            <AlertDialogDescription>
              确定要删除接入点 "
              {endpointLabel(
                endpointToDelete,
                mcpEndpoints.indexOf(endpointToDelete)
              )}
              " 吗？此操作无法撤销。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={isDeleting}>取消</AlertDialogCancel>
            <AlertDialogAction
              onClick={handleDeleteEndpoint}
              disabled={isDeleting}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {isDeleting ? "删除中..." : "确定删除"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* 添加接入点对话框 */}
      <Dialog open={addDialogOpen} onOpenChange={setAddDialogOpen}>
        <DialogContent className="sm:max-w-[500px]">
          <DialogHeader>
            <DialogTitle>添加新的接入点</DialogTitle>
            <DialogDescription>请输入小智服务端接入点地址</DialogDescription>
          </DialogHeader>
          <div className="grid gap-4 py-4">
            <div className="space-y-2">
              <Input
                type="password"
                autoComplete="off"
                placeholder="请输入接入点地址，例如：wss://api.xiaozhi.me/mcp/?token=... 或 ws(s)://<hostname>:<port>"
                value={newEndpoint}
                onChange={(e) => handleInputChange(e.target.value)}
                disabled={isAdding}
                className="font-mono text-sm"
              />
              {validationError && (
                <p className="text-sm text-red-500">{validationError}</p>
              )}
            </div>
          </div>
          <DialogFooter>
            <DialogClose asChild>
              <Button variant="outline" disabled={isAdding}>
                取消
              </Button>
            </DialogClose>
            <Button
              onClick={handleAddEndpoint}
              disabled={isAdding || !newEndpoint.trim()}
            >
              {isAdding ? "添加中..." : "确定"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Dialog>
  );
}
