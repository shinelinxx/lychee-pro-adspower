import type { PluginServerContext } from "@getpaseo/plugin/server";
import { lycheeSettings, type LycheeSettings } from "./shared/settings.ts";
import {
  adspowerProfilesRpc,
  poolStatusRpc,
  type AdsPowerProfilesResult,
  type PoolStatus,
} from "./shared/status.ts";
import { AdsPowerApi } from "./server/adspower/api.ts";
import { createAdsPowerBackend } from "./server/adspower/pool.ts";
import type { LycheeBackend } from "./server/backend.ts";
import { LycheeClient } from "./server/lychee.ts";
import { checkPool, failureDetails } from "./server/status.ts";
import { createTools } from "./server/tools.ts";

const promptHint = "Use LycheePro tools when helpful for web research, a second review, image generation, or long-document summaries. When lychee_ask returns text or standalone Markdown images (![...](.lychee-images/...)), include the text directly in your reply and output each Markdown image on its own standalone line verbatim (do not rewrite as a link or only report a path).";

function backendKey(values: LycheeSettings): string {
  if (values.backendMode === "lychee-http") {
    return JSON.stringify(["lychee-http", values.baseUrl]);
  }
  return JSON.stringify([
    "adspower-cdp",
    values.adspowerBaseUrl,
    values.adspowerApiKey,
    values.adspowerProfileIds,
  ]);
}

function buildBackend(values: LycheeSettings): LycheeBackend {
  if (values.backendMode === "lychee-http") {
    return new LycheeClient(values.baseUrl);
  }
  return createAdsPowerBackend({
    baseUrl: values.adspowerBaseUrl,
    apiKey: values.adspowerApiKey,
    profileIds: values.adspowerProfileIds,
  });
}

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(lycheeSettings);
  let activeKey: string | undefined;
  let activeBackend: LycheeBackend | undefined;

  function disposeBackend() {
    const previous = activeBackend;
    activeBackend = undefined;
    activeKey = undefined;
    if (previous?.dispose) {
      void Promise.resolve(previous.dispose()).catch(() => {});
    }
  }

  function getBackend(values: LycheeSettings): LycheeBackend {
    const key = backendKey(values);
    if (activeBackend && activeKey === key) return activeBackend;
    disposeBackend();
    activeBackend = buildBackend(values);
    activeKey = key;
    return activeBackend;
  }

  const tools = createTools(() => settings.read(), getBackend);

  server.handle(poolStatusRpc, async (input): Promise<PoolStatus> => {
    const state = await settings.read();
    if (state.status !== "ready") {
      return { state: "error", error: { kind: "configuration", message: "Correct or reset the host configuration." } };
    }
    const backend = getBackend(state.values);
    if (input?.resetStates) {
      backend.resetAccountStates?.();
    }
    return checkPool(backend, undefined, undefined, state.values.backendMode);
  });

  server.handle(adspowerProfilesRpc, async (): Promise<AdsPowerProfilesResult> => {
    const state = await settings.read();
    if (state.status !== "ready") {
      return { state: "error", error: { kind: "configuration", message: "Correct or reset the host configuration." } };
    }
    try {
      const api = new AdsPowerApi({
        baseUrl: state.values.adspowerBaseUrl,
        apiKey: state.values.adspowerApiKey,
      });
      const profiles = await api.listProfiles();
      return { state: "ok", profiles };
    } catch (error) {
      const details = failureDetails(error);
      return {
        state: details.kind === "offline" ? "offline" : "error",
        error: details,
      };
    }
  });

  const removeHook = server.addHook("agent.open.before", async ({ request }) => {
    if (request.background || request.purpose !== "interactive") return;
    const state = await settings.read();
    if (state.status !== "ready" || !state.values.injectIntoAllAgents) return;

    const existing = new Set(request.tools.map(({ name }) => name));
    const additions = tools.filter(({ name }) => !existing.has(name));
    if (!additions.length) return;

    return {
      ...request,
      tools: [...request.tools, ...additions],
      ...(state.values.appendPromptHint && !request.appendSystemPrompt?.includes(promptHint) && {
        appendSystemPrompt: [...(request.appendSystemPrompt ?? []), promptHint],
      }),
    };
  });

  return () => {
    disposeBackend();
    if (typeof removeHook === "function") removeHook();
  };
}
