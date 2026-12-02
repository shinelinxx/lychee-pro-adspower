import type { SettingsState } from "@getpaseo/plugin/client";
import type { BackendMode } from "../shared/endpoint.ts";
import type { Account } from "../shared/protocol.ts";
import type { SettingsSchema } from "../shared/settings.ts";
import type { PoolStatus } from "../shared/status.ts";

export interface PoolRefreshInput {
  data: PoolStatus | undefined;
  isPending: boolean;
  isFetching: boolean;
  isError: boolean;
  dataUpdatedAt: number;
}

export interface PoolRefreshView {
  showInitialLoading: boolean;
  fatalError?: string;
  staleWarning?: string;
  lastUpdatedText?: string;
}

export function buildPoolStatusQueryKey(
  hostId: string,
  settings: Pick<SettingsState<SettingsSchema>, "status"> & {
    revision?: string;
    values?: {
      backendMode: BackendMode;
      adspowerBaseUrl: string;
      adspowerProfileIds: string;
      baseUrl: string;
    };
  },
): readonly unknown[] {
  if (settings.status === "ready" && settings.values) {
    return [
      "lychee-pro",
      "pool-status",
      hostId,
      settings.revision ?? "",
      settings.values.backendMode,
      settings.values.adspowerBaseUrl,
      settings.values.adspowerProfileIds,
      settings.values.baseUrl,
    ];
  }
  return ["lychee-pro", "pool-status", hostId, settings.status];
}

export function formatLastUpdated(timestamp: number): string | undefined {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return undefined;
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return undefined;
  return date.toLocaleString();
}

export function summarizeAccountCounts(accounts: readonly Account[]): string {
  let ready = 0;
  let sleeping = 0;
  let cooldown = 0;
  let needsLogin = 0;
  let disabled = 0;

  for (const account of accounts) {
    if (!account.enabled) {
      disabled += 1;
      continue;
    }
    if (account.status === "ready") ready += 1;
    else if (account.status === "sleeping") sleeping += 1;
    else if (account.status === "cooldown") cooldown += 1;
    else if (account.status === "needs_login") needsLogin += 1;
  }

  const extras: string[] = [];
  if (sleeping > 0) extras.push(`休眠 ${sleeping}`);
  if (cooldown > 0) extras.push(`冷却 ${cooldown}`);
  if (needsLogin > 0) extras.push(`需登录 ${needsLogin}`);
  if (disabled > 0) extras.push(`已禁用 ${disabled}`);
  const suffix = extras.length ? `（${extras.join("、")}）` : "";

  return `${ready} 可用 / 共 ${accounts.length} 个账号${suffix}`;
}

export function hasResettableAccountStates(
  data: PoolStatus | undefined,
  fallbackMode?: BackendMode,
): boolean {
  if (!data || data.state !== "online") return false;
  const effectiveMode = data.mode ?? fallbackMode;
  if (effectiveMode !== "adspower-cdp") return false;
  return data.accounts.some(
    (account) =>
      account.enabled &&
      (account.status === "needs_login" ||
        account.status === "error" ||
        account.status === "cooldown"),
  );
}

export function derivePoolRefreshView(input: PoolRefreshInput): PoolRefreshView {
  const hasData = input.data !== undefined;
  const formattedTime = hasData ? formatLastUpdated(input.dataUpdatedAt) : undefined;
  const lastUpdatedText = formattedTime ? `最近成功更新：${formattedTime}` : undefined;

  return {
    showInitialLoading: !hasData && input.isFetching,
    fatalError: !hasData && input.isError ? "无法向 Paseo daemon 获取账号池状态。" : undefined,
    staleWarning:
      hasData && input.isError
        ? "刷新失败，当前显示为上次成功查询结果，可能已过期。"
        : undefined,
    lastUpdatedText,
  };
}
