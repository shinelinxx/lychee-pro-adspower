import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { baseUrlSchema } from "../../shared/endpoint.ts";
import { LycheeError } from "../errors.ts";
import { browserWebSocketUrl, debugPortSchema, fetchLoopbackJson } from "./loopback.ts";
import { cancelled, checkCancellation, SerialQueue } from "./queue.ts";

const profileIdSchema = z.string().regex(/^[A-Za-z0-9_-]+$/);
const envelopeSchema = z.object({
  code: z.number().int(),
  msg: z.string().optional(),
  data: z.unknown().optional(),
});
const apiKeyHintPattern = /(?:api[-_\s]?key|unauthoriz(?:ed)?|invalid[-_\s]+(?:api[-_\s]?)?key|require[-_\s]+(?:api[-_\s]?)?key|auth(?:entication|orization)?\s+fail(?:ed)?)/i;
const activeListSchema = z.object({ list: z.array(z.unknown()) });
const identitySchema = z.object({ user_id: profileIdSchema });
const userListEntrySchema = z.object({
  user_id: profileIdSchema,
  name: z.string().nullish(),
  group_name: z.string().nullish(),
});
const debuggerSchema = z.object({
  ws: z.object({ puppeteer: z.string().min(1).optional() }).nullish(),
  debug_port: debugPortSchema.nullish(),
});

export interface AdsPowerProfileSummary {
  user_id: string;
  name: string;
  group_name: string;
}

const minimumRequestIntervalMs = 1_100;
const defaultActiveListCacheTtlMs = 2_500;
const defaultBaseUrl = "http://127.0.0.1:50325";
const readTimeoutMs = 5_000;
const startTimeoutMs = 60_000;
const queues = new Map<string, { queue: SerialQueue; nextStart: number }>();

export interface AdsPowerDebugger {
  browserWs?: string;
  debugPort?: number;
}

export interface ActiveListQueryOptions {
  forceRefresh?: boolean;
}

interface AdsPowerApiOptions {
  baseUrl?: string;
  apiKey?: string;
  profileIds?: string | readonly string[];
  activeListCacheTtlMs?: number;
  now?: () => number;
}

function badReply() {
  return new LycheeError("protocol", "AdsPower Local API returned an unexpected response.");
}

function readDebugger(input: unknown): AdsPowerDebugger {
  const parsed = debuggerSchema.safeParse(input);
  if (!parsed.success) throw badReply();
  const { ws, debug_port: port } = parsed.data;
  if (ws?.puppeteer) {
    return { browserWs: browserWebSocketUrl(ws.puppeteer, port ?? undefined).href };
  }
  if (port != null) return { debugPort: port };
  throw badReply();
}

export function parseProfileIds(input: string): string[] {
  return validateProfileIds(input.split(/[\s,]+/).filter(Boolean));
}

function validateProfileIds(input: readonly string[]): string[] {
  if (!input.every((id) => profileIdSchema.safeParse(id).success)) {
    throw new LycheeError("configuration", "AdsPower Profile IDs may contain only letters, digits, underscores and hyphens.");
  }
  return [...new Set(input)];
}

export class AdsPowerApi {
  private readonly origin: URL;
  readonly #authorization?: string;
  private readonly profileIds: ReadonlySet<string>;
  private readonly activeListCacheTtlMs: number;
  private readonly now: () => number;
  private activeListCache?: { list: readonly unknown[]; expiresAt: number };

  constructor({
    baseUrl = defaultBaseUrl,
    apiKey,
    profileIds = [],
    activeListCacheTtlMs = defaultActiveListCacheTtlMs,
    now = () => performance.now(),
  }: AdsPowerApiOptions = {}) {
    const origin = baseUrlSchema.safeParse(baseUrl);
    if (!origin.success) throw new LycheeError("configuration", "The AdsPower address must be a loopback HTTP origin.");
    this.origin = new URL(origin.data);
    this.origin.hostname = "127.0.0.1";

    const key = apiKey?.trim() || process.env.ADSPOWER_API_KEY?.trim();
    if (key && !/^[\x21-\x7E]+$/.test(key)) {
      throw new LycheeError("configuration", "The AdsPower API key contains invalid characters.");
    }
    if (key) this.#authorization = `Bearer ${key}`;
    this.profileIds = new Set(typeof profileIds === "string" ? parseProfileIds(profileIds) : validateProfileIds(profileIds));
    this.activeListCacheTtlMs = Math.max(0, activeListCacheTtlMs);
    this.now = now;
  }

  assertAllowed(profileId: string) {
    if (!this.profileIds.has(profileId)) {
      throw new LycheeError("configuration", "Select an AdsPower Profile from the configured allowlist.");
    }
  }

  async health(signal?: AbortSignal, options?: ActiveListQueryOptions) {
    await this.readActiveList(signal, options);
    return { ok: true, mode: "adspower-cdp" as const };
  }

  /**
   * Single-request health + active allowlist probe (`/api/v1/browser/local-active`).
   * Always performs exactly one Local API request (even when the allowlist is empty)
   * so offline/error detection matches `health()` without paying a second throttle slot.
   */
  async healthAndActiveProfiles(
    signal?: AbortSignal,
    options?: ActiveListQueryOptions,
  ): Promise<{
    health: { ok: true; mode: "adspower-cdp" };
    active: ReadonlyMap<string, AdsPowerDebugger>;
  }> {
    const list = await this.readActiveList(signal, options);
    const active = this.profileIds.size > 0
      ? this.extractActiveProfiles(list, this.profileIds)
      : new Map<string, AdsPowerDebugger>();
    return {
      health: { ok: true, mode: "adspower-cdp" },
      active,
    };
  }

  /**
   * Read-only discovery of local AdsPower profiles for allowlist selection.
   * Never launches browsers and projects strictly { user_id, name, group_name }.
   */
  async listProfiles(signal?: AbortSignal): Promise<AdsPowerProfileSummary[]> {
    const data = await this.request("/api/v1/user/list?page=1&page_size=100", readTimeoutMs, signal);
    const parsed = activeListSchema.safeParse(data);
    if (!parsed.success) throw badReply();
    const seen = new Set<string>();
    const summaries: AdsPowerProfileSummary[] = [];
    for (const entry of parsed.data.list) {
      const item = userListEntrySchema.safeParse(entry);
      if (!item.success || seen.has(item.data.user_id)) continue;
      seen.add(item.data.user_id);
      summaries.push({
        user_id: item.data.user_id,
        name: (item.data.name ?? "").trim(),
        group_name: (item.data.group_name ?? "").trim(),
      });
    }
    return summaries;
  }

  async activeProfiles(signal?: AbortSignal, options?: ActiveListQueryOptions): Promise<ReadonlyMap<string, AdsPowerDebugger>> {
    return this.readActiveProfiles(this.profileIds, signal, options);
  }

  async activeProfile(
    profileId: string,
    signal?: AbortSignal,
    options?: ActiveListQueryOptions,
  ): Promise<AdsPowerDebugger | undefined> {
    this.assertAllowed(profileId);
    return (await this.readActiveProfiles(new Set([profileId]), signal, options)).get(profileId);
  }

  private async readActiveProfiles(
    ids: ReadonlySet<string>,
    signal?: AbortSignal,
    options?: ActiveListQueryOptions,
  ) {
    if (ids.size === 0) {
      if (signal) checkCancellation(signal);
      return new Map<string, AdsPowerDebugger>();
    }
    const list = await this.readActiveList(signal, options);
    return this.extractActiveProfiles(list, ids);
  }

  private extractActiveProfiles(list: readonly unknown[], ids: ReadonlySet<string>) {
    const profiles = new Map<string, AdsPowerDebugger>();
    for (const entry of list) {
      const identity = identitySchema.safeParse(entry);
      if (!identity.success || !ids.has(identity.data.user_id)) continue;
      const id = identity.data.user_id;
      if (profiles.has(id)) throw badReply();
      profiles.set(id, readDebugger(entry));
    }
    return profiles;
  }

  async startProfile(profileId: string, signal?: AbortSignal): Promise<AdsPowerDebugger> {
    this.assertAllowed(profileId);
    const query = new URLSearchParams({ user_id: profileId, open_tabs: "1", ip_tab: "0" });
    const data = await this.request(`/api/v1/browser/start?${query}`, startTimeoutMs, signal);
    const result = z.object({ user_id: profileIdSchema.optional() }).safeParse(data);
    if (!result.success || (result.data.user_id !== undefined && result.data.user_id !== profileId)) {
      throw badReply();
    }
    this.activeListCache = undefined;
    return readDebugger(data);
  }

  private async readActiveList(signal?: AbortSignal, options?: ActiveListQueryOptions) {
    if (
      !options?.forceRefresh
      && this.activeListCacheTtlMs > 0
      && this.activeListCache
      && this.now() < this.activeListCache.expiresAt
    ) {
      if (signal) checkCancellation(signal);
      return this.activeListCache.list;
    }
    const data = await this.request("/api/v1/browser/local-active", readTimeoutMs, signal);
    const parsed = activeListSchema.safeParse(data);
    if (!parsed.success) throw badReply();
    if (this.activeListCacheTtlMs > 0) {
      this.activeListCache = {
        list: parsed.data.list,
        expiresAt: this.now() + this.activeListCacheTtlMs,
      };
    }
    return parsed.data.list;
  }

  private request(path: string, timeoutMs: number, signal = new AbortController().signal) {
    const origin = this.origin.origin;
    let state = queues.get(origin);
    if (!state) {
      state = { queue: new SerialQueue(), nextStart: 0 };
      queues.set(origin, state);
    }
    const scheduler = state;
    return scheduler.queue.run(signal, async () => {
      while (scheduler.nextStart > performance.now()) {
        try {
          await delay(Math.ceil(scheduler.nextStart - performance.now()), undefined, { signal });
        } catch {
          throw cancelled();
        }
      }
      checkCancellation(signal);
      let payload: unknown;
      try {
        payload = await fetchLoopbackJson(new URL(path, this.origin), timeoutMs, signal, this.#authorization);
      } finally {
        scheduler.nextStart = performance.now() + minimumRequestIntervalMs;
      }
      const reply = envelopeSchema.safeParse(payload);
      if (!reply.success) throw badReply();
      if (reply.data.code !== 0) {
        const msg = reply.data.msg?.trim() ?? "";
        if (apiKeyHintPattern.test(msg)) {
          throw new LycheeError(
            "configuration",
            "AdsPower Local API requires a valid API key. Configure adspowerApiKey in plugin settings or set ADSPOWER_API_KEY.",
          );
        }
        throw new LycheeError("protocol", "AdsPower Local API rejected the request.");
      }
      if (reply.data.data === undefined) throw badReply();
      return reply.data.data;
    });
  }
}
