/**
 * AdsPower CDP Gemini account pool state machine and LycheeBackend implementation.
 *
 * Account status lifecycle, cooldown recovery, and failover semantics are adapted
 * from the MIT-licensed upstream project `wanghuayu666/LycheePro`.
 * Copyright (c) wanghuayu666/LycheePro contributors (MIT License).
 */

import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Account, Conversation, LycheeBlock, LycheeMessage } from "../../shared/protocol.ts";
import type { BackendHealth, BackendPoolSnapshot, LycheeBackend, SendPayload } from "../backend.ts";
import { LycheeError } from "../errors.ts";
import { AdsPowerApi, parseProfileIds } from "./api.ts";
import { stageAttachmentsForBrowser, type AttachmentStager, type StagedAttachments } from "./attachmentStage.ts";
import type { CdpSocketFactory } from "./cdp.ts";
import { CdpGeminiEngine, GeminiProfileError, type GeminiEngine, type GeminiTurnResult } from "./geminiEngine.ts";
import { LocalStore } from "./store.ts";
import { TabPool } from "./tabPool.ts";

const defaultDataDir = join(homedir(), ".paseo", "plugin-data", "lychee-pro");
const defaultCooldownMs = 60 * 60_000;
const defaultNeedsLoginRecoveryMs = 10 * 60_000;

interface ProfileRuntimeState {
  status: "ready" | "cooldown" | "needs_login" | "error";
  cooldownUntil?: number;
  updatedAt?: number;
  captcha?: boolean;
  reason?: string;
}

export interface AdsPowerBackendDeps {
  api: AdsPowerApi;
  tabPool: TabPool;
  store: LocalStore;
  profileIds: readonly string[];
  engine?: GeminiEngine;
  now?: () => number;
  needsLoginRecoveryMs?: number;
  stageAttachments?: AttachmentStager;
}

export interface CreateAdsPowerBackendOptions {
  baseUrl?: string;
  apiKey?: string;
  profileIds?: string | readonly string[];
  dataDir?: string;
  socketFactory?: CdpSocketFactory;
  engine?: GeminiEngine;
  now?: () => number;
  needsLoginRecoveryMs?: number;
  activeListCacheTtlMs?: number;
  stageAttachments?: AttachmentStager;
}

function buildAssistantBlocks(result: GeminiTurnResult): LycheeBlock[] {
  const blocks: LycheeBlock[] = [];
  if (result.thinking) {
    blocks.push({ kind: "thinking", summary: result.thinking });
  }
  if (result.text) {
    blocks.push({ kind: "markdown", markdown: result.text });
  }
  if (result.citations.length > 0) {
    blocks.push({ kind: "citations", citations: result.citations });
  }
  for (const image of result.images) {
    blocks.push({
      kind: "image",
      url: image.url,
      ...(image.alt && { alt: image.alt }),
    });
  }
  return blocks;
}

export class AdsPowerBackend implements LycheeBackend {
  private readonly api: AdsPowerApi;
  private readonly tabPool: TabPool;
  private readonly store: LocalStore;
  private readonly profileIds: readonly string[];
  private readonly engine: GeminiEngine;
  private readonly now: () => number;
  private readonly needsLoginRecoveryMs: number;
  private readonly stageAttachments: AttachmentStager;
  private readonly runtimeStates = new Map<string, ProfileRuntimeState>();
  private readonly inFlight = new Set<string>();
  private rrCursor = 0;

  constructor(deps: AdsPowerBackendDeps) {
    this.api = deps.api;
    this.tabPool = deps.tabPool;
    this.store = deps.store;
    this.profileIds = [...new Set(deps.profileIds)];
    this.engine = deps.engine ?? new CdpGeminiEngine();
    this.now = deps.now ?? (() => Date.now());
    this.needsLoginRecoveryMs = Math.max(0, deps.needsLoginRecoveryMs ?? defaultNeedsLoginRecoveryMs);
    this.stageAttachments = deps.stageAttachments ?? stageAttachmentsForBrowser;
  }

  async health(signal?: AbortSignal): Promise<BackendHealth> {
    const result = await this.api.health(signal, { forceRefresh: true });
    return { ok: result.ok, mode: "adspower-cdp", endpoints: ["adspower-cdp"] };
  }

  async poolSnapshot(signal?: AbortSignal): Promise<BackendPoolSnapshot> {
    const { health, active } = await this.api.healthAndActiveProfiles(signal, { forceRefresh: true });
    return {
      health: { ok: health.ok, mode: health.mode, endpoints: ["adspower-cdp"] },
      accounts: this.buildAccountsFromActive(active),
    };
  }

  resetAccountStates(): void {
    this.runtimeStates.clear();
  }

  async accounts(signal?: AbortSignal): Promise<Account[]> {
    const active = await this.api.activeProfiles(signal);
    return this.buildAccountsFromActive(active);
  }

  private buildAccountsFromActive(active: ReadonlyMap<string, unknown>): Account[] {
    const currentNow = this.now();

    return this.profileIds.map((profileId) => {
      const runtime = this.runtimeStates.get(profileId);
      const isActive = active.has(profileId);

      if (this.inFlight.has(profileId)) {
        return {
          id: profileId,
          platform: "gemini",
          label: `${profileId} (生成中)`,
          enabled: true,
          status: "busy",
        };
      }

      if (runtime?.status === "cooldown") {
        if (runtime.cooldownUntil && runtime.cooldownUntil > currentNow) {
          return {
            id: profileId,
            platform: "gemini",
            label: `${profileId} (冷却中)`,
            enabled: true,
            status: "cooldown",
            cooldownUntil: runtime.cooldownUntil,
          };
        }
        // Cooldown expired; clear stale runtime marker
        this.runtimeStates.delete(profileId);
      }

      if (runtime?.status === "needs_login") {
        if (this.isNeedsLoginExpired(runtime, currentNow)) {
          this.runtimeStates.delete(profileId);
        } else {
          const hint = runtime.captcha
            ? "需要完成人机验证，请前往 AdsPower 对应窗口手动处理"
            : "需要登录，请前往 AdsPower 对应窗口手动处理";
          return {
            id: profileId,
            platform: "gemini",
            label: `${profileId} (${hint})`,
            enabled: true,
            status: "needs_login",
          };
        }
      }

      if (runtime?.status === "error") {
        return {
          id: profileId,
          platform: "gemini",
          label: `${profileId} (异常)`,
          enabled: true,
          status: "error",
        };
      }

      if (!isActive) {
        return {
          id: profileId,
          platform: "gemini",
          label: `${profileId} (休眠，调用时自动按需拉起)`,
          enabled: true,
          status: "sleeping",
        };
      }

      return {
        id: profileId,
        platform: "gemini",
        label: profileId,
        enabled: true,
        status: "ready",
      };
    });
  }

  conversations(signal?: AbortSignal): Promise<Conversation[]> {
    return this.store.listConversations(signal);
  }

  messages(conversationId: string, signal?: AbortSignal): Promise<LycheeMessage[]> {
    return this.store.getMessages(conversationId, signal);
  }

  async send(payload: SendPayload, signal?: AbortSignal): Promise<LycheeMessage> {
    // Reject non-gemini groups explicitly (auto is omitted by tools.ts, gemini is supported)
    const requestedGroup = payload.groupId as string | undefined;
    if (requestedGroup && requestedGroup !== "gemini" && requestedGroup !== "auto") {
      throw new LycheeError(
        "configuration",
        "当前内置 AdsPower CDP 后端首期仅支持 Gemini，请改选 `gemini` 或在设置页切换至 `lychee-http` 后端。",
      );
    }

    if (this.profileIds.length === 0) {
      throw new LycheeError(
        "configuration",
        "AdsPower 在线，但尚未配置白名单 Profile。请在插件设置中配置白名单 Profile ID。",
      );
    }

    if (payload.accountId) {
      this.api.assertAllowed(payload.accountId);
    }

    const existingConv = payload.conversationId
      ? await this.store.getConversation(payload.conversationId, signal)
      : undefined;

    const active = await this.api.activeProfiles(signal);
    const candidates = this.selectCandidates(payload, existingConv, active);
    if (candidates.length === 0) {
      throw this.unavailablePoolError();
    }

    const conversationId = payload.conversationId ?? `conv_${randomUUID()}`;
    const sendStartedAt = this.now();
    let lastError: unknown;
    let staged: StagedAttachments | undefined;

    if (payload.attachments && payload.attachments.length > 0) {
      staged = await this.stageAttachments(payload.attachments, signal);
    }

    try {
      for (let index = 0; index < candidates.length; index++) {
        const profileId = candidates[index];
        const nativeUrl = existingConv?.nativeThreads[profileId];
        let attemptTimeoutMs = payload.timeoutMs;
        if (index > 0) {
          const elapsedMs = Math.max(0, this.now() - sendStartedAt);
          const remainingMs = payload.timeoutMs - elapsedMs;
          if (remainingMs <= 0) {
            break;
          }
          attemptTimeoutMs = remainingMs;
        }

        this.inFlight.add(profileId);
        try {
          const result = await this.tabPool.withTab(
            profileId,
            (tab, tabSignal) => this.engine.sendTurn(tab, {
              prompt: payload.text,
              nativeUrl,
              options: payload.options,
              attachments: staged ? [...staged.files] : undefined,
              timeoutMs: attemptTimeoutMs,
            }, this.store, tabSignal),
            signal,
            { resolvedEndpoint: active.get(profileId) },
          );

          this.runtimeStates.set(profileId, { status: "ready" });
          if (!payload.accountId && !existingConv && this.profileIds.length > 1) {
            const succeededIdx = this.profileIds.indexOf(profileId);
            if (succeededIdx >= 0) {
              this.rrCursor = (succeededIdx + 1) % this.profileIds.length;
            }
          }

          const now = this.now();
          const userMessage: LycheeMessage = {
            id: `msg_${randomUUID()}`,
            role: "user",
            conversationId,
            platform: "gemini",
            accountId: profileId,
            status: "ok",
            createdAt: now,
            blocks: [{ kind: "text", text: payload.text }],
            ...(payload.attachments?.length && {
              attachments: payload.attachments.map((path) => ({ url: path })),
            }),
          };

          const assistantMessage: LycheeMessage = {
            id: `msg_${randomUUID()}`,
            role: "assistant",
            conversationId,
            platform: "gemini",
            accountId: profileId,
            ...(result.model && { model: result.model }),
            ...(result.nativeUrl && { nativeUrl: result.nativeUrl }),
            status: "ok",
            createdAt: this.now(),
            blocks: buildAssistantBlocks(result),
          };

          await this.store.appendTurn({
            conversationId,
            profileId,
            nativeUrl: result.nativeUrl,
            userMessage,
            assistantMessage,
          }, signal);

          return assistantMessage;
        } catch (error) {
          lastError = error;

          if (error instanceof GeminiProfileError) {
            this.recordProfileFailure(profileId, error);
            const hasNext = index + 1 < candidates.length;
            if (!payload.strict && !error.hasOutput && hasNext) {
              continue;
            }
            throw error;
          }

          if (error instanceof LycheeError && (error.kind === "disconnected" || error.kind === "offline")) {
            this.runtimeStates.set(profileId, { status: "error", reason: error.message });
          }
          throw error;
        } finally {
          this.inFlight.delete(profileId);
        }
      }
    } finally {
      await staged?.cleanup();
    }

    throw lastError instanceof Error
      ? lastError
      : new LycheeError("protocol", "没有可用的白名单 AdsPower Profile 完成本次请求。");
  }

  dispose(): void {
    this.tabPool.dispose();
  }

  private recordProfileFailure(profileId: string, error: GeminiProfileError) {
    if (error.profileReason === "unsupported_mode" || error.profileReason === "attachment_timeout") {
      // Preserve normal chat availability; do not mark profile as needs_login or cooldown.
      return;
    }
    if (error.profileReason === "cooldown") {
      this.runtimeStates.set(profileId, {
        status: "cooldown",
        cooldownUntil: error.cooldownUntil ?? (this.now() + defaultCooldownMs),
        reason: error.message,
      });
      return;
    }
    this.runtimeStates.set(profileId, {
      status: "needs_login",
      updatedAt: this.now(),
      captcha: error.profileReason === "captcha",
      reason: error.message,
    });
  }

  private isNeedsLoginExpired(runtime: ProfileRuntimeState, currentNow: number): boolean {
    if (runtime.status !== "needs_login" || runtime.updatedAt == null) return false;
    return currentNow - runtime.updatedAt >= this.needsLoginRecoveryMs;
  }

  private isEligible(profileId: string): boolean {
    if (this.inFlight.has(profileId)) return false;
    const runtime = this.runtimeStates.get(profileId);
    if (!runtime) return true;
    const currentNow = this.now();
    if (runtime.status === "needs_login") {
      if (this.isNeedsLoginExpired(runtime, currentNow)) {
        this.runtimeStates.delete(profileId);
        return true;
      }
      return false;
    }
    if (runtime.status === "cooldown") {
      if (runtime.cooldownUntil && runtime.cooldownUntil > currentNow) return false;
      this.runtimeStates.delete(profileId);
    }
    return true;
  }

  private rotatedProfileIds(): string[] {
    if (this.profileIds.length <= 1) return [...this.profileIds];
    const start = this.rrCursor % this.profileIds.length;
    return [...this.profileIds.slice(start), ...this.profileIds.slice(0, start)];
  }

  private selectCandidates(
    payload: SendPayload,
    existingConv: Conversation | undefined,
    active: ReadonlyMap<string, unknown>,
  ): string[] {
    const othersSorted = (exclude?: string, useRoundRobin = false) => {
      const baseOrder = useRoundRobin ? this.rotatedProfileIds() : this.profileIds;
      const eligible = baseOrder.filter((id) => id !== exclude && this.isEligible(id));
      const ready = eligible.filter((id) => active.has(id));
      const sleeping = eligible.filter((id) => !active.has(id));
      return [...ready, ...sleeping];
    };

    if (payload.accountId) {
      if (payload.strict) return [payload.accountId];
      return [payload.accountId, ...othersSorted(payload.accountId)];
    }

    if (existingConv) {
      const threadOwner = this.profileIds.find((id) => Boolean(existingConv.nativeThreads[id]));
      if (threadOwner) {
        if (payload.strict) return [threadOwner];
        if (this.isEligible(threadOwner)) {
          return [threadOwner, ...othersSorted(threadOwner)];
        }
      }
    }

    const candidates = othersSorted(undefined, true);
    if (candidates.length > 0 && this.profileIds.length > 1) {
      const pickedIdx = this.profileIds.indexOf(candidates[0]);
      if (pickedIdx >= 0) {
        this.rrCursor = (pickedIdx + 1) % this.profileIds.length;
      }
    }
    return candidates;
  }

  private unavailablePoolError(): LycheeError {
    const currentNow = this.now();
    const states = this.profileIds.map((id) => ({
      id,
      busy: this.inFlight.has(id),
      runtime: this.runtimeStates.get(id),
    }));

    const allCooling = states.every((entry) =>
      entry.runtime?.status === "cooldown" && (entry.runtime.cooldownUntil ?? 0) > currentNow,
    );
    if (allCooling) {
      return new LycheeError("rate_limit", "所有白名单 AdsPower Gemini 账号均处于冷却中，请稍后再试。");
    }

    const anyNeedsLogin = states.some((entry) => entry.runtime?.status === "needs_login");
    if (anyNeedsLogin) {
      return new LycheeError(
        "protocol",
        "白名单 AdsPower Gemini 账号需要登录或完成人机验证，请前往 AdsPower 对应窗口手动处理。",
      );
    }

    return new LycheeError("rate_limit", "所有白名单 AdsPower Gemini 账号当前均不可用或正在忙碌，请稍后再试。");
  }
}

export function createAdsPowerBackend(options: CreateAdsPowerBackendOptions = {}): AdsPowerBackend {
  const profileIds = typeof options.profileIds === "string"
    ? parseProfileIds(options.profileIds)
    : [...new Set(options.profileIds ?? [])];
  const dataDir = options.dataDir ?? defaultDataDir;
  const api = new AdsPowerApi({
    baseUrl: options.baseUrl,
    apiKey: options.apiKey,
    profileIds,
    activeListCacheTtlMs: options.activeListCacheTtlMs,
  });
  const tabPool = new TabPool(api, join(dataDir, "tabs"), options.socketFactory);
  const store = new LocalStore(dataDir);
  return new AdsPowerBackend({
    api,
    tabPool,
    store,
    profileIds,
    engine: options.engine,
    now: options.now,
    needsLoginRecoveryMs: options.needsLoginRecoveryMs,
    stageAttachments: options.stageAttachments,
  });
}
