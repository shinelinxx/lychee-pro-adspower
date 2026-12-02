import { ScrollView } from "react-native";
import {
  type PluginClientContext,
  type PluginScreenProps,
  useSettings,
} from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsSection,
} from "@getpaseo/plugin/client/ui";
import { lycheeSettings } from "../shared/settings.ts";
import {
  hasResettableAccountStates,
  PoolAccountGroups,
  PoolStatusOverview,
  resolveSettingsPoolContext,
  usePoolStatusQuery,
  useResetAccountStates,
} from "./poolStatus.tsx";

export const LYCHEE_ACCOUNTS_SCREEN_ID = "accounts";
export const LYCHEE_ACCOUNTS_SCREEN_TITLE = "LycheePro 账号池状态";

export function createLycheeAccountsScreen(
  client: Pick<PluginClientContext, "openSettings">,
) {
  return function LycheeAccountsScreen({ theme, layout, host }: PluginScreenProps) {
    const settings = useSettings(lycheeSettings);
    const { backendMode, hasAllowlist } = resolveSettingsPoolContext(settings);
    const statusQuery = usePoolStatusQuery({
      hostId: host.id,
      settings,
      autoFetch: true,
    });
    const resetMutation = useResetAccountStates({
      hostId: host.id,
      settings,
    });
    const busy = statusQuery.isFetching || resetMutation.isPending;
    const canReset = hasResettableAccountStates(statusQuery.data, backendMode);

    const gap = layout.compact ? 16 : 24;
    const padding = layout.compact ? 16 : 24;

    return (
      <ScrollView
        style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
        contentContainerStyle={{ padding, gap }}
      >
        <SettingsSection title="账号池状态（0 Token）">
          <SettingsCard>
            <SettingsAction
              label="实时账号池状态"
              hint="直接通过本机插件 RPC 查询，不向 Agent 发送消息、不消耗 LLM Token。"
              actionLabel={statusQuery.isFetching ? "刷新中…" : "刷新状态"}
              disabled={busy}
              onPress={() => {
                resetMutation.reset();
                void statusQuery.refetch();
              }}
            />
            {canReset && (
              <SettingsAction
                label="重置账号异常状态"
                hint="0-Token 清除内存中的需登录/冷却/异常标记并立即刷新，不拉起浏览器。"
                actionLabel={resetMutation.isPending ? "重置中…" : "重置状态并刷新"}
                disabled={busy}
                onPress={() => resetMutation.mutate()}
              />
            )}
            <SettingsAction
              label="后端与白名单设置"
              hint="切换内置 AdsPower CDP / 外部 LycheePro，或管理白名单 Profile。"
              actionLabel="打开设置"
              onPress={() => client.openSettings("connection")}
            />
            <PoolStatusOverview
              data={statusQuery.data}
              isPending={statusQuery.isPending}
              isFetching={statusQuery.isFetching}
              isError={statusQuery.isError || resetMutation.isError}
              dataUpdatedAt={statusQuery.dataUpdatedAt}
              theme={theme}
              fallbackMode={backendMode}
              hasAllowlist={hasAllowlist}
            />
          </SettingsCard>
        </SettingsSection>

        {statusQuery.data?.state === "online" && (
          <PoolAccountGroups
            accounts={statusQuery.data.accounts}
            theme={theme}
            gap={gap}
          />
        )}
      </ScrollView>
    );
  };
}
