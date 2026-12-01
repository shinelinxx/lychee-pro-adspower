import { type PluginClientContext, useComposer } from "@getpaseo/plugin/client";
import { Select, useToast } from "@getpaseo/plugin/client/ui";
import {
  applyComposerDirective,
  formatStatusToast,
  type ComposerMenuAction,
} from "../shared/commands.ts";
import { poolStatusRpc } from "../shared/status.ts";

const MENU_OPTIONS: readonly {
  value: ComposerMenuAction;
  label: string;
  description: string;
}[] = [
  { value: "menu", label: "快捷操作…", description: "选择要执行的 Gemini 操作" },
  { value: "ask", label: "用 Gemini 问答", description: "写入 lychee_ask 显式调用前缀" },
  { value: "search", label: "Gemini 联网搜索", description: "写入 search: true 显式调用前缀" },
  { value: "image", label: "Gemini 生图", description: "写入 image: true 显式调用前缀" },
  { value: "review", label: "请 Gemini 二审", description: "写入二审显式调用前缀" },
  { value: "accounts", label: "查看账号池状态", description: "实时查询连接与可用账号摘要" },
  { value: "settings", label: "打开 LycheePro 设置", description: "前往插件设置与白名单管理" },
];

export function createLycheeComposerMenu(client: PluginClientContext) {
  return function LycheeComposerMenu() {
    const composer = useComposer();
    const toast = useToast();

    async function handleSelect({ value }: { value: ComposerMenuAction }) {
      if (value === "menu") return;

      if (value === "settings") {
        client.openSettings("connection");
        return;
      }

      if (value === "accounts") {
        try {
          const status = await client.rpc(poolStatusRpc, {});
          const summary = formatStatusToast(status);
          toast.show(summary.message, { variant: summary.variant });
        } catch {
          toast.error("无法向 Paseo daemon 查询账号池状态。");
        }
        return;
      }

      const nextPrompt = applyComposerDirective(composer.prompt, value);
      composer.setPrompt(nextPrompt);
      await composer
        .focus({ selection: { start: nextPrompt.length, end: nextPrompt.length } })
        .catch(() => undefined);
    }

    return (
      <Select<ComposerMenuAction>
        title="Gemini"
        icon="Sparkles"
        value="menu"
        options={MENU_OPTIONS}
        onValueChange={handleSelect}
      />
    );
  };
}
