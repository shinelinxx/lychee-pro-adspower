import { z } from "zod";
import { accountSchema, conversationSchema, healthSchema, messageSchema } from "../shared/protocol.ts";
import type { LycheeBackend, SendPayload } from "./backend.ts";
import { lycheeRequest } from "./http.ts";

export type { SendPayload } from "./backend.ts";

const defaultReadTimeoutMs = 5_000;
const sendResponseGraceMs = 5_000;
const maxSendDeadlineMs = 580_000;

export class LycheeClient implements LycheeBackend {
  constructor(private readonly baseUrl: string, private readonly readTimeoutMs = defaultReadTimeoutMs) {}

  async health(signal?: AbortSignal) {
    const health = await lycheeRequest(this.baseUrl, "/", {
      schema: healthSchema, signal, timeoutMs: this.readTimeoutMs,
    });
    return { ...health, mode: "lychee-http" as const };
  }

  accounts(signal?: AbortSignal) {
    return lycheeRequest(this.baseUrl, "/accounts", {
      schema: z.array(accountSchema), signal, timeoutMs: this.readTimeoutMs,
    });
  }

  conversations(signal?: AbortSignal) {
    return lycheeRequest(this.baseUrl, "/conversations", {
      schema: z.array(conversationSchema), signal, timeoutMs: this.readTimeoutMs,
    });
  }

  messages(conversationId: string, signal?: AbortSignal) {
    const query = new URLSearchParams({ conversationId });
    return lycheeRequest(this.baseUrl, `/messages?${query}`, {
      schema: z.array(messageSchema), signal, timeoutMs: this.readTimeoutMs,
    });
  }

  send(payload: SendPayload, signal?: AbortSignal) {
    // Give LycheePro time to return its 504 and conversation ID after its own deadline.
    const timeoutMs = Math.min(payload.timeoutMs + sendResponseGraceMs, maxSendDeadlineMs);
    return lycheeRequest(this.baseUrl, "/send", {
      schema: messageSchema, body: payload, signal, timeoutMs,
    });
  }
}
