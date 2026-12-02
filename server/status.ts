import type { Account } from "../shared/protocol.ts";
import type { PoolStatus } from "../shared/status.ts";
import type { LycheeBackend } from "./backend.ts";
import { LycheeError } from "./errors.ts";

export function failureDetails(error: unknown) {
  if (error instanceof LycheeError) {
    return {
      kind: error.kind,
      message: error.message,
      ...(error.httpStatus !== undefined && { httpStatus: error.httpStatus }),
    };
  }
  return { kind: "unexpected", message: "The LycheePro request failed unexpectedly." };
}

export async function checkPool(
  client: LycheeBackend,
  signal?: AbortSignal,
  platform?: string,
  fallbackMode?: "adspower-cdp" | "lychee-http",
): Promise<PoolStatus> {
  let health;
  let mode = fallbackMode;
  try {
    let accounts: Account[];
    if (client.poolSnapshot) {
      const snapshot = await client.poolSnapshot(signal);
      mode = snapshot.health.mode;
      health = { ok: snapshot.health.ok, endpoints: snapshot.health.endpoints ?? [] };
      if (!health.ok) {
        throw new LycheeError("protocol", "LycheePro responded but did not report a healthy local service.");
      }
      accounts = snapshot.accounts;
    } else {
      const reply = await client.health(signal);
      mode = reply.mode;
      health = { ok: reply.ok, endpoints: reply.endpoints ?? [] };
      if (!health.ok) {
        throw new LycheeError("protocol", "LycheePro responded but did not report a healthy local service.");
      }
      accounts = await client.accounts(signal);
    }
    return {
      state: "online",
      ...(mode && { mode }),
      health,
      accounts: platform ? accounts.filter((a) => a.platform === platform) : accounts,
    };
  } catch (error) {
    const details = failureDetails(error);
    if (!health && details.kind === "offline") {
      return { state: "offline", ...(mode && { mode }), error: details };
    }
    return { state: "error", ...(mode && { mode }), ...(health && { health }), error: details };
  }
}

export function cooldownTime(value: Account["cooldownUntil"]): string | undefined {
  if (value == null) return;
  const date = new Date(value);
  if (Number.isFinite(date.getTime())) return date.toISOString();
}
