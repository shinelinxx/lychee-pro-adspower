import { useState } from "react";
import { View } from "react-native";
import { useMutation } from "@tanstack/react-query";
import { type PluginSurfaceProps, type SettingsState, useRpc, useSettings } from "@getpaseo/plugin/client";
import {
  SettingsAction, SettingsCard, SettingsInput, SettingsRow, SettingsSection, SettingsSelect, SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { parseAllowlistIds, platforms, type BackendMode } from "../shared/endpoint.ts";
import { lycheeSettings, type LycheeSettings, type SettingsSchema, settingsSchema } from "../shared/settings.ts";
import {
  adspowerProfilesRpc,
  type AdsPowerProfilesResult,
} from "../shared/status.ts";
import {
  hasResettableAccountStates,
  PoolAccountGroups,
  PoolStatusOverview,
  resolveSettingsPoolContext,
  usePoolStatusQuery,
  useResetAccountStates,
} from "./poolStatus.tsx";

const backendOptions: Array<{ value: BackendMode; label: string }> = [
  { value: "adspower-cdp", label: "内置 AdsPower CDP（Gemini）" },
  { value: "lychee-http", label: "外部 LycheePro（17322）" },
];

const labels: Record<string, string> = {
  gemini: "Gemini", chatgpt: "ChatGPT", claude: "Claude", grok: "Grok", deepseek: "DeepSeek", auto: "自动",
};

const groupOptions = ([...platforms, "auto"] as const).map((value) => ({ value, label: labels[value] }));

type ReadySettings = Extract<SettingsState<SettingsSchema>, { status: "ready" }>;
type Draft = Omit<LycheeSettings, "defaultTimeoutSec"> & { defaultTimeoutSec: string };

export function LycheeSettingsScreen({ theme, layout, host }: PluginSurfaceProps) {
  const settings = useSettings(lycheeSettings);
  const retry = () => void settings.reload();
  const gap = layout.compact ? 16 : 24;

  return (
    <View style={{ gap }}>
      {settings.status === "ready" ? (
        <>
          <Preferences key={host.id} settings={settings} gap={gap} />
          <PoolPanel
            hostId={host.id}
            settings={settings}
            theme={theme}
            gap={gap}
          />
        </>
      ) : (
        <SettingsSection title="主机设置">
          <SettingsCard>
            {settings.status === "loading" ? <SettingsRow label="正在读取设置…" /> : (
              <SettingsAction
                label={settings.status === "invalid" ? "已保存的设置无效" : "无法读取主机设置"}
                hint={settings.status === "invalid" ? "恢复默认设置以重新连接。" : undefined}
                actionLabel={settings.status === "invalid" ? "恢复默认" : "重试"}
                onPress={settings.status === "invalid" ? () => void settings.reset() : retry}
                error={settings.saveError}
                disabled={settings.saving}
              />
            )}
          </SettingsCard>
        </SettingsSection>
      )}
    </View>
  );
}

function Preferences({ settings, gap }: { settings: ReadySettings; gap: number }) {
  const [draft, setDraft] = useState<{ values: Draft; revision: string } | null>(null);
  const [formKey, setFormKey] = useState(0);
  const [allowlistKey, setAllowlistKey] = useState(0);
  const discoverRpc = useRpc(adspowerProfilesRpc);
  const discovered = useMutation({ mutationFn: () => discoverRpc({}) });

  const saved: Draft = { ...settings.values, defaultTimeoutSec: String(settings.values.defaultTimeoutSec) };
  const values = draft?.values ?? saved;
  const key = `${draft?.revision ?? settings.revision}:${formKey}`;
  const parsed = settingsSchema.safeParse({ ...values, defaultTimeoutSec: Number(values.defaultTimeoutSec) });
  const issues = parsed.success ? {} : parsed.error.flatten().fieldErrors;
  const conflict = draft !== null && draft.revision !== settings.revision;
  const dirty = !!draft && Object.keys(values).some((fieldName) => {
    const field = fieldName as keyof Draft;
    return values[field] !== saved[field];
  });

  const allowlist = parseAllowlistIds(values.adspowerProfileIds);

  function edit<Field extends keyof Draft>(field: Field, value: Draft[Field]) {
    setDraft((current) => ({
      values: { ...(current?.values ?? saved), [field]: value },
      revision: current?.revision ?? settings.revision,
    }));
  }

  function toggleProfile(profileId: string) {
    const next = new Set(parseAllowlistIds(values.adspowerProfileIds));
    if (next.has(profileId)) next.delete(profileId);
    else next.add(profileId);
    edit("adspowerProfileIds", [...next].join(", "));
    setAllowlistKey((current) => current + 1);
  }

  async function save() {
    if (!parsed.success || !draft || conflict || settings.saving) return;
    if (await settings.save(parsed.data, draft.revision)) {
      setDraft(null);
    }
  }

  function discard() {
    setDraft(null);
    setFormKey((value) => value + 1);
    void settings.reload();
  }

  return (
    <View style={{ gap }}>
      <SettingsSection title="运行后端">
        <SettingsCard>
          <SettingsSelect
            label="后端模式"
            hint="默认使用插件内置 AdsPower CDP（Gemini）；也可切换至外部荔枝Pro 控制端口。"
            options={backendOptions}
            value={values.backendMode}
            onValueChange={(value) => edit("backendMode", value as BackendMode)}
            disabled={settings.saving}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="AdsPower CDP 配置">
        <SettingsCard>
          <SettingsInput
            key={`adspowerOrigin:${key}`}
            label="AdsPower 本机地址"
            hint="仅允许本机回环地址（127.0.0.1 或 localhost）。"
            initialValue={values.adspowerBaseUrl}
            placeholder="http://127.0.0.1:50325"
            onChangeText={(value) => edit("adspowerBaseUrl", value)}
            error={issues.adspowerBaseUrl && "请输入 localhost 或 127.0.0.1 的 HTTP 地址。"}
            disabled={settings.saving}
          />
          <SettingsInput
            key={`adspowerKey:${key}`}
            label="AdsPower API Key（可选）"
            hint="留空时自动尝试读取服务端环境变量 ADSPOWER_API_KEY。"
            initialValue={values.adspowerApiKey}
            placeholder="可选"
            secureTextEntry
            onChangeText={(value) => edit("adspowerApiKey", value)}
            error={issues.adspowerApiKey && "仅支持可见 ASCII 字符，或留空。"}
            disabled={settings.saving}
          />
          <SettingsInput
            key={`adspowerIds:${key}:${allowlistKey}`}
            label="白名单 Profile IDs"
            hint="逗号、空格或换行分隔；仅允许字母、数字、下划线和连字符。留空时不会自动接管任何 Profile。"
            initialValue={values.adspowerProfileIds}
            placeholder="例如：profile_a, profile_b"
            onChangeText={(value) => edit("adspowerProfileIds", value)}
            error={issues.adspowerProfileIds && "Profile ID 仅允许字母、数字、下划线和连字符。"}
            disabled={settings.saving}
          />
          <SettingsAction
            label="读取本机 Profile 列表（只读）"
            hint="使用已保存的 AdsPower 地址只读列出 ID，不会拉起浏览器。"
            actionLabel={discovered.isPending ? "读取中…" : "读取列表"}
            disabled={discovered.isPending || settings.saving}
            onPress={() => discovered.mutate()}
          />
          {discovered.isError && <SettingsRow label="无法向 Paseo daemon 读取 Profile 列表。" />}
          {discovered.isSuccess && (
            <ProfileDiscoveryList
              result={discovered.data}
              allowlist={allowlist}
              disabled={settings.saving}
              onToggle={toggleProfile}
            />
          )}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="外部 LycheePro（17322）">
        <SettingsCard>
          <SettingsInput
            key={`origin:${key}`}
            label="LycheePro 本机地址"
            hint="切换至外部 LycheePro 模式时使用同一主机上的开发控制端口。"
            initialValue={values.baseUrl}
            placeholder="http://127.0.0.1:17322"
            onChangeText={(value) => edit("baseUrl", value)}
            error={issues.baseUrl && "请输入 localhost 或 127.0.0.1 的 HTTP 地址。"}
            disabled={settings.saving}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="通用工具设置">
        <SettingsCard>
          <SettingsSelect
            label="默认账号组"
            hint="内置 AdsPower CDP 首期仅支持 Gemini；外部模式可路由至多平台。"
            options={groupOptions}
            value={values.defaultGroupId}
            onValueChange={(value) => edit("defaultGroupId", value)}
            disabled={settings.saving}
          />
          <SettingsInput
            key={`timeout:${key}`}
            label="默认请求超时（秒）"
            hint="10–540 秒，可在单次工具调用中覆盖。"
            initialValue={values.defaultTimeoutSec}
            onChangeText={(value) => edit("defaultTimeoutSec", value)}
            error={issues.defaultTimeoutSec && "请输入 10–540 之间的整数。"}
            disabled={settings.saving}
          />
          <SettingsSwitch
            label="向前台 Agent 注入工具"
            hint="在 Agent 下次打开时生效。"
            value={values.injectIntoAllAgents}
            onValueChange={(value) => edit("injectIntoAllAgents", value)}
            disabled={settings.saving}
          />
          <SettingsSwitch
            label="显示思考摘要"
            value={values.includeThinking}
            onValueChange={(value) => edit("includeThinking", value)}
            disabled={settings.saving}
          />
          <SettingsSwitch
            label="追加工具用途提示"
            value={values.appendPromptHint}
            onValueChange={(value) => edit("appendPromptHint", value)}
            disabled={settings.saving}
          />
          <SettingsAction
            label="保存设置"
            actionLabel={settings.saving ? "保存中…" : "保存"}
            disabled={!dirty || !parsed.success || conflict || settings.saving}
            onPress={() => void save()}
            error={conflict ? "其他客户端已更新设置。重新读取后再编辑。" : settings.saveError}
          />
          {(dirty || conflict || settings.saveError) && (
            <SettingsAction label="重新读取主机设置" actionLabel="放弃编辑" onPress={discard} disabled={settings.saving} />
          )}
        </SettingsCard>
      </SettingsSection>
    </View>
  );
}

function ProfileDiscoveryList({
  result,
  allowlist,
  disabled,
  onToggle,
}: {
  result: AdsPowerProfilesResult;
  allowlist: readonly string[];
  disabled: boolean;
  onToggle: (profileId: string) => void;
}) {
  if (result.state === "offline") {
    return <SettingsRow label="AdsPower 离线" hint="请启动同一主机上的 AdsPower 并开启 Local API。" />;
  }
  if (result.state === "error") {
    return <SettingsRow label="读取 Profile 列表失败" hint={result.error.message} />;
  }
  if (result.profiles.length === 0) {
    return <SettingsRow label="本机 AdsPower 暂无可列出的 Profile。" />;
  }
  return (
    <>
      {result.profiles.map((profile) => {
        const included = allowlist.includes(profile.user_id);
        const meta = [profile.user_id, profile.group_name].filter(Boolean).join(" · ");
        return (
          <SettingsAction
            key={profile.user_id}
            label={profile.name || profile.user_id}
            hint={meta}
            actionLabel={included ? "移出白名单" : "加入白名单"}
            disabled={disabled}
            onPress={() => onToggle(profile.user_id)}
          />
        );
      })}
    </>
  );
}

function PoolPanel({
  hostId,
  settings,
  theme,
  gap,
}: Pick<PluginSurfaceProps, "theme"> & {
  hostId: string;
  settings: ReadySettings;
  gap: number;
}) {
  const { backendMode, hasAllowlist } = resolveSettingsPoolContext(settings);
  const statusQuery = usePoolStatusQuery({
    hostId,
    settings,
    autoFetch: false,
  });
  const resetMutation = useResetAccountStates({
    hostId,
    settings,
  });
  const busy = statusQuery.isFetching || resetMutation.isPending;
  const canReset = hasResettableAccountStates(statusQuery.data, backendMode);

  return (
    <SettingsSection title="连接与账号池">
      <SettingsCard>
        <SettingsAction
          label="测试连接 & 刷新账号池"
          hint={backendMode === "adspower-cdp" ? "使用已保存的 AdsPower 配置与白名单。" : "使用已保存的 LycheePro 主机地址。"}
          actionLabel={statusQuery.isFetching ? "刷新中…" : "刷新"}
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
        {statusQuery.data?.state === "online" && (
          <PoolAccountGroups
            accounts={statusQuery.data.accounts}
            theme={theme}
            gap={gap}
            wrapInCards={false}
          />
        )}
      </SettingsCard>
    </SettingsSection>
  );
}
