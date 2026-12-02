import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { backendModeSchema } from "./endpoint.ts";
import { accountSchema, healthSchema } from "./protocol.ts";

export const poolErrorSchema = z.object({
  kind: z.string(),
  message: z.string(),
  httpStatus: z.number().optional(),
});

export const poolStatusSchema = z.discriminatedUnion("state", [
  z.object({
    state: z.literal("online"),
    mode: backendModeSchema.optional(),
    health: healthSchema,
    accounts: z.array(accountSchema),
  }),
  z.object({
    state: z.literal("offline"),
    mode: backendModeSchema.optional(),
    error: poolErrorSchema,
  }),
  z.object({
    state: z.literal("error"),
    mode: backendModeSchema.optional(),
    health: healthSchema.optional(),
    error: poolErrorSchema,
  }),
]);

export type PoolStatus = z.infer<typeof poolStatusSchema>;

export const poolStatusRpc = defineRpc({
  name: "pool.status",
  input: z.object({
    resetStates: z.boolean().optional(),
  }),
  output: poolStatusSchema,
});

export const adspowerProfileSummarySchema = z.object({
  user_id: z.string().min(1),
  name: z.string(),
  group_name: z.string(),
});

export type AdsPowerProfileSummary = z.infer<typeof adspowerProfileSummarySchema>;

export const adspowerProfilesResultSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("ok"), profiles: z.array(adspowerProfileSummarySchema) }),
  z.object({ state: z.literal("offline"), error: poolErrorSchema }),
  z.object({ state: z.literal("error"), error: poolErrorSchema }),
]);

export type AdsPowerProfilesResult = z.infer<typeof adspowerProfilesResultSchema>;

export const adspowerProfilesRpc = defineRpc({
  name: "adspower.profiles",
  input: z.object({}),
  output: adspowerProfilesResultSchema,
});
