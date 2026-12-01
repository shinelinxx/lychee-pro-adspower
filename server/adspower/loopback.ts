import { z } from "zod";
import { LycheeError } from "../errors.ts";
import { cancelled, checkCancellation, combineSignals } from "./queue.ts";

function validPort(value: number) {
  return Number.isInteger(value) && value >= 1 && value <= 65535;
}

export const debugPortSchema = z.union([z.number(), z.string().regex(/^[0-9]{1,5}$/)])
  .transform(Number).refine(validPort);

export function browserWebSocketUrl(value: string, expectedPort?: number): URL {
  const match = /^ws:\/\/(?:127\.0\.0\.1|localhost)(?::([0-9]{1,5}))?(\/devtools\/browser\/[A-Za-z0-9_-]+)$/i.exec(value);
  const port = Number(match?.[1] ?? 80);
  if (!match || !validPort(port) || (expectedPort !== undefined && port !== expectedPort)) {
    throw new LycheeError("protocol", "AdsPower did not return a valid loopback browser debugger address.");
  }
  return new URL(`ws://127.0.0.1:${port}${match[2]}`);
}

export function requireDirectConnection(url: URL) {
  // Node 24 can opt fetch and WebSocket into the process-wide environment proxy.
  const proxyEnabled = process.env.NODE_USE_ENV_PROXY === "1" || process.execArgv.includes("--use-env-proxy")
    || /(?:^|\s)--use-env-proxy(?:\s|$)/.test(process.env.NODE_OPTIONS ?? "");
  const proxyConfigured = process.env.http_proxy || process.env.HTTP_PROXY
    || process.env.https_proxy || process.env.HTTPS_PROXY;
  const port = url.port || "80";
  const exclusions = (process.env.no_proxy ?? process.env.NO_PROXY ?? "").split(/[\s,]+/);
  if (proxyEnabled && proxyConfigured && !exclusions.some((host) =>
    host === "*" || host === "127.0.0.1" || host === `127.0.0.1:${port}`)) {
    throw new LycheeError("configuration", "The Node proxy configuration must bypass 127.0.0.1 for AdsPower.");
  }
}

export async function fetchLoopbackJson(
  url: URL, timeoutMs: number, signal: AbortSignal, authorization?: string,
): Promise<unknown> {
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.username || url.password) {
    throw new LycheeError("configuration", "AdsPower requires a loopback HTTP address.");
  }
  checkCancellation(signal);
  requireDirectConnection(url);

  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), timeoutMs);
  const requestSignal = combineSignals(signal, deadline.signal);
  let response: Response | undefined;
  try {
    response = await fetch(url, {
      redirect: "manual",
      signal: requestSignal,
      headers: { Accept: "application/json", ...(authorization && { Authorization: authorization }) },
    });
    if (!response.ok) {
      const { status } = response;
      if (status >= 300 && status < 400) {
        throw new LycheeError("redirect", "The local AdsPower service returned an unexpected redirect.", status);
      }
      if (status === 429) throw new LycheeError("rate_limit", "The local AdsPower service rate limited the request.", status);
      throw new LycheeError("http", `The local AdsPower service returned HTTP ${status}.`, status);
    }
    return await response.json();
  } catch (error) {
    if (signal.aborted) throw cancelled();
    if (deadline.signal.aborted) throw new LycheeError("timeout", "The local AdsPower request timed out.");
    if (error instanceof LycheeError) throw error;
    if (!response) throw new LycheeError("offline", "Could not connect to the local AdsPower service.");
    if (error instanceof SyntaxError) throw new LycheeError("invalid_json", "The local AdsPower service returned invalid JSON.");
    throw new LycheeError("disconnected", "The local AdsPower connection ended before the response completed.");
  } finally {
    clearTimeout(timer);
    if (response?.body && !response.bodyUsed) void response.body.cancel().catch(() => {});
  }
}
