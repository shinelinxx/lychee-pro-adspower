import { z } from "zod";

export const defaultBaseUrl = "http://127.0.0.1:17322";
export const defaultAdspowerBaseUrl = "http://127.0.0.1:50325";
export const defaultTimeoutSec = 300;

export const backendModes = ["adspower-cdp", "lychee-http"] as const;
export const backendModeSchema = z.enum(backendModes);
export type BackendMode = z.infer<typeof backendModeSchema>;

function isLoopbackHttpOrigin(value: string): boolean {
  const match = /^http:\/\/(?:127\.0\.0\.1|localhost)(?::([0-9]{1,5}))?\/?$/i.exec(value);
  return Boolean(match && (!match[1] || (Number(match[1]) >= 1 && Number(match[1]) <= 65535)));
}

export const baseUrlSchema = z.string().trim().refine(
  isLoopbackHttpOrigin,
  "Enter a loopback HTTP origin, such as http://127.0.0.1:17322.",
);

export const adspowerBaseUrlSchema = z.string().trim().refine(
  isLoopbackHttpOrigin,
  "Enter a loopback HTTP origin, such as http://127.0.0.1:50325.",
);

export const adspowerApiKeySchema = z.string().trim().refine(
  (value) => value === "" || /^[\x21-\x7E]+$/.test(value),
  "Enter printable ASCII characters only, or leave blank.",
);

const profileIdToken = /^[A-Za-z0-9_-]+$/;

export function parseAllowlistIds(input: string): string[] {
  const tokens = input.split(/[\s,]+/).filter(Boolean);
  return [...new Set(tokens)];
}

export const adspowerProfileIdsSchema = z.string().trim().refine(
  (value) => value === "" || value.split(/[\s,]+/).filter(Boolean).every((id) => profileIdToken.test(id)),
  "Profile IDs may contain only letters, digits, underscores, and hyphens.",
).transform((value) => parseAllowlistIds(value).join(", "));

export const timeoutSecSchema = z.number().int().min(10).max(540);

export const platforms = ["gemini", "chatgpt", "claude", "grok", "deepseek"] as const;
export const platformSchema = z.enum(platforms);
export const groupSchema = z.enum([...platforms, "auto"]);
