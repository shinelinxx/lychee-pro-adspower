import type { z } from "zod";
import type { groupSchema } from "../shared/endpoint.ts";
import type { Account, Conversation, LycheeMessage } from "../shared/protocol.ts";

export interface SendPayload {
  text: string;
  conversationId?: string;
  groupId?: Exclude<z.infer<typeof groupSchema>, "auto">;
  accountId?: string;
  agentId?: string;
  strict?: boolean;
  options?: { deepThink?: boolean; search?: boolean; image?: boolean };
  attachments?: string[];
  timeoutMs: number;
}

export interface BackendHealth {
  ok: boolean;
  endpoints?: string[];
  mode: "lychee-http" | "adspower-cdp";
}

export interface BackendPoolSnapshot {
  health: BackendHealth;
  accounts: Account[];
}

export interface LycheeBackend {
  health(signal?: AbortSignal): Promise<BackendHealth>;
  accounts(signal?: AbortSignal): Promise<Account[]>;
  poolSnapshot?(signal?: AbortSignal): Promise<BackendPoolSnapshot>;
  conversations(signal?: AbortSignal): Promise<Conversation[]>;
  messages(conversationId: string, signal?: AbortSignal): Promise<LycheeMessage[]>;
  send(payload: SendPayload, signal?: AbortSignal): Promise<LycheeMessage>;
  resetAccountStates?(): void;
  dispose?(): void | Promise<void>;
}
