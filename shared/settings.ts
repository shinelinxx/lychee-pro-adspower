import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import {
  adspowerApiKeySchema,
  adspowerBaseUrlSchema,
  adspowerProfileIdsSchema,
  backendModeSchema,
  baseUrlSchema,
  defaultAdspowerBaseUrl,
  defaultBaseUrl,
  defaultTimeoutSec,
  groupSchema,
  timeoutSecSchema,
} from "./endpoint.ts";

export const settingsSchema = z.object({
  backendMode: backendModeSchema.default("adspower-cdp"),
  adspowerBaseUrl: adspowerBaseUrlSchema.default(defaultAdspowerBaseUrl),
  adspowerApiKey: adspowerApiKeySchema.default(""),
  adspowerProfileIds: adspowerProfileIdsSchema.default(""),
  baseUrl: baseUrlSchema.default(defaultBaseUrl),
  defaultGroupId: groupSchema.default("gemini"),
  defaultTimeoutSec: timeoutSecSchema.default(defaultTimeoutSec),
  injectIntoAllAgents: z.boolean().default(true),
  includeThinking: z.boolean().default(false),
  appendPromptHint: z.boolean().default(true),
});

export type SettingsSchema = typeof settingsSchema;
export type LycheeSettings = z.infer<SettingsSchema>;

export const lycheeSettings = defineSettings({
  id: "connection",
  scope: "host",
  version: 1,
  schema: settingsSchema,
});
