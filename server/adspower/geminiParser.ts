/**
 * Gemini web response stream parser and signal detector.
 *
 * Stream framing, wrb.fr payload extraction, and UI/status signal heuristics are
 * adapted from the MIT-licensed upstream project `wanghuayu666/LycheePro`.
 * Copyright (c) wanghuayu666/LycheePro contributors (MIT License).
 */

export interface GeminiCitation {
  url: string;
  title?: string;
  snippet?: string;
}

export interface GeminiImageRef {
  url: string;
  alt?: string;
}

export interface GeminiParsedTurn {
  text: string;
  thinking?: string;
  citations: GeminiCitation[];
  images: GeminiImageRef[];
  conversationRemoteId?: string;
  responseRemoteId?: string;
  model?: string;
  complete?: boolean;
  errorCode?: number | string;
  errorMessage?: string;
  quotaExceeded: boolean;
}

export interface CaptchaProbeInput {
  url?: string;
  title?: string;
  bodyText?: string;
  html?: string;
}

export interface LoginProbeInput {
  url?: string;
  title?: string;
  bodyText?: string;
  hasSignInLink?: boolean;
  hasComposer?: boolean;
  hasAuthCookie?: boolean;
}

export interface QuotaProbeInput {
  status?: number;
  text?: string;
  errorCode?: number | string;
}

const xssiPrefix = /^\s*\)\]\}'\s*\r?\n?/;
const geminiImageHost = /^https:\/\/(?:lh[0-9]+\.googleusercontent\.com|encrypted-tbn[0-9]*\.gstatic\.com|generativelanguage\.googleapis\.com)\//i;
const quotaCodes = new Set([429, 1037, 1052, 1060, "429", "1037", "1052", "RESOURCE_EXHAUSTED", "RATE_LIMIT"]);

const domToolbarLines = new Set([
  "show thinking",
  "hide thinking",
  "show drafts",
  "hide drafts",
  "copy",
  "edit",
  "regenerate",
  "share & export",
  "share",
  "export",
  "good response",
  "bad response",
  "listen",
  "more",
  "modify response",
  "double-check response",
  "显示思路",
  "隐藏思路",
  "显示草稿",
  "隐藏草稿",
  "复制",
  "编辑",
  "重新生成",
  "分享和导出",
  "赞",
  "踩",
  "朗读",
  "更多",
  "gemini said",
  "gemini 说",
  "gemini 說",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function isHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return (parsed.protocol === "https:" || parsed.protocol === "http:") && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

function dedupeCitations(items: readonly GeminiCitation[]): GeminiCitation[] {
  const seen = new Map<string, GeminiCitation>();
  for (const item of items) {
    if (!isHttpUrl(item.url) || isIgnoredCitationUrl(item.url)) continue;
    const prev = seen.get(item.url);
    if (!prev || (!prev.title && item.title)) {
      seen.set(item.url, item);
    }
  }
  return [...seen.values()];
}

function dedupeImages(items: readonly GeminiImageRef[]): GeminiImageRef[] {
  const seen = new Map<string, GeminiImageRef>();
  for (const item of items) {
    if (!isHttpUrl(item.url) && !item.url.startsWith("data:image/")) continue;
    if (isIgnoredImageUrl(item.url)) continue;
    if (!seen.has(item.url)) seen.set(item.url, item);
  }
  return [...seen.values()];
}

/**
 * Split Gemini `StreamGenerate` batchexecute-style response into JSON chunks.
 * Supports XSSI `)]}'` prefix + alternating length lines + JSON arrays or NDJSON.
 */
function extractJsonEnvelopes(raw: string): unknown[] {
  const stripped = raw.replace(xssiPrefix, "").trim();
  if (!stripped) return [];

  const results: unknown[] = [];
  const lines = stripped.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]?.trim();
    if (!line) continue;
    // Skip pure decimal chunk-length lines from batchexecute framing.
    if (/^\d+$/.test(line)) continue;
    const candidate = line.startsWith("data:") ? line.slice(5).trim() : line;
    if (!candidate || candidate === "[DONE]") continue;
    try {
      results.push(JSON.parse(candidate));
    } catch {
      // Ignore partial or non-JSON framing lines.
    }
  }

  if (results.length === 0) {
    try {
      results.push(JSON.parse(stripped));
    } catch {
      // Nothing parseable as standalone JSON.
    }
  }
  return results;
}

function collectCitationsAndImages(node: unknown, citations: GeminiCitation[], images: GeminiImageRef[], depth = 0) {
  if (depth > 12 || node == null) return;

  if (typeof node === "string") {
    if (geminiImageHost.test(node)) {
      images.push({ url: node });
    }
    return;
  }

  if (Array.isArray(node)) {
    // Common Gemini generated-image tuple: [url, width, height, alt?] or [[url], ...]
    if (typeof node[0] === "string" && geminiImageHost.test(node[0])) {
      const alt = typeof node[1] === "string" ? node[1]
        : typeof node[3] === "string" ? node[3]
          : undefined;
      images.push({ url: node[0], ...(alt && { alt }) });
    }
    // Common Gemini citation tuple: [url, title?, snippet?] or [start, end, [[url, title]]]
    if (
      typeof node[0] === "string"
      && isHttpUrl(node[0])
      && !geminiImageHost.test(node[0])
      && !node[0].includes("gemini.google.com")
    ) {
      const title = typeof node[1] === "string" && !isHttpUrl(node[1]) ? node[1] : undefined;
      const snippet = typeof node[2] === "string" && !isHttpUrl(node[2]) ? node[2] : undefined;
      citations.push({ url: node[0], ...(title && { title }), ...(snippet && { snippet }) });
    }
    for (const item of node) {
      collectCitationsAndImages(item, citations, images, depth + 1);
    }
    return;
  }

  if (isRecord(node)) {
    const url = asNonEmptyString(node.url ?? node.uri ?? node.link ?? node.imageUrl ?? node.src);
    if (url) {
      if (geminiImageHost.test(url) || url.startsWith("data:image/") || node.kind === "image" || node.mimeType?.toString().startsWith("image/")) {
        const alt = asNonEmptyString(node.alt ?? node.title ?? node.caption);
        images.push({ url, ...(alt && { alt }) });
      } else if (isHttpUrl(url)) {
        const title = asNonEmptyString(node.title ?? node.label ?? node.name);
        const snippet = asNonEmptyString(node.snippet ?? node.description);
        citations.push({ url, ...(title && { title }), ...(snippet && { snippet }) });
      }
    }
    for (const value of Object.values(node)) {
      collectCitationsAndImages(value, citations, images, depth + 1);
    }
  }
}

function extractWrbPayload(payload: unknown, state: {
  text: string;
  thinking: string;
  citations: GeminiCitation[];
  images: GeminiImageRef[];
  conversationRemoteId?: string;
  responseRemoteId?: string;
  errorCode?: number | string;
  errorMessage?: string;
  quotaExceeded: boolean;
}) {
  if (!Array.isArray(payload)) return;

  // Conversation / response IDs typically live in payload[1] = ["c_xxx", "r_xxx"]
  const meta = payload[1];
  if (Array.isArray(meta)) {
    for (const item of meta) {
      if (typeof item === "string") {
        if (item.startsWith("c_")) state.conversationRemoteId = item;
        else if (item.startsWith("r_")) state.responseRemoteId = item;
      }
    }
  }

  // Error array pattern: payload[5] = [errorCode, ...] or payload[0] error
  const errorSlot = payload[5];
  if (Array.isArray(errorSlot) && (typeof errorSlot[0] === "number" || typeof errorSlot[0] === "string")) {
    const code = errorSlot[0];
    state.errorCode = code;
    if (quotaCodes.has(code)) state.quotaExceeded = true;
    const detail = asNonEmptyString(errorSlot[1]);
    if (detail) state.errorMessage = detail;
  }

  // Candidates typically live in payload[4]
  const candidates = payload[4];
  if (Array.isArray(candidates) && candidates.length > 0) {
    const first = candidates[0];
    if (Array.isArray(first)) {
      // Main text: first[1] is usually [text] or [text, ...]
      const textParts = first[1];
      if (Array.isArray(textParts)) {
        const combined = textParts.filter((part): part is string => typeof part === "string").join("\n").trim();
        if (combined.length >= state.text.length && combined.length > 0) {
          state.text = combined;
        }
      } else if (typeof textParts === "string" && textParts.trim().length >= state.text.length) {
        state.text = textParts.trim();
      }

      // Thinking summary: commonly at first[37][0][0] or first[37][0]
      const thoughtSlot = first[37];
      if (Array.isArray(thoughtSlot)) {
        const rawThought = Array.isArray(thoughtSlot[0]) ? thoughtSlot[0][0] : thoughtSlot[0];
        const thought = asNonEmptyString(rawThought);
        if (thought && thought.length >= state.thinking.length) {
          state.thinking = thought;
        }
      }

      // Grounding/citations and generated images often live in first[12] or sibling slots
      collectCitationsAndImages(first[12], state.citations, state.images);
      collectCitationsAndImages(first[2], state.citations, state.images);
    }
  }
}

/**
 * Parse Gemini `StreamGenerate` (`)]}'` + length line + `wrb.fr`) response text.
 */
export function parseGeminiStreamGenerate(raw: string): GeminiParsedTurn {
  const state = {
    text: "",
    thinking: "",
    citations: [] as GeminiCitation[],
    images: [] as GeminiImageRef[],
    conversationRemoteId: undefined as string | undefined,
    responseRemoteId: undefined as string | undefined,
    errorCode: undefined as number | string | undefined,
    errorMessage: undefined as string | undefined,
    quotaExceeded: false,
  };

  const envelopes = extractJsonEnvelopes(raw);
  for (const envelope of envelopes) {
    if (!Array.isArray(envelope)) continue;
    for (const frame of envelope) {
      if (!Array.isArray(frame)) continue;
      if (frame[0] === "wrb.fr") {
        // wrb.fr error code can appear at frame[5] = [errorCode]
        if (Array.isArray(frame[5]) && (typeof frame[5][0] === "number" || typeof frame[5][0] === "string")) {
          const code = frame[5][0];
          state.errorCode = code;
          if (quotaCodes.has(code)) state.quotaExceeded = true;
        }
        const inner = frame[2];
        if (typeof inner === "string" && inner.trim()) {
          try {
            extractWrbPayload(JSON.parse(inner), state);
          } catch {
            // Ignore malformed inner payload
          }
        } else if (Array.isArray(inner)) {
          extractWrbPayload(inner, state);
        }
      } else if (frame[0] === "e" && typeof frame[1] === "number" && quotaCodes.has(frame[1])) {
        state.errorCode = frame[1];
        state.quotaExceeded = true;
      }
    }
  }

  return {
    text: state.text,
    ...(state.thinking && { thinking: state.thinking }),
    citations: dedupeCitations(state.citations),
    images: dedupeImages(state.images),
    ...(state.conversationRemoteId && { conversationRemoteId: state.conversationRemoteId }),
    ...(state.responseRemoteId && { responseRemoteId: state.responseRemoteId }),
    ...(state.errorCode !== undefined && { errorCode: state.errorCode }),
    ...(state.errorMessage && { errorMessage: state.errorMessage }),
    quotaExceeded: state.quotaExceeded,
  };
}

/**
 * Parse Gemini 2026-11 long-connection channel frames (SSE `data:` JSON or NDJSON objects/arrays).
 */
export function parseGeminiChannelFrames(raw: string): GeminiParsedTurn {
  const envelopes = extractJsonEnvelopes(raw);
  let text = "";
  let thinking = "";
  const citations: GeminiCitation[] = [];
  const images: GeminiImageRef[] = [];
  let conversationRemoteId: string | undefined;
  let responseRemoteId: string | undefined;
  let errorCode: number | string | undefined;
  let errorMessage: string | undefined;
  let quotaExceeded = false;

  for (const frame of envelopes) {
    if (!isRecord(frame)) continue;

    const cid = asNonEmptyString(frame.conversationId ?? frame.conversation_id ?? frame.cid);
    if (cid) conversationRemoteId = cid;
    const rid = asNonEmptyString(frame.responseId ?? frame.response_id ?? frame.rid);
    if (rid) responseRemoteId = rid;

    const delta = asNonEmptyString(frame.delta ?? frame.chunk);
    const fullText = asNonEmptyString(frame.text ?? frame.markdown ?? frame.content);
    if (fullText) {
      text = fullText.length >= text.length ? fullText : text;
    } else if (delta) {
      text += delta;
    }

    const thoughtDelta = asNonEmptyString(frame.thinkingDelta ?? frame.thought_delta);
    const fullThought = asNonEmptyString(frame.thinking ?? frame.thought ?? frame.thoughtSummary);
    if (fullThought) {
      thinking = fullThought.length >= thinking.length ? fullThought : thinking;
    } else if (thoughtDelta) {
      thinking += thoughtDelta;
    }

    if (Array.isArray(frame.citations)) collectCitationsAndImages(frame.citations, citations, images);
    if (Array.isArray(frame.sources)) collectCitationsAndImages(frame.sources, citations, images);
    if (Array.isArray(frame.images)) collectCitationsAndImages(frame.images, citations, images);
    if (Array.isArray(frame.assets)) collectCitationsAndImages(frame.assets, citations, images);

    if (frame.error !== undefined && frame.error !== null) {
      if (isRecord(frame.error)) {
        const code = frame.error.code;
        if (typeof code === "number" || typeof code === "string") {
          errorCode = code;
          if (quotaCodes.has(code)) quotaExceeded = true;
        }
        const msg = asNonEmptyString(frame.error.message ?? frame.error.detail);
        if (msg) {
          errorMessage = msg;
          if (detectQuotaSignal({ text: msg, errorCode })) quotaExceeded = true;
        }
      } else if (typeof frame.error === "string") {
        errorMessage = frame.error;
        if (detectQuotaSignal({ text: frame.error })) quotaExceeded = true;
      }
    }
  }

  return {
    text: text.trim(),
    ...(thinking.trim() && { thinking: thinking.trim() }),
    citations: dedupeCitations(citations),
    images: dedupeImages(images),
    ...(conversationRemoteId && { conversationRemoteId }),
    ...(responseRemoteId && { responseRemoteId }),
    ...(errorCode !== undefined && { errorCode }),
    ...(errorMessage && { errorMessage }),
    quotaExceeded,
  };
}

interface ProtoField {
  field: number;
  wire: number;
  varint?: bigint;
  bytes?: Uint8Array;
}

function parseProtoWire(buf: Uint8Array): ProtoField[] | undefined {
  const fields: ProtoField[] = [];
  let offset = 0;
  while (offset < buf.length) {
    let tag = 0;
    let shift = 0;
    while (offset < buf.length && shift <= 35) {
      const byte = buf[offset++]!;
      tag |= (byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) break;
      shift += 7;
    }
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field === 0) return undefined;
    if (wire === 0) {
      let value = 0n;
      let vShift = 0n;
      while (offset < buf.length && vShift <= 70n) {
        const byte = buf[offset++]!;
        value |= BigInt(byte & 0x7f) << vShift;
        if ((byte & 0x80) === 0) break;
        vShift += 7n;
      }
      fields.push({ field, wire, varint: value });
    } else if (wire === 2) {
      let length = 0;
      let lShift = 0;
      while (offset < buf.length && lShift <= 35) {
        const byte = buf[offset++]!;
        length |= (byte & 0x7f) << lShift;
        if ((byte & 0x80) === 0) break;
        lShift += 7;
      }
      if (length < 0 || offset + length > buf.length) return undefined;
      fields.push({ field, wire, bytes: buf.subarray(offset, offset + length) });
      offset += length;
    } else if (wire === 5) {
      if (offset + 4 > buf.length) return undefined;
      offset += 4;
      fields.push({ field, wire });
    } else if (wire === 1) {
      if (offset + 8 > buf.length) return undefined;
      offset += 8;
      fields.push({ field, wire });
    } else {
      return undefined;
    }
  }
  return fields;
}

function decodeUtf8(bytes: Uint8Array | undefined): string | undefined {
  if (!bytes || bytes.length === 0) return undefined;
  const text = Buffer.from(bytes).toString("utf8");
  return text.includes("\ufffd") ? undefined : text;
}

function protoSubfields(fields: ProtoField[] | undefined, fieldNum: number): ProtoField[] {
  return fields ? fields.filter((item) => item.field === fieldNum) : [];
}

function protoMessage(fields: ProtoField[] | undefined, fieldNum: number): ProtoField[] | undefined {
  const bytes = protoSubfields(fields, fieldNum)[0]?.bytes;
  return bytes ? parseProtoWire(bytes) : undefined;
}

function isIgnoredCitationUrl(url: string): boolean {
  return /gemini\.google\.com|google\.com\/maps|googleapis\.com|drive-thirdparty\.googleusercontent\.com|contribution\.usercontent\.google\.com|googleusercontent\.com\/image_generation_content|googleusercontent\.com\/(?:a|ogw)\/|gstatic\.com\/favicon|gstatic\.com\/images\/branding|media_gen_templates|image_templates|ssl\.gstatic\.com\/|vertexaisearch\.cloud\.google\.com\/grounding-api-redirect/i.test(url);
}

function isIgnoredImageUrl(url: string): boolean {
  return /\/maps\/vt\/|favicon-tbn|faviconV2|\/images\/branding\/|googleusercontent\.com\/image_generation_content|googleusercontent\.com\/(?:a|ogw)\/|media_gen_templates|image_templates|ssl\.gstatic\.com\//i.test(url);
}

const imageGenPlaceholderMdRegex = /!\[[^\]]*\]\(\s*https?:\/\/googleusercontent\.com\/image_generation_content\/[^\s)]+\s*\)/gi;
const imageGenPlaceholderXmlRegex = /<Image\b[^>]*\bsrc=["'](?:https?:\/\/googleusercontent\.com\/)?image_generation_content\/[^"']+["'][^>]*\/?>/gi;
const imageGenPlaceholderUrlRegex = /<?https?:\/\/googleusercontent\.com\/image_generation_content\/[^\s<>)\]]+>?/gi;
const imageGenPlaceholderBareRegex = /(?:^|[\s("'])image_generation_content\/[A-Za-z0-9_-]+/i;
const geminiInternalSelfClosingTagRegex = /<StyleElicitation\b[^>]*\/>/gi;
const geminiInternalPairedTagRegex = /<StyleElicitation\b[^>]*>[\s\S]*?<\/StyleElicitation>/gi;

/**
 * Detect Gemini async image-generation placeholder URLs (`googleusercontent.com/image_generation_content/...`)
 * and 2026-12 XML image tags (`<Image ... src="image_generation_content/..."/>`).
 */
export function hasImageGenerationPlaceholder(text: string): boolean {
  if (!text) return false;
  return /https?:\/\/googleusercontent\.com\/image_generation_content\/[^\s<>)\]]+/i.test(text)
    || /<Image\b[^>]*\bsrc=["'](?:https?:\/\/googleusercontent\.com\/)?image_generation_content\/[^"']+["'][^>]*\/?>/i.test(text)
    || imageGenPlaceholderBareRegex.test(text);
}

function stripStyleElicitationTags(text: string): string {
  const withoutSelfClosing = text.replace(geminiInternalSelfClosingTagRegex, "");
  const lastClose = withoutSelfClosing.toLowerCase().lastIndexOf("</styleelicitation>");
  if (lastClose === -1) return withoutSelfClosing;
  const endPos = lastClose + "</styleelicitation>".length;
  return withoutSelfClosing.slice(0, endPos).replace(geminiInternalPairedTagRegex, "")
    + withoutSelfClosing.slice(endPos);
}

function stripPlaceholdersOutsideFence(segment: string): string {
  return stripStyleElicitationTags(
    segment
      .replace(imageGenPlaceholderMdRegex, "")
      .replace(imageGenPlaceholderXmlRegex, "")
      .replace(imageGenPlaceholderUrlRegex, ""),
  );
}

function isPeriodicString(value: string): boolean {
  return (value + value).indexOf(value, 1) < value.length;
}

/**
 * Deduplicate an exact repeated response concatenated twice (e.g. occasional Gemini image-turn
 * captions emitted back-to-back with or without whitespace/newline separators) in O(n) time.
 * Skips already-periodic strings (e.g. repeated tokens) so structured/synthetic repetitions stay intact.
 */
export function dedupeRepeatedText(text: string): string {
  const trimmed = text.trim();
  const len = trimmed.length;
  if (len < 12) return trimmed;
  if (len % 2 === 0) {
    const half = len / 2;
    const first = trimmed.slice(0, half);
    if (first === trimmed.slice(half) && !isPeriodicString(first)) {
      return first.trim();
    }
  }
  const mid = Math.floor(len / 2);
  if (/\s/.test(trimmed[mid]!)) {
    let leftEnd = mid;
    while (leftEnd > 0 && /\s/.test(trimmed[leftEnd - 1]!)) leftEnd--;
    let rightStart = mid + 1;
    while (rightStart < len && /\s/.test(trimmed[rightStart]!)) rightStart++;
    if (leftEnd >= 6 && leftEnd === len - rightStart) {
      const first = trimmed.slice(0, leftEnd);
      if (first === trimmed.slice(rightStart) && !isPeriodicString(first)) {
        return first;
      }
    }
  }
  return trimmed;
}

/**
 * Remove Gemini image-generation placeholder links/tags and internal UI tags while preserving
 * meaningful caption text and protecting Markdown fenced code blocks (`inCodeFence`).
 */
export function stripImagePlaceholders(text: string): string {
  if (!text) return "";
  const lines = text.split("\n");
  const output: string[] = [];
  let nonFenceBuffer: string[] = [];
  let inCodeFence = false;
  let fenceChar = "";
  let fenceLen = 0;

  const flushNonFence = () => {
    if (nonFenceBuffer.length === 0) return;
    const cleaned = stripPlaceholdersOutsideFence(nonFenceBuffer.join("\n"))
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n");
    output.push(cleaned);
    nonFenceBuffer = [];
  };

  for (const line of lines) {
    if (!inCodeFence) {
      const openMatch = /^\s*(`{3,}|~{3,})/.exec(line);
      if (openMatch) {
        const marker = openMatch[1]!;
        const rest = line.slice(openMatch[0].length);
        if (marker[0] === "~" || !rest.includes("`")) {
          flushNonFence();
          inCodeFence = true;
          fenceChar = marker[0]!;
          fenceLen = marker.length;
          output.push(line);
          continue;
        }
      }
      nonFenceBuffer.push(line);
    } else {
      output.push(line);
      const closeMatch = /^\s*(`{3,}|~{3,})\s*$/.exec(line);
      if (closeMatch && closeMatch[1]![0] === fenceChar && closeMatch[1]!.length >= fenceLen) {
        inCodeFence = false;
        fenceChar = "";
        fenceLen = 0;
      }
    }
  }
  flushNonFence();

  const joined = output.join("\n").trim();
  return dedupeRepeatedText(joined);
}

function collectProtoUrlsAndThinking(
  bytes: Uint8Array,
  citations: GeminiCitation[],
  images: GeminiImageRef[],
  depth = 0,
) {
  if (depth > 8) return;
  const parsed = parseProtoWire(bytes);
  if (!parsed) {
    const str = decodeUtf8(bytes);
    if (!str) return;
    if (isIgnoredImageUrl(str)) return;
    if (geminiImageHost.test(str)) {
      images.push({ url: str });
    } else if (isHttpUrl(str) && !isIgnoredCitationUrl(str)) {
      citations.push({ url: str });
    }
    return;
  }
  for (const field of parsed) {
    if (field.wire === 2 && field.bytes) {
      const str = decodeUtf8(field.bytes);
      if (str && (isIgnoredImageUrl(str) || geminiImageHost.test(str))) {
        if (!isIgnoredImageUrl(str)) {
          images.push({ url: str });
        }
      } else if (str && isHttpUrl(str)) {
        if (!isIgnoredCitationUrl(str)) {
          citations.push({ url: str });
        }
      } else {
        collectProtoUrlsAndThinking(field.bytes, citations, images, depth + 1);
      }
    }
  }
}

/**
 * Parse Gemini 2026-12 `geminiweb-pa.clients6.google.com/v1/processSession`
 * Google Channel frames carrying base64-encoded protobuf envelopes (`[[seq, ["<b64>"]]]`).
 */
export function parseGeminiProcessSessionFrames(raw: string): GeminiParsedTurn {
  const b64Frames: string[] = [];
  const frameRegex = /\[\d+,\s*\["([A-Za-z0-9+/=]{16,})"\]\]/g;
  for (const match of raw.matchAll(frameRegex)) {
    if (match[1]) b64Frames.push(match[1]);
  }

  let text = "";
  let thinking = "";
  const citations: GeminiCitation[] = [];
  const images: GeminiImageRef[] = [];
  let conversationRemoteId: string | undefined;
  let responseRemoteId: string | undefined;
  let model: string | undefined;
  let complete = false;
  let quotaExceeded = false;

  for (const b64 of b64Frames) {
    let bytes: Uint8Array;
    try {
      bytes = Buffer.from(b64, "base64");
    } catch {
      continue;
    }
    const f0 = parseProtoWire(bytes);
    const f2 = protoMessage(f0, 2);
    if (!f2) continue;

    const stage = protoSubfields(f2, 1)[0]?.varint;
    if (stage === 5n || stage === 7n) {
      complete = true;
    }

    const f7 = protoMessage(f2, 7);
    const f1 = protoMessage(f7, 1);
    const f4 = protoMessage(f1, 4);
    const payload = protoMessage(f4, 4);
    if (!payload) continue;

    const ids = protoMessage(payload, 2);
    const cid = decodeUtf8(protoSubfields(ids, 1)[0]?.bytes);
    if (cid && cid.startsWith("c_")) conversationRemoteId = cid;
    const rid = decodeUtf8(protoSubfields(ids, 2)[0]?.bytes);
    if (rid && rid.startsWith("r_")) responseRemoteId = rid;

    const modelName = decodeUtf8(protoSubfields(payload, 43)[0]?.bytes);
    if (modelName && /^[\x20-\x7e]{2,40}$/.test(modelName)) model = modelName;

    for (const candField of protoSubfields(payload, 5)) {
      if (!candField.bytes) continue;
      const cand = parseProtoWire(candField.bytes);
      if (!cand) continue;

      const textMsg = protoMessage(cand, 2);
      const parts = protoSubfields(textMsg, 1)
        .map((part) => decodeUtf8(part.bytes))
        .filter((part): part is string => Boolean(part && part.trim().length > 0));
      if (parts.length > 0) {
        const combined = parts.join("\n").trim();
        if (combined.length >= text.length || stage === 5n) {
          text = combined;
        }
        if (detectQuotaSignal({ text: combined })) quotaExceeded = true;
      }

      const thoughtBytes = protoSubfields(cand, 37)[0]?.bytes;
      if (thoughtBytes) {
        const thoughtMsg = parseProtoWire(thoughtBytes);
        const thoughtParts = protoSubfields(thoughtMsg, 1)
          .map((part) => decodeUtf8(part.bytes))
          .filter((part): part is string => Boolean(part && part.trim().length > 0));
        const thoughtText = thoughtParts.join("\n").trim() || decodeUtf8(thoughtBytes)?.trim();
        if (thoughtText && thoughtText.length >= thinking.length) {
          thinking = thoughtText;
        }
      }

      for (const extra of cand) {
        if (extra.wire === 2 && extra.bytes && extra.field !== 1 && extra.field !== 2 && extra.field !== 10) {
          collectProtoUrlsAndThinking(extra.bytes, citations, images);
        }
      }
    }
  }

  return {
    text: text.trim(),
    ...(thinking.trim() && { thinking: thinking.trim() }),
    citations: dedupeCitations(citations),
    images: dedupeImages(images),
    ...(conversationRemoteId && { conversationRemoteId }),
    ...(responseRemoteId && { responseRemoteId }),
    ...(model && { model }),
    ...(complete && { complete }),
    quotaExceeded,
  };
}

/**
 * Unified Gemini response parser supporting `StreamGenerate`, 2026-11 channel JSON,
 * and 2026-12 `processSession` protobuf channel formats.
 */
export function parseGeminiPayload(raw: string): GeminiParsedTurn {
  const stream = parseGeminiStreamGenerate(raw);
  const channel = parseGeminiChannelFrames(raw);
  const session = parseGeminiProcessSessionFrames(raw);

  const candidates = [stream, channel, session];
  const bestText = candidates.reduce((best, cur) => (cur.text.length > best.length ? cur.text : best), "");
  const bestThinking = candidates.reduce<string | undefined>(
    (best, cur) => ((cur.thinking?.length ?? 0) > (best?.length ?? 0) ? cur.thinking : best),
    undefined,
  );

  return {
    text: bestText,
    ...(bestThinking && { thinking: bestThinking }),
    citations: dedupeCitations([...stream.citations, ...channel.citations, ...session.citations]),
    images: dedupeImages([...stream.images, ...channel.images, ...session.images]),
    ...(stream.conversationRemoteId ?? channel.conversationRemoteId ?? session.conversationRemoteId
      ? { conversationRemoteId: stream.conversationRemoteId ?? channel.conversationRemoteId ?? session.conversationRemoteId }
      : {}),
    ...(stream.responseRemoteId ?? channel.responseRemoteId ?? session.responseRemoteId
      ? { responseRemoteId: stream.responseRemoteId ?? channel.responseRemoteId ?? session.responseRemoteId }
      : {}),
    ...(session.model && { model: session.model }),
    ...(session.complete && { complete: true }),
    ...(stream.errorCode !== undefined
      ? { errorCode: stream.errorCode }
      : channel.errorCode !== undefined
        ? { errorCode: channel.errorCode }
        : {}),
    ...(stream.errorMessage ?? channel.errorMessage
      ? { errorMessage: stream.errorMessage ?? channel.errorMessage }
      : {}),
    quotaExceeded: stream.quotaExceeded || channel.quotaExceeded || session.quotaExceeded,
  };
}

/**
 * Clean DOM `model-response` fallback text by stripping Gemini toolbar chrome and user prompt echo.
 */
export function cleanGeminiDomText(rawText: string, promptEcho?: string): string {
  const normalized = rawText.replace(/\r\n/g, "\n").trim();
  if (!normalized) return "";

  const lines = normalized.split("\n").filter((line) => {
    const key = line.trim().toLowerCase();
    return key.length === 0 || !domToolbarLines.has(key);
  });

  let cleaned = lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  const trimmedPrompt = promptEcho?.trim();
  if (trimmedPrompt && cleaned.startsWith(trimmedPrompt)) {
    const remainder = cleaned.slice(trimmedPrompt.length).trim();
    if (remainder) cleaned = remainder;
  }
  return cleaned;
}

/**
 * Detect CAPTCHA / anti-bot challenges (Cloudflare Turnstile, reCAPTCHA, hCaptcha, Arkose, Google Sorry).
 * Detection only — callers MUST NOT attempt to solve or bypass.
 */
export function detectCaptchaSignal(input: CaptchaProbeInput): string | undefined {
  const url = (input.url ?? "").toLowerCase();
  const title = (input.title ?? "").toLowerCase();
  const body = `${input.bodyText ?? ""}\n${input.html ?? ""}`.toLowerCase();

  if (url.includes("challenges.cloudflare.com") || body.includes("cf-turnstile") || title.includes("just a moment")) {
    return "Cloudflare Turnstile";
  }
  if (url.includes("/sorry/") || body.includes("unusual traffic from your computer") || body.includes("g-recaptcha") || body.includes("recaptcha")) {
    return "Google reCAPTCHA / Unusual Traffic";
  }
  if (body.includes("hcaptcha") || url.includes("hcaptcha.com")) {
    return "hCaptcha";
  }
  if (body.includes("arkoselabs") || body.includes("funcaptcha")) {
    return "Arkose Labs";
  }
  if (/verify you are human|i'm not a robot|人机验证|安全验证|完成验证/i.test(`${title}\n${body}`)) {
    return "Human verification challenge";
  }
  return undefined;
}

/**
 * Two-signal login detection combining cookie presence check and page probe.
 */
export function detectLoginSignal(input: LoginProbeInput): boolean {
  const url = (input.url ?? "").toLowerCase();
  const title = (input.title ?? "").toLowerCase();
  const body = (input.bodyText ?? "").toLowerCase();

  if (url.includes("accounts.google.com")) return true;
  if (title.includes("sign in") || title.includes("登录")) return true;
  if (input.hasAuthCookie === false && (!input.hasComposer || input.hasSignInLink)) return true;
  if (input.hasSignInLink && !input.hasComposer) return true;
  if (!input.hasComposer && /sign in to continue|sign in with google|请先登录|登录以继续/i.test(body)) {
    return true;
  }
  return false;
}

/**
 * Detect rate limit / quota exhaustion signals from HTTP status, error codes, or text.
 */
export function detectQuotaSignal(input: QuotaProbeInput): boolean {
  if (input.status === 429) return true;
  if (input.errorCode !== undefined && quotaCodes.has(input.errorCode)) return true;
  const text = input.text ?? "";
  return /too many requests|rate.?limit|quota|usage limit|reached your limit|limit for|try again later|限额|配额|额度已用完|限流|请求过于频繁/i.test(text);
}

/**
 * Parse cooldown recovery timestamp from Gemini quota text; defaults to +60 minutes.
 */
export function parseCooldownUntil(text?: string, nowMs = Date.now()): number {
  const defaultMs = nowMs + 60 * 60_000;
  if (!text) return defaultMs;

  const hoursMatch = /(?:in|after|约|等待)?\s*(\d{1,2})\s*(?:hours?|hrs?|小时)/i.exec(text);
  if (hoursMatch) {
    const hours = Number(hoursMatch[1]);
    if (hours > 0 && hours <= 48) return nowMs + hours * 60 * 60_000;
  }

  const minutesMatch = /(?:in|after|约|等待)?\s*(\d{1,3})\s*(?:minutes?|mins?|分钟)/i.exec(text);
  if (minutesMatch) {
    const minutes = Number(minutesMatch[1]);
    if (minutes > 0 && minutes <= 720) return nowMs + minutes * 60_000;
  }

  return defaultMs;
}
