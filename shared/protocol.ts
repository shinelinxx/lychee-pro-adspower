import { z } from "zod";

const timestampSchema = z.union([z.string(), z.number()]);

export const healthSchema = z.object({
  ok: z.boolean(),
  endpoints: z.array(z.string()),
});

export const accountStatuses = [
  "ready", "busy", "cooldown", "needs_login", "loading", "sleeping", "error", "disabled",
] as const;

export const accountSchema = z.object({
  id: z.string().min(1),
  platform: z.string().min(1),
  label: z.string(),
  enabled: z.boolean(),
  status: z.enum(accountStatuses),
  tier: z.string().nullish(),
  cooldownUntil: timestampSchema.nullish(),
});

export const conversationSchema = z.object({
  id: z.string().min(1),
  title: z.string(),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
  nativeThreads: z.record(z.string(), z.string()),
});

const blockSchema = z.looseObject({ kind: z.string().min(1) });
const attachmentSchema = z.object({ url: z.string(), name: z.string().optional() });
const noticeSchema = z.union([z.string(), z.object({
  type: z.string().optional(),
  code: z.string().optional(),
  message: z.string().optional(),
  text: z.string().optional(),
})]);

export const messageSchema = z.object({
  id: z.string().min(1),
  role: z.enum(["user", "assistant", "system"]),
  conversationId: z.string().min(1),
  platform: z.string().optional(),
  accountId: z.string().optional(),
  model: z.string().nullish(),
  nativeUrl: z.string().nullish(),
  status: z.string().min(1),
  createdAt: timestampSchema,
  blocks: z.array(blockSchema),
  attachments: z.array(attachmentSchema).optional(),
  notice: noticeSchema.nullish(),
  error: noticeSchema.nullish(),
});

export type Account = z.infer<typeof accountSchema>;
export type Conversation = z.infer<typeof conversationSchema>;
export type LycheeMessage = z.infer<typeof messageSchema>;
export type LycheeBlock = z.infer<typeof blockSchema>;
