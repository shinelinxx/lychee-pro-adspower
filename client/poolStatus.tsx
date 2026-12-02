import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Text, View } from "react-native";
import {
  type PluginSurfaceProps,
  type SettingsState,
  useRpc,
} from "@getpaseo/plugin/client";
import { SettingsCard, SettingsRow, SettingsSection } from "@getpaseo/plugin/client/ui";
import { parseAllowlistIds, platforms, type BackendMode } from "../shared/endpoint.ts";
import type { Account } from "../shared/protocol.ts";
import type { SettingsSchema } from "../shared/settings.ts";
import { poolStatusRpc, type PoolStatus } from "../shared/status.ts";
import {
  buildPoolStatusQueryKey,
  derivePoolRefreshView,
  hasResettableAccountStates,
  summarizeAccountCounts,
} from "./poolStatusModel.ts";

export { hasResettableAccountStates };

const platformLabels: Record<string, string> = {
  gemini: "Gemini",
  chatgpt: "ChatGPT",
  claude: "Claude",
  grok: "Grok",
  deepseek: "DeepSeek",
};

const statusLabels: Record<Account["status"], string> = {
  ready: "可用",
  busy: "忙碌",
  cooldown: "冷却中",
  needs_login: "需要登录",
  loading: "加载中",
  sleeping: "休眠",
  error: "异常",
  disabled: "已禁用",
};

const tierLabels: Record<string, string> = {
  hot: "前台",
  warm: "常驻",
  cold: "冷启动",
};

export function usePoolStatusQuery({
  hostId,
  settings,
  autoFetch,
}: {
  hostId: string;
  settings: SettingsState<SettingsSchema>;
  autoFetch: boolean;
}) {
  const fetchPoolStatus = useRpc(poolStatusRpc);
  const queryKey = buildPoolStatusQueryKey(hostId, settings);

  return useQuery({
    queryKey,
    queryFn: () => fetchPoolStatus({}),
    enabled: autoFetch && settings.status !== "loading",
    refetchInterval: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  });
}

export function useResetAccountStates({
  hostId,
  settings,
}: {
  hostId: string;
  settings: SettingsState<SettingsSchema>;
}) {
  const fetchPoolStatus = useRpc(poolStatusRpc);
  const queryClient = useQueryClient();
  const queryKey = buildPoolStatusQueryKey(hostId, settings);

  return useMutation({
    mutationFn: async () => {
      const targetKey = queryKey;
      const data = await fetchPoolStatus({ resetStates: true });
      return { targetKey, data };
    },
    onSuccess({ targetKey, data }) {
      queryClient.setQueryData(targetKey, data);
    },
  });
}

export function PoolStatusOverview({
  data,
  isPending,
  isFetching,
  isError,
  dataUpdatedAt,
  theme,
  fallbackMode,
  hasAllowlist,
}: {
  data: PoolStatus | undefined;
  isPending: boolean;
  isFetching: boolean;
  isError: boolean;
  dataUpdatedAt: number;
  theme: PluginSurfaceProps["theme"];
  fallbackMode: BackendMode;
  hasAllowlist: boolean;
}) {
  const view = derivePoolRefreshView({
    data,
    isPending,
    isFetching,
    isError,
    dataUpdatedAt,
  });

  if (view.showInitialLoading) {
    return (
      <SettingsRow
        label={
          fallbackMode === "adspower-cdp"
            ? "正在连接 AdsPower…"
            : "正在连接 LycheePro…"
        }
      />
    );
  }

  if (view.fatalError) {
    return (
      <SettingsRow
        label={view.fatalError}
        hint="请确认 lychee-pro 插件运行正常后点击刷新重试。"
      />
    );
  }

  if (!data) return null;

  const effectiveMode = data.mode ?? fallbackMode;
  const isAdsPower = effectiveMode === "adspower-cdp";
  const backendText = isAdsPower
    ? "内置 AdsPower CDP（Gemini）"
    : "外部 LycheePro（17322）";

  const staleNotice = view.staleWarning ? (
    <SettingsRow label="刷新失败（旧结果可能已过期）" hint={view.staleWarning}>
      <Text style={{ color: theme.colors.statusWarning, flexShrink: 1 }}>已过期风险</Text>
    </SettingsRow>
  ) : null;

  const updatedRow = view.lastUpdatedText ? (
    <SettingsRow label="最近成功查询" hint={view.lastUpdatedText} />
  ) : null;

  if (data.state === "offline") {
    return (
      <>
        {staleNotice}
        <SettingsRow label="当前后端模式" hint={backendText}>
          <Text style={{ color: theme.colors.statusWarning, flexShrink: 1 }}>离线</Text>
        </SettingsRow>
        <SettingsRow
          label={isAdsPower ? "AdsPower 离线" : "LycheePro 离线"}
          hint={
            data.error.message ||
            (isAdsPower
              ? "请启动同一主机上的 AdsPower，并确认 Local API 端口可用。"
              : "请启动同一主机上的荔枝Pro，并检查开发控制端口。")
          }
        />
        {updatedRow}
      </>
    );
  }

  if (data.state === "error") {
    return (
      <>
        {staleNotice}
        <SettingsRow label="当前后端模式" hint={backendText}>
          <Text style={{ color: theme.colors.statusDanger, flexShrink: 1 }}>错误</Text>
        </SettingsRow>
        <SettingsRow
          label={data.health?.ok ? "服务在线，账号请求失败" : "连接请求出错"}
          hint={data.error.message}
        />
        {updatedRow}
      </>
    );
  }

  const emptyHint =
    isAdsPower && !hasAllowlist
      ? "AdsPower 在线，但尚未配置白名单 Profile。请在设置页添加白名单 Profile ID 并保存。"
      : isAdsPower
        ? "白名单内暂无可用账号。"
        : "账号池为空。请在荔枝Pro 中添加并登录账号。";

  return (
    <>
      {staleNotice}
      <SettingsRow
        label={isAdsPower ? "AdsPower 在线（内置 CDP）" : "LycheePro 在线（外部 17322）"}
        hint={data.accounts.length > 0 ? summarizeAccountCounts(data.accounts) : emptyHint}
      >
        <Text
          style={{
            color:
              data.accounts.length > 0
                ? theme.colors.statusSuccess
                : theme.colors.foregroundMuted,
            flexShrink: 1,
          }}
        >
          {data.accounts.length > 0 ? "在线" : "空池"}
        </Text>
      </SettingsRow>
      {updatedRow}
    </>
  );
}

export function PoolAccountGroups({
  accounts,
  theme,
  gap,
  wrapInCards = true,
}: {
  accounts: readonly Account[];
  theme: PluginSurfaceProps["theme"];
  gap: number;
  wrapInCards?: boolean;
}) {
  if (accounts.length === 0) return null;

  const byPlatform = new Map<string, Account[]>();
  for (const account of accounts) {
    const list = byPlatform.get(account.platform) ?? [];
    list.push(account);
    byPlatform.set(account.platform, list);
  }
  const order = new Set([...platforms, ...byPlatform.keys()]);
  const colors = theme.colors;

  return (
    <View style={{ gap }}>
      {[...order].map((platform) => {
        const group = byPlatform.get(platform);
        if (!group?.length) return null;
        const rows = group.map((account) => {
          const status = account.enabled ? account.status : "disabled";
          const color =
            status === "ready"
              ? colors.statusSuccess
              : status === "error"
                ? colors.statusDanger
                : status === "cooldown" || status === "needs_login"
                  ? colors.statusWarning
                  : colors.foregroundMuted;
          const until =
            status === "cooldown" && account.cooldownUntil != null
              ? new Date(account.cooldownUntil)
              : undefined;
          const details = [
            account.tier && (tierLabels[account.tier] ?? account.tier),
            until &&
              Number.isFinite(until.getTime()) &&
              `冷却至 ${until.toLocaleString()}`,
          ]
            .filter(Boolean)
            .join(" · ");

          return (
            <SettingsRow
              key={account.id}
              label={account.label || account.id}
              hint={details || undefined}
            >
              <Text style={{ color, flexShrink: 1 }}>{statusLabels[status]}</Text>
            </SettingsRow>
          );
        });

        return (
          <SettingsSection key={platform} title={platformLabels[platform] ?? platform}>
            {wrapInCards ? <SettingsCard>{rows}</SettingsCard> : rows}
          </SettingsSection>
        );
      })}
    </View>
  );
}

export function resolveSettingsPoolContext(settings: SettingsState<SettingsSchema>): {
  backendMode: BackendMode;
  hasAllowlist: boolean;
} {
  if (settings.status !== "ready") {
    return { backendMode: "adspower-cdp", hasAllowlist: true };
  }
  return {
    backendMode: settings.values.backendMode,
    hasAllowlist: parseAllowlistIds(settings.values.adspowerProfileIds).length > 0,
  };
}
