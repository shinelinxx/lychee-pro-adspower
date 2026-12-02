import type { PluginClientContext } from "@getpaseo/plugin/client";
import {
  createLycheeAccountsScreen,
  LYCHEE_ACCOUNTS_SCREEN_ID,
  LYCHEE_ACCOUNTS_SCREEN_TITLE,
} from "./client/accounts.tsx";
import { registerLycheeComposerPills } from "./client/pills.ts";
import { LycheeSettingsScreen } from "./client/settings.tsx";
import {
  applyComposerDirective,
  buildExplicitPrompt,
  parseGeminiSlashArgs,
} from "./shared/commands.ts";

export default function contribute(client: PluginClientContext) {
  const removeSettings = client.addSettingsScreen({
    id: "connection",
    title: "LycheePro（AdsPower版）",
    icon: "Settings",
    Component: LycheeSettingsScreen,
  });

  const removeAccountsScreen = client.addScreen({
    id: LYCHEE_ACCOUNTS_SCREEN_ID,
    title: LYCHEE_ACCOUNTS_SCREEN_TITLE,
    Component: createLycheeAccountsScreen(client),
  });

  const removeSlash = client.addSlashCommand({
    name: "gemini",
    description: "显式调用 LycheePro（AdsPower版）Gemini 问答、搜索、生图、二审或 0-Token 查看账号池",
    argumentHint: "[search|image|review|accounts|settings] <问题>",
    context: "agent",
    async onSubmit({ agent, args, paseo, openSettings, openScreen, composers }) {
      const intent = parseGeminiSlashArgs(args);

      if (intent.kind === "settings") {
        openSettings("connection");
        return;
      }

      if (intent.kind === "accounts") {
        openScreen({ screenId: LYCHEE_ACCOUNTS_SCREEN_ID });
        return;
      }

      if (intent.kind === "send") {
        await paseo.agents.ref(agent.id).send(buildExplicitPrompt(intent.mode, intent.body));
        return;
      }

      const composer = composers({ agentId: agent.id })[0];
      if (!composer) return;
      const nextPrompt = applyComposerDirective(composer.prompt, intent.mode);
      composer.setPrompt(nextPrompt);
      await composer
        .focus({ selection: { start: nextPrompt.length, end: nextPrompt.length } })
        .catch(() => undefined);
    },
  });

  const removePills = registerLycheeComposerPills(client);

  const removeCommand = client.addCommandCenterItem({
    id: "open-settings",
    title: "LycheePro（AdsPower版）：设置与账号池",
    icon: "Sparkles",
    context: "global",
    keywords: ["lychee", "gemini", "adspower", "settings", "accounts"],
    onSelect({ openSettings }) {
      openSettings("connection");
    },
  });

  const removeAccountsCommand = client.addCommandCenterItem({
    id: "open-accounts",
    title: "LycheePro（AdsPower版）：查看账号池状态（0 Token）",
    icon: "Sparkles",
    context: "global",
    keywords: ["lychee", "gemini", "adspower", "accounts", "pool", "status"],
    onSelect({ openScreen }) {
      openScreen({ screenId: LYCHEE_ACCOUNTS_SCREEN_ID });
    },
  });

  const cleanups = [
    removeSettings,
    removeAccountsScreen,
    removeSlash,
    removePills,
    removeCommand,
    removeAccountsCommand,
  ];
  return () => {
    for (let i = cleanups.length - 1; i >= 0; i -= 1) {
      cleanups[i]();
    }
  };
}
