import type {
  PluginButtonMenuEntry,
  PluginButtonRegistration,
  PluginClientContext,
  PluginText,
} from "@getpaseo/plugin/client";
import {
  applyComposerDirective,
  buildExplicitPrompt,
  type GeminiPromptMode,
} from "../shared/commands.ts";

export const LYCHEE_PILL_ID = "lychee-pill";
export const LYCHEE_PILL_TITLE = "LycheePro Gemini";
export const LYCHEE_PILL_LABEL = "Gemini";
export const LYCHEE_PILL_ICON = "Sparkles";

export interface PillAgentLike {
  id: string;
  workspaceId?: string | null;
  background?: boolean | null;
  archivedAt?: string | null;
}

export interface PillClientActions {
  composers: PluginClientContext["composers"];
  openSettings: PluginClientContext["openSettings"];
  paseo: {
    agents: {
      ref: PluginClientContext["paseo"]["agents"]["ref"];
    };
  };
}

export interface PillClientContext extends PillClientActions {
  addComposerPill: PluginClientContext["addComposerPill"];
  paseo: {
    agents: {
      list: PluginClientContext["paseo"]["agents"]["list"];
      ref: PluginClientContext["paseo"]["agents"]["ref"];
    };
  };
}

export function isEligiblePillAgent(
  agent: PillAgentLike | null | undefined,
): agent is PillAgentLike & { workspaceId: string } {
  if (!agent || !agent.id) return false;
  if (agent.background) return false;
  if (agent.archivedAt) return false;
  return typeof agent.workspaceId === "string" && agent.workspaceId.trim().length > 0;
}

type AgentId = string;

async function applyDirectiveToAgentComposer(
  client: PillClientActions,
  agentId: AgentId,
  mode: GeminiPromptMode,
) {
  const composer = client.composers({ agentId })[0];
  if (!composer) return;
  const nextPrompt = applyComposerDirective(composer.prompt, mode);
  composer.setPrompt(nextPrompt);
  await composer
    .focus({ selection: { start: nextPrompt.length, end: nextPrompt.length } })
    .catch(() => undefined);
}

export function buildLycheePillMenuItems(
  client: PillClientActions,
  agentId: string,
): readonly PluginButtonMenuEntry<PluginText>[] {
  return [
    {
      kind: "item",
      id: "ask",
      title: "用 Gemini 问答",
      behavior: {
        kind: "action",
        onPress: () => applyDirectiveToAgentComposer(client, agentId, "ask"),
      },
    },
    {
      kind: "item",
      id: "search",
      title: "Gemini 联网搜索",
      behavior: {
        kind: "action",
        onPress: () => applyDirectiveToAgentComposer(client, agentId, "search"),
      },
    },
    {
      kind: "item",
      id: "image",
      title: "Gemini 生图",
      behavior: {
        kind: "action",
        onPress: () => applyDirectiveToAgentComposer(client, agentId, "image"),
      },
    },
    {
      kind: "item",
      id: "review",
      title: "请 Gemini 二审",
      behavior: {
        kind: "action",
        onPress: () => applyDirectiveToAgentComposer(client, agentId, "review"),
      },
    },
    { kind: "separator", id: "sep-tools" },
    {
      kind: "item",
      id: "accounts",
      title: "查看账号池状态",
      behavior: {
        kind: "action",
        onPress: () => client.paseo.agents.ref(agentId).send(buildExplicitPrompt("accounts")),
      },
    },
    {
      kind: "item",
      id: "settings",
      title: "打开 LycheePro 设置",
      behavior: {
        kind: "action",
        onPress: () => {
          client.openSettings("connection");
        },
      },
    },
  ];
}

export function registerLycheeComposerPills(client: PillClientContext): () => void {
  let disposed = false;
  const controller = new AbortController();
  const registrations = new Map<
    AgentId,
    { workspaceId: string; registration: PluginButtonRegistration<PluginText> }
  >();
  let activeSubscription: { release(): unknown } | null = null;
  let unsubscribeObserver: (() => void) | null = null;

  function removePill(agentId: string): void {
    const existing = registrations.get(agentId);
    if (!existing) return;
    registrations.delete(agentId);
    existing.registration.remove();
  }

  function syncAgent(agent: PillAgentLike): void {
    if (disposed) return;
    if (!isEligiblePillAgent(agent)) {
      removePill(agent.id);
      return;
    }

    const existing = registrations.get(agent.id);
    if (existing) {
      if (existing.workspaceId === agent.workspaceId) {
        return;
      }
      existing.registration.remove();
      registrations.delete(agent.id);
    }

    const registration = client.addComposerPill({
      id: LYCHEE_PILL_ID,
      workspaceId: agent.workspaceId,
      agentId: agent.id,
      button: {
        title: LYCHEE_PILL_TITLE,
        label: LYCHEE_PILL_LABEL,
        icon: LYCHEE_PILL_ICON,
        behavior: {
          kind: "menu",
          items: buildLycheePillMenuItems(client, agent.id),
        },
      },
    });

    registrations.set(agent.id, { workspaceId: agent.workspaceId, registration });
  }

  function reconcileEntries(entries: readonly { agent: PillAgentLike }[]): void {
    if (disposed) return;
    const nextEligibleIds = new Set<AgentId>();
    for (const entry of entries) {
      if (isEligiblePillAgent(entry.agent)) {
        nextEligibleIds.add(entry.agent.id);
        syncAgent(entry.agent);
      }
    }
    for (const agentId of [...registrations.keys()]) {
      if (!nextEligibleIds.has(agentId)) {
        removePill(agentId);
      }
    }
  }

  void client.paseo.agents
    .list({ scope: "active", subscribe: {}, signal: controller.signal })
    .then((result) => {
      if (disposed || controller.signal.aborted) {
        void result.subscription?.release().catch(() => undefined);
        return;
      }

      activeSubscription = result.subscription ?? null;
      reconcileEntries(result.entries);

      if (result.subscription) {
        unsubscribeObserver = result.subscription.subscribe({
          snapshot(nextSnapshot) {
            reconcileEntries(nextSnapshot.entries);
          },
          update(message) {
            if (disposed || message.type !== "agent_update") return;
            if (message.payload.kind === "remove") {
              removePill(message.payload.agentId);
            } else if (message.payload.kind === "upsert") {
              syncAgent(message.payload.agent);
            }
          },
          error() {
            // OwnedSubscription handles host reconnection automatically.
          },
        });
      }
    })
    .catch(() => undefined);

  return () => {
    if (disposed) return;
    disposed = true;
    controller.abort();

    const unsub = unsubscribeObserver;
    unsubscribeObserver = null;
    unsub?.();

    const sub = activeSubscription;
    activeSubscription = null;
    if (sub) {
      void Promise.resolve(sub.release()).catch(() => undefined);
    }

    for (const entry of registrations.values()) {
      entry.registration.remove();
    }
    registrations.clear();
  };
}
