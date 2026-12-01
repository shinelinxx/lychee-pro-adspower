import { request } from "node:http";
import { z } from "zod";
import { baseUrlSchema } from "../shared/endpoint.ts";
import { LycheeError } from "./errors.ts";

interface RequestOptions<Schema extends z.ZodType> {
  schema: Schema;
  body?: object;
  signal?: AbortSignal;
  timeoutMs: number;
}

const timeoutReplySchema = z.object({ conversationId: z.string().min(1).optional() });

export async function lycheeRequest<Schema extends z.ZodType>(
  baseUrl: string,
  path: string,
  { schema, body, signal, timeoutMs }: RequestOptions<Schema>,
): Promise<z.output<Schema>> {
  const origin = baseUrlSchema.safeParse(baseUrl);
  if (!origin.success) {
    throw new LycheeError("configuration", "The LycheePro address must be a loopback HTTP origin.");
  }
  if (signal?.aborted) {
    throw new LycheeError("cancelled", "The LycheePro request was cancelled.");
  }

  const { port } = new URL(origin.data);
  const payload = body && JSON.stringify(body);
  const controller = new AbortController();
  let abortKind: "cancelled" | "timeout" | undefined;
  const cancel = () => {
    abortKind ??= "cancelled";
    controller.abort();
  };
  signal?.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(() => {
    abortKind ??= "timeout";
    controller.abort();
  }, timeoutMs);

  try {
    return await requestOnce();
  } catch (error) {
    if (payload === undefined && error instanceof LycheeError && error.kind === "disconnected"
      && !controller.signal.aborted) {
      return await requestOnce();
    }
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }

  function requestOnce(): Promise<z.output<Schema>> {
    let connected = false;

    function transportError() {
      if (abortKind === "cancelled") return new LycheeError("cancelled", "The LycheePro request was cancelled.");
      if (abortKind === "timeout") return new LycheeError("timeout", "The LycheePro request timed out.");
      return connected
        ? new LycheeError("disconnected", "The connection to LycheePro ended before the response completed.")
        : new LycheeError("offline", "Could not connect to the LycheePro local service.");
    }

    return new Promise((resolve, reject) => {
      const req = request({
        // LycheePro listens on IPv4 loopback. A fresh agent uses a direct connection.
        hostname: "127.0.0.1",
        port: port || 80,
        path,
        agent: false,
        method: payload === undefined ? "GET" : "POST",
        headers: {
          Accept: "application/json",
          ...(payload === undefined ? {} : {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(payload),
          }),
        },
        signal: controller.signal,
      }, (response) => {
        connected = true;
        const status = response.statusCode ?? 0;

        if ((status < 200 || status >= 300) && status !== 504) {
          if (status >= 300 && status < 400) {
            reject(new LycheeError("redirect", "LycheePro returned an unexpected redirect.", status));
          } else if (status === 429) {
            reject(new LycheeError("rate_limit", "LycheePro returned HTTP 429 (rate limit).", status));
          } else {
            reject(new LycheeError("http", `LycheePro returned HTTP ${status}.`, status));
          }
          response.destroy();
          return;
        }

        response.setEncoding("utf8");
        const chunks: string[] = [];
        response.on("data", (chunk: string) => chunks.push(chunk));
        response.on("error", () => reject(transportError()));
        response.on("end", () => {
          let json: unknown;
          try {
            json = JSON.parse(chunks.join(""));
          } catch {
            if (status !== 504) {
              reject(new LycheeError("invalid_json", "LycheePro returned a response that was not JSON."));
              return;
            }
          }

          if (status === 504) {
            const reply = timeoutReplySchema.safeParse(json);
            const conversationId = reply.success ? reply.data.conversationId : undefined;
            reject(new LycheeError("timeout", "LycheePro timed out while waiting for the reply.", status, conversationId));
            return;
          }

          const result = schema.safeParse(json);
          if (!result.success) {
            reject(new LycheeError("protocol", "LycheePro returned JSON with an unexpected shape."));
            return;
          }
          resolve(result.data);
        });
      });

      req.on("socket", (socket) => socket.once("connect", () => { connected = true; }));
      req.on("error", () => reject(transportError()));
      req.end(payload);
    });
  }
}
