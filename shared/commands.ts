import type { PoolStatus } from "./status.ts";

export type GeminiPromptMode = "ask" | "search" | "image" | "review";

export type ComposerMenuAction = "menu" | GeminiPromptMode | "accounts" | "settings";

export type GeminiSlashIntent =
  | { kind: "settings" }
  | { kind: "accounts" }
  | { kind: "send"; mode: GeminiPromptMode; body: string }
  | { kind: "prefill"; mode: "ask" | "search" | "image" };

export interface StatusToastSummary {
  message: string;
  variant: "info" | "success" | "warning" | "error";
}

const DIRECTIVE_PREFIXES: Record<GeminiPromptMode, string> = {
  ask: "请调用 lychee_ask（Gemini）回答：",
  search: "请调用 lychee_ask（search: true）联网搜索：",
  image: "请调用 lychee_ask（image: true）生成图片：",
  review: "请调用 lychee_ask（Gemini）对当前内容/方案进行二审：",
};

const REVIEW_DEFAULT_PROMPT =
  "请调用 lychee_ask（Gemini）对当前上下文的内容或方案进行二审，指出潜在问题与改进建议。";

const ACCOUNTS_PROMPT =
  "请调用 lychee_accounts 查看当前 LycheePro（AdsPower版）账号池连接与可用状态。";

const KNOWN_PREFIXES: readonly string[] = [
  REVIEW_DEFAULT_PROMPT,
  DIRECTIVE_PREFIXES.review,
  DIRECTIVE_PREFIXES.search,
  DIRECTIVE_PREFIXES.image,
  DIRECTIVE_PREFIXES.ask,
];

export function parseGeminiSlashArgs(rawArgs: string): GeminiSlashIntent {
  const trimmed = rawArgs.trim();
  if (!trimmed) {
    return { kind: "prefill", mode: "ask" };
  }

  const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!match) {
    return { kind: "send", mode: "ask", body: trimmed };
  }

  const head = match[1].toLowerCase();
  const rest = (match[2] ?? "").trim();

  if (head === "settings" && !rest) {
    return { kind: "settings" };
  }
  if (head === "accounts" && !rest) {
    return { kind: "accounts" };
  }
  if (head === "search") {
    return rest ? { kind: "send", mode: "search", body: rest } : { kind: "prefill", mode: "search" };
  }
  if (head === "image") {
    return rest ? { kind: "send", mode: "image", body: rest } : { kind: "prefill", mode: "image" };
  }
  if (head === "review") {
    return { kind: "send", mode: "review", body: rest };
  }

  return { kind: "send", mode: "ask", body: trimmed };
}

export function buildExplicitPrompt(mode: GeminiPromptMode | "accounts", body = ""): string {
  if (mode === "accounts") {
    return ACCOUNTS_PROMPT;
  }
  const cleanBody = body.trim();
  if (mode === "review" && !cleanBody) {
    return REVIEW_DEFAULT_PROMPT;
  }
  const prefix = DIRECTIVE_PREFIXES[mode];
  return cleanBody ? `${prefix}${cleanBody}` : prefix;
}

function stripExistingDirective(prompt: string): string {
  let current = prompt.trimStart();
  let changed = true;
  while (changed) {
    changed = false;
    for (const prefix of KNOWN_PREFIXES) {
      if (current.startsWith(prefix)) {
        current = current.slice(prefix.length).trimStart();
        changed = true;
        break;
      }
    }
  }
  return current;
}

export function applyComposerDirective(currentPrompt: string, mode: GeminiPromptMode): string {
  const remainder = stripExistingDirective(currentPrompt);
  const prefix = DIRECTIVE_PREFIXES[mode];
  return remainder ? `${prefix}${remainder}` : prefix;
}

export function formatStatusToast(status: PoolStatus): StatusToastSummary {
  const backendLabel = status.mode === "lychee-http" ? "外部 LycheePro" : "AdsPower";

  if (status.state === "offline") {
    return {
      variant: "warning",
      message: `${backendLabel} 离线：${status.error.message}`,
    };
  }

  if (status.state === "error") {
    return {
      variant: "error",
      message: `账号池查询失败：${status.error.message}`,
    };
  }

  const total = status.accounts.length;
  if (total === 0) {
    const emptyMessage =
      status.mode === "lychee-http"
        ? "外部 LycheePro 在线，当前账号池为空。"
        : "AdsPower 在线，白名单为空或暂无账号（请前往设置页配置）。";
    return { variant: "info", message: emptyMessage };
  }

  let ready = 0;
  let sleeping = 0;
  let cooldown = 0;
  let needsLogin = 0;
  for (const account of status.accounts) {
    if (!account.enabled) continue;
    if (account.status === "ready") ready += 1;
    else if (account.status === "sleeping") sleeping += 1;
    else if (account.status === "cooldown") cooldown += 1;
    else if (account.status === "needs_login") needsLogin += 1;
  }

  const extras: string[] = [];
  if (sleeping > 0) extras.push(`休眠 ${sleeping}`);
  if (cooldown > 0) extras.push(`冷却 ${cooldown}`);
  if (needsLogin > 0) extras.push(`需登录 ${needsLogin}`);
  const suffix = extras.length ? `（${extras.join("、")}）` : "";

  return {
    variant: ready > 0 || sleeping > 0 ? "success" : "warning",
    message: `${backendLabel} 在线：${ready} 就绪 / 共 ${total} 个账号${suffix}`,
  };
}
