import { stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { defineAgentTool, type AgentToolResult } from "@getpaseo/plugin/server";
import { z } from "zod";
import { groupSchema, parseAllowlistIds, platformSchema, timeoutSecSchema } from "../shared/endpoint.ts";
import type { LycheeSettings } from "../shared/settings.ts";
import { displayUrl, mirrorImageToWorkspace, resolveAsset } from "./assets.ts";
import type { LycheeBackend } from "./backend.ts";
import { LycheeError } from "./errors.ts";
import { cleanMessage } from "./format.ts";
import { LycheeClient } from "./lychee.ts";
import { checkPool, cooldownTime, failureDetails } from "./status.ts";

const conversationIdSchema = z.string().trim().min(1);
const historyLimit = 20;

const askSchema = z.object({
  prompt: z.string().min(1).refine((prompt) => Boolean(prompt.trim()), "Enter a prompt."),
  conversationId: conversationIdSchema.optional().describe("Continue this conversation"),
  groupId: groupSchema.optional(),
  accountId: z.string().trim().min(1).optional().describe("Overrides groupId"),
  strict: z.boolean().optional().describe("Do not switch accounts"),
  deepThink: z.boolean().optional(),
  search: z.boolean().optional().describe("Web search or Gemini Deep Research"),
  image: z.boolean().optional(),
  attachments: z.array(z.string().min(1)).optional().describe("Absolute daemon file paths"),
  includeThinking: z.boolean().optional(),
  timeoutSec: timeoutSecSchema.optional(),
});

function toolFailure(error: unknown): AgentToolResult {
  const details = failureDetails(error);
  const conversationId = error instanceof LycheeError ? error.conversationId : undefined;
  return {
    text: conversationId ? `${details.message}\nConversation ID: ${conversationId}` : details.message,
    structuredContent: { error: details, ...(conversationId && { conversationId }) },
    isError: true,
  };
}

async function verifyAttachments(paths: readonly string[], signal: AbortSignal) {
  for (const path of paths) {
    if (signal.aborted) throw new LycheeError("cancelled", "The LycheePro request was cancelled.");
    if (!isAbsolute(path)) {
      throw new LycheeError("attachment", "Attachments must use absolute paths on the Paseo daemon host.");
    }
    const file = await stat(path).catch(() => undefined);
    if (!file?.isFile()) {
      throw new LycheeError("attachment", "An attachment is missing or is not a regular file on the Paseo daemon host.");
    }
  }
}

function sortTime(value: number | string) {
  return typeof value === "number" ? value : Date.parse(value) || 0;
}

type ReadSettings = { status: "ready"; values: LycheeSettings } | { status: "invalid" };

export function createTools(
  read: () => Promise<ReadSettings>,
  getBackend: (values: LycheeSettings) => LycheeBackend = (values) => new LycheeClient(values.baseUrl),
  resolve: (url: string) => string | undefined | Promise<string | undefined> = resolveAsset,
) {
  async function settings() {
    const state = await read();
    if (state.status !== "ready") {
      throw new LycheeError("configuration", "Open the LycheePro plugin settings and correct or reset the host configuration.");
    }
    return state.values;
  }

  const ask = defineAgentTool({
    name: "lychee_ask",
    title: "Ask LycheePro",
    description: "Ask LycheePro. Returns a conversation ID for follow-ups.",
    input: askSchema,
    async execute(input, { signal, agent }) {
      try {
        const values = await settings();
        const { prompt, accountId, conversationId, strict, deepThink, search, image } = input;
        const attachments = input.attachments ?? [];
        await verifyAttachments(attachments, signal);
        const groupId = input.groupId ?? values.defaultGroupId;
        const options = { deepThink, search, image };
        const timeoutMs = (input.timeoutSec ?? values.defaultTimeoutSec) * 1_000;

        // The upstream group field wins over accountId. Paseo agent IDs do not identify LycheePro dispatch agents.
        const message = await getBackend(values).send({
          text: prompt,
          conversationId,
          accountId,
          ...(accountId || groupId === "auto" ? {} : { groupId }),
          strict,
          ...(Object.values(options).some((value) => value !== undefined) && { options }),
          ...(attachments.length > 0 && { attachments }),
          timeoutMs,
        }, signal);
        const workspaceCwd = agent?.cwd;
        const result = await cleanMessage(
          message,
          input.includeThinking ?? values.includeThinking,
          resolve,
          workspaceCwd ? { mirrorImage: (path) => mirrorImageToWorkspace(path, workspaceCwd) } : undefined,
        );
        const markdownImages: string[] = [];
        for (const asset of result.structuredContent.assets) {
          if (asset.kind !== "image" || !asset.workspacePath) continue;
          const alt = (asset.label || "Generated image").replace(/[\\[\]\r\n]/g, " ").trim() || "Generated image";
          markdownImages.push(`![${alt}](${asset.workspacePath})`);
        }
        const renderNote = markdownImages.length > 0
          ? `${markdownImages.join("\n\n")}\n\nKeep the standalone Markdown image line(s) above verbatim in your final response so Paseo renders the image directly.`
          : undefined;
        const parts = [result.text, renderNote, `Conversation ID: ${message.conversationId}`].filter(Boolean);
        return { ...result, text: parts.join("\n\n") };
      } catch (error) {
        return toolFailure(error);
      }
    },
  });

  const accounts = defineAgentTool({
    name: "lychee_accounts",
    title: "LycheePro account pool",
    description: "Check the LycheePro connection and list account IDs and availability, optionally filtered by platform.",
    input: z.object({ platform: platformSchema.optional() }),
    async execute({ platform }, { signal }) {
      try {
        const values = await settings();
        const status = await checkPool(getBackend(values), signal, platform, values.backendMode);
        if (status.state !== "online") {
          return { text: status.error.message, structuredContent: status, isError: true };
        }
        const lines = status.accounts.map((account) => {
          const status = account.enabled ? account.status : "disabled";
          const coolingUntil = status === "cooldown" ? cooldownTime(account.cooldownUntil) : undefined;
          return `- ${account.platform} · ${account.label} · ${account.id} · ${status}${coolingUntil ? ` until ${coolingUntil}` : ""}`;
        });
        const emptyAllowlist = status.mode === "adspower-cdp"
          && parseAllowlistIds(values.adspowerProfileIds).length === 0;
        return {
          text: lines.length ? ["LycheePro is online.", ...lines].join("\n")
            : emptyAllowlist ? "AdsPower 在线，但尚未配置白名单 Profile。请在插件设置中配置白名单 Profile ID。"
              : platform ? `LycheePro is online. No ${platform} accounts matched.`
                : "LycheePro is online. The account pool is empty.",
          structuredContent: status,
        };
      } catch (error) {
        return toolFailure(error);
      }
    },
  });

  const history = defineAgentTool({
    name: "lychee_history",
    title: "LycheePro history",
    description: "List the 20 most recent LycheePro conversations or read the messages in one conversation.",
    input: z.object({ conversationId: conversationIdSchema.optional() }),
    async execute({ conversationId }, { signal }) {
      try {
        const values = await settings();
        const client = getBackend(values);
        if (!conversationId) {
          const conversations = (await client.conversations(signal))
            .sort((a, b) => sortTime(b.updatedAt) - sortTime(a.updatedAt))
            .slice(0, historyLimit)
            .map((conversation) => ({
              ...conversation,
              nativeThreads: Object.fromEntries(Object.entries(conversation.nativeThreads).flatMap(([id, url]) => {
                const safeUrl = displayUrl(url);
                return safeUrl ? [[id, safeUrl]] : [];
              })),
            }));
          return {
            text: conversations.length
              ? conversations.map(({ title, id }) => `- ${title || "Untitled"} · ${id}`).join("\n")
              : "LycheePro has no conversations.",
            structuredContent: { conversations },
          };
        }

        const upstream = await client.messages(conversationId, signal);
        if (upstream.some((message) => message.conversationId !== conversationId)) {
          throw new LycheeError("protocol", "LycheePro returned messages for a different conversation.");
        }
        const messages = await Promise.all(upstream.map(async (message) => {
          const result = await cleanMessage(message, values.includeThinking);
          return { ...result.structuredContent, id: message.id, role: message.role, createdAt: message.createdAt, text: result.text };
        }));
        return {
          text: messages.length
            ? messages.map(({ role, text }) => `**${role}**\n${text}`).join("\n\n")
            : "This LycheePro conversation has no messages.",
          structuredContent: { conversationId, messages },
        };
      } catch (error) {
        return toolFailure(error);
      }
    },
  });

  return [ask, accounts, history];
}
