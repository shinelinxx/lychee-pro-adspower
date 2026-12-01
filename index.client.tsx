import type { PluginClientContext } from "@getpaseo/plugin/client";
import { createLycheeComposerMenu } from "./client/composer.tsx";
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

  const removeSlash = client.addSlashCommand({
    name: "gemini",
    description: "显式调用 LycheePro（AdsPower版）Gemini 问答、搜索、生图、二审或账号池",
    argumentHint: "[search|image|review|accounts|settings] <问题>",
    context: "agent",
    async onSubmit({ agent, args, paseo, openSettings, composers }) {
      const intent = parseGeminiSlashArgs(args);

      if (intent.kind === "settings") {
        openSettings("connection");
        return;
      }

      if (intent.kind === "accounts") {
        await paseo.agents.ref(agent.id).send(buildExplicitPrompt("accounts"));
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

  const removeComposer = client.addComposerItem({
    id: "lychee-menu",
    Component: createLycheeComposerMenu(client),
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

  const cleanups = [removeSettings, removeSlash, removeComposer, removePills, removeCommand];
  return () => {
    for (let i = cleanups.length - 1; i >= 0; i -= 1) {
      cleanups[i]();
    }
  };
}
