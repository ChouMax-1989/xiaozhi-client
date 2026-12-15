import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { memoryError } from "@/hooks/useMemoryResource";
import { memoryApi } from "@/services/memoryApi";
import { useState } from "react";
import { toast } from "sonner";
import type { MemoryRecord } from "../../../types/memory-admin";

export function MemoryConfirm({
  memory,
  onConfirmed,
}: { memory: MemoryRecord; onConfirmed: () => void }) {
  const [open, setOpen] = useState(false);
  const [person, setPerson] = useState("");
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function confirm() {
    if (saving || !person.trim()) return;
    setSaving(true);
    setError(null);
    try {
      await memoryApi.confirm(
        memory.id,
        memory.revision,
        person.trim(),
        reason.trim() || undefined
      );
      setOpen(false);
      toast.success("已转为正式记忆，可在操作记录中查看或撤销。");
      onConfirmed();
    } catch (failure) {
      setError(memoryError(failure));
    } finally {
      setSaving(false);
    }
  }

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (saving) return;
        setOpen(next);
        setPerson("");
        setReason("");
        setError(null);
      }}
    >
      <AlertDialogTrigger asChild>
        <Button className="self-start">确认候选记忆</Button>
      </AlertDialogTrigger>
      <AlertDialogContent className="max-h-[90dvh] overflow-y-auto">
        <AlertDialogHeader>
          <AlertDialogTitle>将候选转为正式记忆？</AlertDialogTitle>
          <AlertDialogDescription>
            请先核对版本 {memory.revision}{" "}
            的用户原话。确认后，这条记忆会参与正式检索，原文来源保持不变。
          </AlertDialogDescription>
        </AlertDialogHeader>
        <p className="max-h-32 overflow-y-auto whitespace-pre-wrap break-words rounded-md bg-muted px-3 py-2 text-sm">
          <strong>{memory.facet}：</strong>
          {memory.value}
          {memory.conditions ? `\n适用条件：${memory.conditions}` : null}
        </p>
        <div className="flex flex-col gap-2">
          <Label htmlFor="memory-confirm-person">归属人物（必填）</Label>
          <Input
            id="memory-confirm-person"
            aria-describedby="memory-person-hint"
            value={person}
            onChange={(event) => setPerson(event.target.value)}
            maxLength={100}
            autoComplete="off"
            disabled={saving}
          />
          <p id="memory-person-hint" className="text-sm text-muted-foreground">
            填写这条记忆描述的人。发言人可能在谈论别人，无法确定归属时请取消。
          </p>
        </div>
        <div className="flex flex-col gap-2">
          <Label htmlFor="memory-confirm-reason">确认理由（选填）</Label>
          <Textarea
            id="memory-confirm-reason"
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            maxLength={1000}
            disabled={saving}
          />
        </div>
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={saving}>取消</AlertDialogCancel>
          <AlertDialogAction
            disabled={saving || !person.trim()}
            onClick={(event) => {
              event.preventDefault();
              void confirm();
            }}
          >
            {saving ? "正在确认…" : "已核对原话，转为正式记忆"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
