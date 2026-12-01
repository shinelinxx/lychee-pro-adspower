import type { LycheeBlock, LycheeMessage } from "../shared/protocol.ts";
import { type Asset, type MirroredWorkspaceAsset, displayUrl, resolveAsset } from "./assets.ts";

type ObjectRecord = Record<string, unknown>;
type AssetResolver = (url: string) => string | undefined | Promise<string | undefined>;

export interface CleanMessageOptions {
  mirrorImage?: (path: string) => MirroredWorkspaceAsset | undefined | Promise<MirroredWorkspaceAsset | undefined>;
}

function record(value: unknown): ObjectRecord | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as ObjectRecord;
}

function firstText(...values: unknown[]) {
  return values.find((value): value is string => typeof value === "string" && value.trim().length > 0);
}

const bodyText = (value: ObjectRecord) => firstText(value.markdown, value.text, value.content);
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const label = (value: string) => value.replace(/[\\[\]\r\n]/g, " ");
const link = (title: string, url: string) => `[${label(title)}](<${url}>)`;

function citationText(source: unknown) {
  const entry = record(source);
  const url = displayUrl(entry?.url ?? entry?.link ?? source);
  const title = firstText(entry?.title, entry?.label, entry?.text);
  const description = firstText(entry?.snippet, entry?.description);
  const summary = url ? link(title ?? url, url) : title;
  return [summary, description].filter(Boolean).join(" · ");
}

function noticeText(notice: LycheeMessage["notice"]) {
  return typeof notice === "string" ? notice : firstText(notice?.message, notice?.text, notice?.code, notice?.type);
}

function isQuota(...values: unknown[]) {
  return values.some((value) => typeof value === "string"
    && /quota|rate.limit|too many requests|限额|配额|额度|限流/i.test(value));
}

export async function cleanMessage(
  message: LycheeMessage,
  includeThinking: boolean,
  resolve: AssetResolver = resolveAsset,
  options?: CleanMessageOptions,
) {
  const sections: string[] = [];
  const assets = new Map<string, Asset>();
  let quota = false;
  let failed = /^(?:error|failed|failure)$/i.test(message.status ?? "");
  const notice = noticeText(message.notice);
  const error = noticeText(message.error);
  if (notice) {
    const details = record(message.notice);
    quota = isQuota(notice, details?.type, details?.code);
    sections.push(`${quota ? "Quota notice" : "Notice"}: ${notice}`);
  }
  if (error) {
    const details = record(message.error);
    const limited = isQuota(error, details?.type, details?.code);
    failed = true;
    quota ||= limited;
    sections.push(`${limited ? "Quota error" : "Message error"}: ${error}`);
  }

  for (const block of message.blocks) {
    const text = await renderBlock(block);
    if (text) sections.push(text);
  }

  for (const attachment of message.attachments ?? []) {
    const rendered = await renderAsset(attachment, "file");
    if (rendered.text) sections.push(rendered.text);
  }

  async function renderAsset(source: unknown, kind: Asset["kind"], hint?: string): Promise<{ text: string; omitted?: boolean }> {
    const entry = record(source);
    const url = displayUrl(entry?.url ?? entry?.src ?? entry?.assetUrl ?? source);
    if (!url) return { text: "" };
    const title = firstText(entry?.label, entry?.title, entry?.name, entry?.alt, hint);
    if (!assets.has(url)) {
      const path = url.startsWith("lizhi-asset://") ? await resolve(url) : undefined;
      if (!assets.has(url)) {
        assets.set(url, { kind, url, ...(title && { label: title }), ...(path && { path }) });
      }
    }
    const asset = assets.get(url);
    if (kind === "image" && asset?.path && !asset.workspacePath && options?.mirrorImage) {
      const mirrored = await options.mirrorImage(asset.path);
      if (mirrored) asset.workspacePath = mirrored.relativePath;
    }
    if (kind === "image" && asset?.workspacePath) {
      return { text: "", omitted: true };
    }
    const rendered = link(title ?? (kind === "image" ? "Image" : "File"), url);
    return { text: asset?.path ? `${rendered} (${asset.path})` : rendered };
  }

  async function renderBlock(block: LycheeBlock) {
    const data = block;
    const text = bodyText(data);
    function fencedCode(code: string, language: string) {
      const longestRun = (code.match(/`+/g) ?? []).reduce((max, run) => Math.max(max, run.length), 2);
      const fence = "`".repeat(longestRun + 1);
      return `${fence}${language.replace(/[^a-z0-9_+-]/gi, "")}\n${code}\n${fence}`;
    }

    switch (block.kind) {
      case "thinking":
        return includeThinking ? firstText(data.summary, text) : undefined;
      case "markdown":
      case "text":
        return text;
      case "code": {
        const code = firstText(data.code, text);
        if (!code) return;
        return fencedCode(code, firstText(data.lang, data.language) ?? "");
      }
      case "search":
      case "citations":
      case "citation": {
        const sources = [
          ...list(data.citations), ...list(data.sources), ...list(data.results), ...list(data.items),
        ].map(citationText).filter(Boolean);
        return [text, ...new Set(sources.length ? sources : [citationText(data)].filter(Boolean))].filter(Boolean).join("\n");
      }
      case "artifact":
      case "chart":
      case "diagram": {
        const title = firstText(data.title, data.name) ?? `[${block.kind}]`;
        const language = firstText(data.lang, data.engine, data.type) ?? "";
        const source = firstText(data.source, data.code);
        const description = firstText(data.description, data.summary, text);
        const content = source
          ? fencedCode(source, language)
          : data.spec !== undefined ? fencedCode(JSON.stringify(data.spec, null, 2), "json") : undefined;
        return [title, description, content].filter(Boolean).join("\n");
      }
      case "image":
      case "file": {
        const rendered = await renderAsset(data.asset ?? data, block.kind, firstText(data.title, data.alt, data.name));
        if (rendered.omitted) return text || undefined;
        return rendered.text || text || `[${block.kind} reference unavailable]`;
      }
      case "gallery": {
        const images = [...list(data.images), ...list(data.items), ...list(data.assets)];
        const results = await Promise.all(images.map((image) => renderAsset(image, "image")));
        const links = results.map((entry) => entry.text).filter(Boolean);
        const anyOmitted = results.some((entry) => entry.omitted);
        const joined = [text, ...links].filter(Boolean).join("\n");
        return joined || (anyOmitted ? undefined : "[Gallery references unavailable]");
      }
      case "error":
      case "notice": {
        const detail = firstText(data.detail, data.message, text, data.code);
        const limited = data.notice === "quota" || isQuota(data.code, detail);
        const fatal = block.kind === "error" && data.info !== true && data.dispatch !== true && !limited;
        quota ||= limited;
        failed ||= fatal;
        const title = limited ? "Quota notice" : fatal ? "Message error" : "Notice";
        const action = citationText(data.link);
        const until = typeof data.until === "number" ? new Date(data.until) : undefined;
        const recovery = until && Number.isFinite(until.getTime()) ? `Try again after ${until.toISOString()}.` : undefined;
        return [detail ? `${title}: ${detail}` : title, recovery, action].filter(Boolean).join("\n");
      }
      default:
        return text || "[Unrecognized LycheePro response block]";
    }
  }

  const status = quota ? "quota" : failed ? "error" : message.status ?? "ok";
  const hasMirroredImage = [...assets.values()].some((asset) => asset.kind === "image" && Boolean(asset.workspacePath));
  return {
    text: sections.join("\n\n") || (failed ? "LycheePro reported a message failure." : hasMirroredImage ? "" : "LycheePro returned no displayable content."),
    structuredContent: {
      conversationId: message.conversationId ?? null,
      platform: message.platform ?? null,
      accountId: message.accountId ?? null,
      model: message.model ?? null,
      nativeUrl: displayUrl(message.nativeUrl) ?? null,
      assets: [...assets.values()],
      status,
    },
    isError: failed,
  };
}
