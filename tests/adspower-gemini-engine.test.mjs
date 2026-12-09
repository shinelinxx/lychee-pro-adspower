import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import vm from "node:vm";
import { CdpClient } from "../server/adspower/cdp.ts";
import { buildToggleScript, CdpGeminiEngine, GeminiProfileError } from "../server/adspower/geminiEngine.ts";
import { LocalStore } from "../server/adspower/store.ts";
import { MockSocket } from "./mock-cdp.mjs";

async function createMockTab(handler) {
  const socket = new MockSocket((command, sock) => {
    if (command.method === "Target.attachToTarget") {
      sock.reply(command, { sessionId: "sess-1" });
      return;
    }
    handler(command, sock);
  });
  queueMicrotask(() => socket.open());
  const client = await CdpClient.connect("ws://127.0.0.1:9222/devtools/browser/test", {}, () => socket);
  const tab = await client.attach("target-1", new AbortController().signal);
  return { client, tab, socket };
}

test("CdpGeminiEngine probeLogin checks cookie presence without exposing values and detects captcha/needs_login", async () => {
  const engine = new CdpGeminiEngine({ pollIntervalMs: 5, settlePolls: 1 });
  let mode = "ready";

  const { client, tab } = await createMockTab((command, sock) => {
    if (command.method === "Network.getCookies") {
      const cookies = mode === "needs_login" ? [] : [{ name: "__Secure-1PSID", value: "SECRET_SHOULD_NOT_LEAK" }];
      sock.reply(command, { cookies });
      return;
    }
    if (command.method === "Runtime.evaluate") {
      if (mode === "captcha") {
        sock.reply(command, {
          result: {
            value: {
              url: "https://challenges.cloudflare.com/turnstile",
              title: "Just a moment...",
              bodyText: "Verify you are human",
              hasComposer: false,
              hasSignInLink: false,
              captchaDom: '<div class="cf-turnstile"></div>',
            },
          },
        });
      } else if (mode === "needs_login") {
        sock.reply(command, {
          result: {
            value: {
              url: "https://accounts.google.com/v3/signin",
              title: "Sign in",
              bodyText: "Sign in to continue",
              hasComposer: false,
              hasSignInLink: true,
              captchaDom: "",
            },
          },
        });
      } else {
        sock.reply(command, {
          result: {
            value: {
              url: "https://gemini.google.com/app",
              title: "Gemini",
              bodyText: "Ask Gemini",
              hasComposer: true,
              hasSignInLink: false,
              captchaDom: "",
            },
          },
        });
      }
      return;
    }
    sock.reply(command, {});
  });

  try {
    const signal = new AbortController().signal;
    assert.equal((await engine.probeLogin(tab, signal)).state, "ready");
    mode = "needs_login";
    assert.equal((await engine.probeLogin(tab, signal)).state, "needs_login");
    mode = "captcha";
    const captchaRes = await engine.probeLogin(tab, signal);
    assert.equal(captchaRes.state, "captcha");
    assert.ok(!captchaRes.message?.includes("SECRET_SHOULD_NOT_LEAK"));
  } finally {
    client.dispose();
  }
});

test("CdpGeminiEngine sendTurn handles StreamGenerate, mode toggles, DOM.setFileInputFiles, and image caching", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lychee-engine-"));
  const store = new LocalStore(dir);
  const engine = new CdpGeminiEngine({ pollIntervalMs: 5, settlePolls: 1 });
  const setFilesCalls = [];
  let submitted = false;

  const { client, tab } = await createMockTab((command, sock) => {
    switch (command.method) {
      case "Runtime.enable":
      case "Page.enable":
      case "Runtime.addBinding":
      case "Page.addScriptToEvaluateOnNewDocument":
      case "DOM.enable":
        sock.reply(command, {});
        return;
      case "Network.getCookies":
        sock.reply(command, { cookies: [{ name: "__Secure-1PSID", value: "x" }] });
        return;
      case "DOM.getDocument":
        sock.reply(command, { root: { nodeId: 1 } });
        return;
      case "DOM.querySelector":
        sock.reply(command, { nodeId: 42 });
        return;
      case "DOM.setFileInputFiles":
        setFilesCalls.push(command.params);
        sock.reply(command, {});
        return;
      case "Runtime.evaluate": {
        const expr = command.params?.expression ?? "";
        if (expr.includes("location.href") && expr.startsWith("({ url:")) {
          sock.reply(command, { result: { value: { url: "https://gemini.google.com/app" } } });
          return;
        }
        if (expr.includes("captchaEl") && !expr.includes("responseCount")) {
          sock.reply(command, {
            result: {
              value: {
                url: "https://gemini.google.com/app",
                title: "Gemini",
                bodyText: "",
                hasComposer: true,
                hasSignInLink: false,
                captchaDom: "",
              },
            },
          });
          return;
        }
        if (expr.includes("deep think")) {
          sock.reply(command, { result: { value: { found: true, active: true } } });
          return;
        }
        if (expr.includes("composer_missing")) {
          submitted = true;
          sock.reply(command, { result: { value: { ok: true, method: "button" } } });
          // Emit StreamGenerate frame via Runtime.bindingCalled
          const inner = JSON.stringify([
            null,
            ["c_newthread9", "r_1"],
            null,
            null,
            [[
              "rc_1",
              ["Here is your generated image."],
              null,
              null,
              null,
              null,
              null,
              null,
              null,
              null,
              null,
              null,
              [["https://lh3.googleusercontent.com/gen/img1.png", "A sunset"]],
              ...Array(24).fill(null),
              [["Analyzed request"]],
            ]],
          ]);
          const body = `)]}'\n${JSON.stringify([["wrb.fr", null, inner]])}`;
          queueMicrotask(() => {
            sock.frame({
              sessionId: "sess-1",
              method: "Runtime.bindingCalled",
              params: {
                name: "__lycheeGeminiReport",
                payload: JSON.stringify({ type: "chunk", status: 200, body }),
              },
            });
            sock.frame({
              sessionId: "sess-1",
              method: "Runtime.bindingCalled",
              params: {
                name: "__lycheeGeminiReport",
                payload: JSON.stringify({ type: "done", status: 200 }),
              },
            });
          });
          return;
        }
        if (expr.includes("credentials: \"include\"")) {
          sock.reply(command, {
            result: {
              value: {
                ok: true,
                mimeType: "image/png",
                base64: Buffer.from([1, 2, 3, 4]).toString("base64"),
              },
            },
          });
          return;
        }
        if (expr.includes("responseCount")) {
          sock.reply(command, {
            result: {
              value: {
                url: submitted ? "https://gemini.google.com/app/newthread9" : "https://gemini.google.com/app",
                title: "Gemini",
                bodyText: "",
                hasComposer: true,
                hasSignInLink: false,
                captchaDom: "",
                isStreaming: false,
                responseCount: submitted ? 1 : 0,
                domText: submitted ? "Here is your generated image." : "",
                domImages: [],
                quotaBanner: "",
              },
            },
          });
          return;
        }
        sock.reply(command, { result: { value: true } });
        return;
      }
      default:
        sock.reply(command, {});
    }
  });

  try {
    const result = await engine.sendTurn(tab, {
      prompt: "Draw a sunset",
      options: { deepThink: true },
      attachments: ["/tmp/example.png"],
      timeoutMs: 5_000,
    }, store, new AbortController().signal);

    assert.equal(result.text, "Here is your generated image.");
    assert.equal(result.thinking, "Analyzed request");
    assert.equal(result.nativeUrl, "https://gemini.google.com/app/newthread9");
    assert.equal(result.images.length, 1);
    assert.match(result.images[0].url, /^lizhi-asset:\/\/[a-f0-9]{64}\.png$/);
    assert.equal(setFilesCalls.length, 1);
    assert.deepEqual(setFilesCalls[0], { nodeId: 42, files: ["/tmp/example.png"] });
  } finally {
    client.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("CdpGeminiEngine throws explicit error when requested mode switch is missing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lychee-mode-"));
  const store = new LocalStore(dir);
  const engine = new CdpGeminiEngine({ pollIntervalMs: 5, settlePolls: 1 });

  const { client, tab } = await createMockTab((command, sock) => {
    if (command.method === "Network.getCookies") {
      sock.reply(command, { cookies: [{ name: "SID" }] });
      return;
    }
    if (command.method === "Runtime.evaluate") {
      const expr = command.params?.expression ?? "";
      if (expr.startsWith("({ url:")) {
        sock.reply(command, { result: { value: { url: "https://gemini.google.com/app" } } });
      } else if (expr.includes("captchaEl")) {
        sock.reply(command, {
          result: {
            value: {
              url: "https://gemini.google.com/app",
              title: "Gemini",
              bodyText: "",
              hasComposer: true,
              hasSignInLink: false,
              captchaDom: "",
            },
          },
        });
      } else if (expr.includes("deep research")) {
        sock.reply(command, { result: { value: { found: false, active: false } } });
      } else {
        sock.reply(command, { result: { value: true } });
      }
      return;
    }
    sock.reply(command, {});
  });

  try {
    await assert.rejects(
      () => engine.sendTurn(tab, { prompt: "Research X", options: { search: true }, timeoutMs: 5_000 }, store, new AbortController().signal),
      (err) => err instanceof GeminiProfileError && err.profileReason === "unsupported_mode" && err.kind === "protocol" && !err.hasOutput && /Deep Research/.test(err.message),
    );
  } finally {
    client.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("CdpGeminiEngine detects 429 quota signal and throws GeminiProfileError(cooldown)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lychee-quota-"));
  const store = new LocalStore(dir);
  const engine = new CdpGeminiEngine({ pollIntervalMs: 5, settlePolls: 1 });

  const { client, tab } = await createMockTab((command, sock) => {
    if (command.method === "Network.getCookies") {
      sock.reply(command, { cookies: [{ name: "SID" }] });
      return;
    }
    if (command.method === "Runtime.evaluate") {
      const expr = command.params?.expression ?? "";
      if (expr.startsWith("({ url:")) {
        sock.reply(command, { result: { value: { url: "https://gemini.google.com/app" } } });
      } else if (expr.includes("captchaEl") && !expr.includes("responseCount")) {
        sock.reply(command, {
          result: {
            value: {
              url: "https://gemini.google.com/app",
              title: "Gemini",
              bodyText: "",
              hasComposer: true,
              hasSignInLink: false,
              captchaDom: "",
            },
          },
        });
      } else if (expr.includes("composer_missing")) {
        sock.reply(command, { result: { value: { ok: true } } });
        queueMicrotask(() => {
          sock.frame({
            sessionId: "sess-1",
            method: "Runtime.bindingCalled",
            params: {
              name: "__lycheeGeminiReport",
              payload: JSON.stringify({ type: "status", status: 429 }),
            },
          });
        });
      } else if (expr.includes("responseCount")) {
        sock.reply(command, {
          result: {
            value: {
              url: "https://gemini.google.com/app",
              title: "Gemini",
              bodyText: "",
              hasComposer: true,
              hasSignInLink: false,
              captchaDom: "",
              isStreaming: false,
              responseCount: 0,
              domText: "",
              domImages: [],
              quotaBanner: "You reached your limit. Try again in 20 minutes.",
            },
          },
        });
      } else {
        sock.reply(command, { result: { value: true } });
      }
      return;
    }
    sock.reply(command, {});
  });

  try {
    await assert.rejects(
      () => engine.sendTurn(tab, { prompt: "Hi", timeoutMs: 5_000 }, store, new AbortController().signal),
      (err) => err instanceof GeminiProfileError && err.profileReason === "cooldown" && !err.hasOutput && typeof err.cooldownUntil === "number",
    );
  } finally {
    client.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("CdpGeminiEngine falls back to DOM model-response when network stream is empty and stops on AbortSignal", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lychee-dom-"));
  const store = new LocalStore(dir);
  const engine = new CdpGeminiEngine({ pollIntervalMs: 10, settlePolls: 1 });
  let stopClicked = false;
  let hangStream = false;
  let submitted = false;

  const { client, tab } = await createMockTab((command, sock) => {
    if (command.method === "Network.getCookies") {
      sock.reply(command, { cookies: [{ name: "SID" }] });
      return;
    }
    if (command.method === "Runtime.evaluate") {
      const expr = command.params?.expression ?? "";
      if (expr.includes("stop-button") && expr.includes("btn.click")) {
        stopClicked = true;
        sock.reply(command, { result: { value: true } });
      } else if (expr.startsWith("({ url:")) {
        sock.reply(command, { result: { value: { url: "https://gemini.google.com/app" } } });
      } else if (expr.includes("captchaEl") && !expr.includes("responseCount")) {
        sock.reply(command, {
          result: {
            value: {
              url: "https://gemini.google.com/app",
              title: "Gemini",
              bodyText: "",
              hasComposer: true,
              hasSignInLink: false,
              captchaDom: "",
            },
          },
        });
      } else if (expr.includes("composer_missing")) {
        submitted = true;
        sock.reply(command, { result: { value: { ok: true } } });
      } else if (expr.includes("responseCount")) {
        sock.reply(command, {
          result: {
            value: {
              url: "https://gemini.google.com/app/domthread",
              title: "Gemini",
              bodyText: "",
              hasComposer: true,
              hasSignInLink: false,
              captchaDom: "",
              isStreaming: hangStream,
              responseCount: submitted ? 1 : 0,
              domText: submitted ? "Hello prompt\nCopy\nDOM fallback answer\nRegenerate" : "",
              domImages: [],
              quotaBanner: "",
            },
          },
        });
      } else {
        sock.reply(command, { result: { value: true } });
      }
      return;
    }
    sock.reply(command, {});
  });

  try {
    const res = await engine.sendTurn(tab, { prompt: "Hello prompt", timeoutMs: 5_000 }, store, new AbortController().signal);
    assert.equal(res.text, "DOM fallback answer");
    assert.equal(res.nativeUrl, "https://gemini.google.com/app/domthread");

    // Now test AbortSignal triggers best-effort stop
    hangStream = true;
    submitted = false;
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 30);
    await assert.rejects(
      () => engine.sendTurn(tab, { prompt: "Long task", timeoutMs: 5_000 }, store, controller.signal),
      (err) => err?.kind === "cancelled",
    );
    assert.equal(stopClicked, true);
  } finally {
    client.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

function protoVarint(fieldNum, value) {
  const bytes = [(fieldNum << 3) | 0];
  let v = value;
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  bytes.push(v);
  return Buffer.from(bytes);
}

function protoBytes(fieldNum, data) {
  const buf = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  const header = [(fieldNum << 3) | 2];
  let len = buf.length;
  while (len >= 0x80) {
    header.push((len & 0x7f) | 0x80);
    len >>>= 7;
  }
  header.push(len);
  return Buffer.concat([Buffer.from(header), buf]);
}

function makeProcessSessionFrame(text) {
  const cand = Buffer.concat([
    protoBytes(1, "rc_img1"),
    protoBytes(2, protoBytes(1, text)),
  ]);
  const payload = Buffer.concat([
    protoBytes(5, cand),
    protoBytes(43, "4 Neon"),
  ]);
  const envelope = protoBytes(
    2,
    Buffer.concat([
      protoVarint(1, 5),
      protoBytes(7, protoBytes(1, protoBytes(4, protoBytes(4, payload)))),
    ]),
  );
  return `100\n[[5,[${JSON.stringify(envelope.toString("base64"))}]]]\n`;
}

test("CdpGeminiEngine waits past processSession complete for async DOM image, strips placeholder, and backfills nativeUrl", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lychee-img-async-"));
  const store = new LocalStore(dir);
  const engine = new CdpGeminiEngine({ pollIntervalMs: 5, settlePolls: 1, imageSettleTimeoutMs: 500 });
  let submitted = false;
  let pollsAfterSubmit = 0;
  let locationChecksAfterImage = 0;
  let fetchedUrl = "";

  const { client, tab } = await createMockTab((command, sock) => {
    if (command.method === "Network.getCookies") {
      sock.reply(command, { cookies: [{ name: "__Secure-1PSID" }] });
      return;
    }
    if (command.method === "Runtime.evaluate") {
      const expr = command.params?.expression ?? "";
      if (expr.startsWith("({ url:")) {
        const url = pollsAfterSubmit >= 3 && locationChecksAfterImage++ >= 1
          ? "https://gemini.google.com/app/imgthread777"
          : "https://gemini.google.com/app";
        sock.reply(command, { result: { value: { url } } });
      } else if (expr.includes("captchaEl") && !expr.includes("responseCount")) {
        sock.reply(command, {
          result: {
            value: {
              url: "https://gemini.google.com/app",
              title: "Gemini",
              bodyText: "",
              hasComposer: true,
              hasSignInLink: false,
              captchaDom: "",
            },
          },
        });
      } else if (expr.includes("create image")) {
        sock.reply(command, { result: { value: { found: true, active: true } } });
      } else if (expr.includes("composer_missing")) {
        submitted = true;
        sock.reply(command, { result: { value: { ok: true } } });
        const body = makeProcessSessionFrame("http://googleusercontent.com/image_generation_content/0_1065");
        queueMicrotask(() => {
          sock.frame({
            sessionId: "sess-1",
            method: "Runtime.bindingCalled",
            params: {
              name: "__lycheeGeminiReport",
              payload: JSON.stringify({ type: "chunk", status: 200, body }),
            },
          });
        });
      } else if (expr.includes("credentials: \"include\"") && expr.includes("toDataURL")) {
        fetchedUrl = expr;
        sock.reply(command, {
          result: {
            value: {
              ok: true,
              mimeType: "image/png",
              base64: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64"),
            },
          },
        });
      } else if (expr.includes("responseCount")) {
        if (submitted) pollsAfterSubmit++;
        const ready = pollsAfterSubmit >= 3;
        sock.reply(command, {
          result: {
            value: {
              url: "https://gemini.google.com/app",
              title: "Gemini",
              bodyText: "",
              hasComposer: true,
              hasSignInLink: false,
              captchaDom: "",
              isStreaming: false,
              responseCount: submitted ? 1 : 0,
              domText: "",
              domImages: ready ? [{ url: "blob:https://gemini.google.com/abc-123", alt: "AI generated" }] : [],
              quotaBanner: "",
            },
          },
        });
      } else {
        sock.reply(command, { result: { value: true } });
      }
      return;
    }
    sock.reply(command, {});
  });

  try {
    const res = await engine.sendTurn(tab, {
      prompt: "Generate a blue circle",
      options: { image: true },
      timeoutMs: 5_000,
    }, store, new AbortController().signal);

    assert.ok(pollsAfterSubmit >= 3, "should continue polling after processSession complete until DOM image loads");
    assert.equal(res.text, "");
    assert.equal(res.images.length, 1);
    assert.equal(res.images[0].alt, "AI generated");
    assert.match(res.images[0].url, /^lizhi-asset:\/\/[a-f0-9]{64}\.png$/);
    assert.ok(res.images[0].path.endsWith(".png"));
    assert.ok(fetchedUrl.includes("blob:https://gemini.google.com/abc-123"));
    assert.equal(res.nativeUrl, "https://gemini.google.com/app/imgthread777");
  } finally {
    client.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("CdpGeminiEngine bounds imageSettleTimeoutMs for text refusal and fails cleanly on unresolved placeholder", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lychee-img-timeout-"));
  const store = new LocalStore(dir);
  const engine = new CdpGeminiEngine({ pollIntervalMs: 5, settlePolls: 1, imageSettleTimeoutMs: 40 });
  let frameText = "I cannot generate images of that topic.";
  let submitted = false;

  const { client, tab } = await createMockTab((command, sock) => {
    if (command.method === "Network.getCookies") {
      sock.reply(command, { cookies: [{ name: "SID" }] });
      return;
    }
    if (command.method === "Runtime.evaluate") {
      const expr = command.params?.expression ?? "";
      if (expr.startsWith("({ url:")) {
        sock.reply(command, { result: { value: { url: "https://gemini.google.com/app" } } });
      } else if (expr.includes("captchaEl") && !expr.includes("responseCount")) {
        sock.reply(command, {
          result: {
            value: {
              url: "https://gemini.google.com/app",
              title: "Gemini",
              bodyText: "",
              hasComposer: true,
              hasSignInLink: false,
              captchaDom: "",
            },
          },
        });
      } else if (expr.includes("create image")) {
        sock.reply(command, { result: { value: { found: true, active: true } } });
      } else if (expr.includes("composer_missing")) {
        submitted = true;
        sock.reply(command, { result: { value: { ok: true } } });
        const body = makeProcessSessionFrame(frameText);
        queueMicrotask(() => {
          sock.frame({
            sessionId: "sess-1",
            method: "Runtime.bindingCalled",
            params: {
              name: "__lycheeGeminiReport",
              payload: JSON.stringify({ type: "chunk", status: 200, body }),
            },
          });
        });
      } else if (expr.includes("responseCount")) {
        sock.reply(command, {
          result: {
            value: {
              url: "https://gemini.google.com/app/refusalthread",
              title: "Gemini",
              bodyText: "",
              hasComposer: true,
              hasSignInLink: false,
              captchaDom: "",
              isStreaming: false,
              responseCount: submitted ? 1 : 0,
              domText: "",
              domImages: [],
              quotaBanner: "",
            },
          },
        });
      } else {
        sock.reply(command, { result: { value: true } });
      }
      return;
    }
    sock.reply(command, {});
  });

  try {
    const refusal = await engine.sendTurn(tab, {
      prompt: "Restricted image",
      options: { image: true },
      timeoutMs: 5_000,
    }, store, new AbortController().signal);
    assert.equal(refusal.text, "I cannot generate images of that topic.");
    assert.equal(refusal.images.length, 0);

    // Pure placeholder with no image rendered before imageSettleTimeoutMs must throw protocol error
    submitted = false;
    frameText = "http://googleusercontent.com/image_generation_content/0_9999";
    await assert.rejects(
      () => engine.sendTurn(tab, {
        prompt: "Draw icon",
        options: { image: true },
        timeoutMs: 5_000,
      }, store, new AbortController().signal),
      (err) => err?.kind === "protocol" && /占位引用/.test(err.message),
    );
  } finally {
    client.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("CdpGeminiEngine falls back to bounded DOM image wait when network image URL fails CORS", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lychee-img-cors-"));
  const store = new LocalStore(dir);
  const engine = new CdpGeminiEngine({ pollIntervalMs: 5, settlePolls: 1, imageSettleTimeoutMs: 500 });
  let submitted = false;
  let pollsAfterSubmit = 0;

  const { client, tab } = await createMockTab((command, sock) => {
    if (command.method === "Network.getCookies") {
      sock.reply(command, { cookies: [{ name: "SID" }] });
      return;
    }
    if (command.method === "Runtime.evaluate") {
      const expr = command.params?.expression ?? "";
      if (expr.startsWith("({ url:")) {
        sock.reply(command, { result: { value: { url: "https://gemini.google.com/app" } } });
      } else if (expr.includes("captchaEl") && !expr.includes("responseCount")) {
        sock.reply(command, {
          result: {
            value: {
              url: "https://gemini.google.com/app",
              title: "Gemini",
              bodyText: "",
              hasComposer: true,
              hasSignInLink: false,
              captchaDom: "",
            },
          },
        });
      } else if (expr.includes("create image")) {
        sock.reply(command, { result: { value: { found: true, active: true } } });
      } else if (expr.includes("composer_missing")) {
        submitted = true;
        sock.reply(command, { result: { value: { ok: true } } });
        const cand = Buffer.concat([
          protoBytes(1, "rc_cors1"),
          protoBytes(2, protoBytes(1, "Here is your star:\nhttp://googleusercontent.com/image_generation_content/0_42")),
          protoBytes(12, protoBytes(1, "https://lh3.googleusercontent.com/gg/cors-blocked.png")),
        ]);
        const payload = Buffer.concat([protoBytes(5, cand), protoBytes(43, "4 Neon")]);
        const envelope = protoBytes(
          2,
          Buffer.concat([
            protoVarint(1, 5),
            protoBytes(7, protoBytes(1, protoBytes(4, protoBytes(4, payload)))),
          ]),
        );
        const body = `100\n[[5,[${JSON.stringify(envelope.toString("base64"))}]]]\n`;
        queueMicrotask(() => {
          sock.frame({
            sessionId: "sess-1",
            method: "Runtime.bindingCalled",
            params: {
              name: "__lycheeGeminiReport",
              payload: JSON.stringify({ type: "chunk", status: 200, body }),
            },
          });
        });
      } else if (expr.includes("credentials: \"include\"")) {
        if (expr.includes("cors-blocked.png")) {
          sock.reply(command, { result: { value: { ok: false } } });
        } else {
          sock.reply(command, {
            result: {
              value: {
                ok: true,
                mimeType: "image/png",
                base64: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64"),
              },
            },
          });
        }
      } else if (expr.includes("responseCount")) {
        if (submitted) pollsAfterSubmit++;
        sock.reply(command, {
          result: {
            value: {
              url: "https://gemini.google.com/app/corsthread88",
              title: "Gemini",
              bodyText: "",
              hasComposer: true,
              hasSignInLink: false,
              captchaDom: "",
              isStreaming: false,
              responseCount: submitted ? 1 : 0,
              domText: "",
              domImages: pollsAfterSubmit >= 3
                ? [{ url: "blob:https://gemini.google.com/late-blob", alt: "AI generated" }]
                : [],
              quotaBanner: "",
            },
          },
        });
      } else {
        sock.reply(command, { result: { value: true } });
      }
      return;
    }
    sock.reply(command, {});
  });

  try {
    const res = await engine.sendTurn(tab, {
      prompt: "Draw a star",
      options: { image: true },
      timeoutMs: 5_000,
    }, store, new AbortController().signal);

    assert.equal(res.text, "Here is your star:");
    assert.equal(res.images.length, 1);
    assert.match(res.images[0].url, /^lizhi-asset:\/\/[a-f0-9]{64}\.png$/);
    assert.equal(res.nativeUrl, "https://gemini.google.com/app/corsthread88");
  } finally {
    client.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("ISS-009: multi-turn sendTurn ignores prior-turn domImages until responseCount > baselineCount", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lychee-iss009-"));
  const store = new LocalStore(dir);
  const engine = new CdpGeminiEngine({ pollIntervalMs: 5, settlePolls: 1, imageSettleTimeoutMs: 500 });
  let submitted = false;
  let pollsAfterSubmit = 0;
  let capturedFetchScript = "";

  const { client, tab } = await createMockTab((command, sock) => {
    if (command.method === "Network.getCookies") {
      sock.reply(command, { cookies: [{ name: "SID" }] });
      return;
    }
    if (command.method === "Runtime.evaluate") {
      const expr = command.params?.expression ?? "";
      if (expr.startsWith("({ url:")) {
        sock.reply(command, { result: { value: { url: "https://gemini.google.com/app/multiturn1" } } });
      } else if (expr.includes("captchaEl") && !expr.includes("responseCount")) {
        sock.reply(command, {
          result: {
            value: {
              url: "https://gemini.google.com/app/multiturn1",
              title: "Gemini",
              bodyText: "",
              hasComposer: true,
              hasSignInLink: false,
              captchaDom: "",
            },
          },
        });
      } else if (expr.includes("create image")) {
        sock.reply(command, { result: { value: { found: true, active: true } } });
      } else if (expr.includes("composer_missing")) {
        submitted = true;
        sock.reply(command, { result: { value: { ok: true } } });
      } else if (expr.includes("credentials: \"include\"") && expr.includes("toDataURL")) {
        capturedFetchScript = expr;
        sock.reply(command, {
          result: {
            value: {
              ok: true,
              mimeType: "image/webp",
              base64: Buffer.from("RIFFxxxxWEBPVP8 ").toString("base64"),
            },
          },
        });
      } else if (expr.includes("responseCount")) {
        if (submitted) pollsAfterSubmit++;
        const mounted = submitted && pollsAfterSubmit >= 3;
        sock.reply(command, {
          result: {
            value: {
              url: "https://gemini.google.com/app/multiturn1",
              title: "Gemini",
              bodyText: "",
              hasComposer: true,
              hasSignInLink: false,
              captchaDom: "",
              isStreaming: false,
              responseCount: mounted ? 2 : 1,
              domText: mounted ? "Turn 2 caption" : "Turn 1 caption",
              domImages: mounted
                ? [{ url: "blob:https://gemini.google.com/turn2-new-image", alt: "Turn 2" }]
                : [{ url: "blob:https://gemini.google.com/turn1-old-image", alt: "Turn 1" }],
              quotaBanner: "",
            },
          },
        });
      } else {
        sock.reply(command, { result: { value: true } });
      }
      return;
    }
    sock.reply(command, {});
  });

  try {
    const res = await engine.sendTurn(tab, {
      prompt: "Draw a second icon",
      nativeUrl: "https://gemini.google.com/app/multiturn1",
      options: { image: true },
      timeoutMs: 5_000,
    }, store, new AbortController().signal);

    assert.ok(pollsAfterSubmit >= 3, "must not short-circuit on turn-1 domImages before responseCount increments");
    assert.equal(res.images.length, 1);
    assert.equal(res.images[0].alt, "Turn 2");
    assert.match(res.images[0].url, /^lizhi-asset:\/\/[a-f0-9]{64}\.webp$/);
    assert.ok(capturedFetchScript.includes("turn2-new-image"));
    assert.equal(capturedFetchScript.includes("turn1-old-image"), false);
    // Optimization 1: fetchWithCookies runs before canvas fallback; canvas prefers webp -> jpeg -> png
    const fetchIdx = capturedFetchScript.indexOf("const fromFetch = await fetchWithCookies()");
    const canvasIdx = capturedFetchScript.indexOf("const fromCanvas = exportFromDomCanvas()");
    assert.ok(fetchIdx > 0 && canvasIdx > fetchIdx, "blob/http fetch should run before canvas fallback");
    assert.ok(capturedFetchScript.includes('["image/webp", 0.9], ["image/jpeg", 0.9], ["image/png", undefined]'));
  } finally {
    client.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("ISS-011: aborting during 8b CORS-fallback DOM image wait triggers bestEffortStop and throws cancelled", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lychee-iss011-"));
  const store = new LocalStore(dir);
  const engine = new CdpGeminiEngine({ pollIntervalMs: 10, settlePolls: 1, imageSettleTimeoutMs: 5_000 });
  let stopClicked = false;
  let submitted = false;
  let corsFailed = false;

  const { client, tab } = await createMockTab((command, sock) => {
    if (command.method === "Network.getCookies") {
      sock.reply(command, { cookies: [{ name: "SID" }] });
      return;
    }
    if (command.method === "Runtime.evaluate") {
      const expr = command.params?.expression ?? "";
      if (expr.includes("stop-button") && expr.includes("btn.click")) {
        stopClicked = true;
        sock.reply(command, { result: { value: true } });
      } else if (expr.startsWith("({ url:")) {
        sock.reply(command, { result: { value: { url: "https://gemini.google.com/app" } } });
      } else if (expr.includes("captchaEl") && !expr.includes("responseCount")) {
        sock.reply(command, {
          result: {
            value: {
              url: "https://gemini.google.com/app",
              title: "Gemini",
              bodyText: "",
              hasComposer: true,
              hasSignInLink: false,
              captchaDom: "",
            },
          },
        });
      } else if (expr.includes("create image")) {
        sock.reply(command, { result: { value: { found: true, active: true } } });
      } else if (expr.includes("composer_missing")) {
        submitted = true;
        sock.reply(command, { result: { value: { ok: true } } });
        const cand = Buffer.concat([
          protoBytes(1, "rc_abort8b"),
          protoBytes(2, protoBytes(1, "Caption:\nhttp://googleusercontent.com/image_generation_content/0_99")),
          protoBytes(12, protoBytes(1, "https://lh3.googleusercontent.com/gg/cors-fail-abort.png")),
        ]);
        const payload = Buffer.concat([protoBytes(5, cand), protoBytes(43, "4 Neon")]);
        const envelope = protoBytes(
          2,
          Buffer.concat([
            protoVarint(1, 5),
            protoBytes(7, protoBytes(1, protoBytes(4, protoBytes(4, payload)))),
          ]),
        );
        const body = `100\n[[5,[${JSON.stringify(envelope.toString("base64"))}]]]\n`;
        queueMicrotask(() => {
          sock.frame({
            sessionId: "sess-1",
            method: "Runtime.bindingCalled",
            params: {
              name: "__lycheeGeminiReport",
              payload: JSON.stringify({ type: "chunk", status: 200, body }),
            },
          });
        });
      } else if (expr.includes("credentials: \"include\"")) {
        corsFailed = true;
        sock.reply(command, { result: { value: { ok: false } } });
      } else if (expr.includes("responseCount")) {
        sock.reply(command, {
          result: {
            value: {
              url: "https://gemini.google.com/app",
              title: "Gemini",
              bodyText: "",
              hasComposer: true,
              hasSignInLink: false,
              captchaDom: "",
              isStreaming: false,
              responseCount: submitted ? 1 : 0,
              domText: "",
              domImages: [],
              quotaBanner: "",
            },
          },
        });
      } else {
        sock.reply(command, { result: { value: true } });
      }
      return;
    }
    sock.reply(command, {});
  });

  try {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 30);
    await assert.rejects(
      () => engine.sendTurn(tab, {
        prompt: "Draw icon",
        options: { image: true },
        timeoutMs: 5_000,
      }, store, controller.signal),
      (err) => err?.kind === "cancelled",
    );
    assert.equal(corsFailed, true);
    assert.equal(stopClicked, true);
  } finally {
    client.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("buildToggleScript covers Chinese/English image labels and applyModeOptions retries after brief render wait", async () => {
  const imageScript = buildToggleScript("image");
  for (const label of ["create image", "制作图片", "生成图片", "创建图片", "toolbox"]) {
    assert.equal(imageScript.includes(label), true, `expected toggle script to include ${label}`);
  }

  const dir = await mkdtemp(join(tmpdir(), "lychee-toggle-retry-"));
  const store = new LocalStore(dir);
  const engine = new CdpGeminiEngine({ pollIntervalMs: 10, settlePolls: 1 });
  let toggleAttempts = 0;
  let submitted = false;

  const { client, tab } = await createMockTab((command, sock) => {
    if (command.method === "Network.getCookies") {
      sock.reply(command, { cookies: [{ name: "SID" }] });
      return;
    }
    if (command.method === "Runtime.evaluate") {
      const expr = command.params?.expression ?? "";
      if (expr.startsWith("({ url:")) {
        sock.reply(command, { result: { value: { url: "https://gemini.google.com/app" } } });
      } else if (expr.includes("captchaEl") && !expr.includes("responseCount")) {
        sock.reply(command, {
          result: {
            value: {
              url: "https://gemini.google.com/app",
              title: "Gemini",
              bodyText: "",
              hasComposer: true,
              hasSignInLink: false,
              captchaDom: "",
            },
          },
        });
      } else if (expr.includes("create image")) {
        toggleAttempts++;
        sock.reply(command, {
          result: {
            value: toggleAttempts === 1
              ? { found: false, active: false }
              : { found: true, active: true },
          },
        });
      } else if (expr.includes("composer_missing")) {
        submitted = true;
        sock.reply(command, { result: { value: { ok: true, method: "button" } } });
      } else if (expr.includes("responseCount")) {
        sock.reply(command, {
          result: {
            value: {
              url: submitted ? "https://gemini.google.com/app/imgretry1" : "https://gemini.google.com/app",
              title: "Gemini",
              bodyText: "",
              hasComposer: true,
              hasSignInLink: false,
              captchaDom: "",
              isStreaming: false,
              responseCount: submitted ? 1 : 0,
              domText: submitted ? "Rendered image ready." : "",
              domImages: submitted ? [{ url: "data:image/png;base64,AQIDBA==", alt: "ok" }] : [],
              quotaBanner: "",
            },
          },
        });
      } else {
        sock.reply(command, { result: { value: true } });
      }
      return;
    }
    sock.reply(command, {});
  });

  try {
    const result = await engine.sendTurn(tab, {
      prompt: "Draw star",
      options: { image: true },
      timeoutMs: 5_000,
    }, store, new AbortController().signal);
    assert.equal(toggleAttempts, 2);
    assert.equal(result.images.length, 1);
  } finally {
    client.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("CdpGeminiEngine does not exit early on stage=5 while isStreaming=true (direct prompt image gen without image:true)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lychee-direct-img-"));
  const store = new LocalStore(dir);
  const engine = new CdpGeminiEngine({ pollIntervalMs: 5, settlePolls: 1, imageSettleTimeoutMs: 500 });
  let submitted = false;
  let pollsAfterSubmit = 0;
  const fetchedUrls = [];

  const { client, tab } = await createMockTab((command, sock) => {
    if (command.method === "Network.getCookies") {
      sock.reply(command, { cookies: [{ name: "__Secure-1PSID" }] });
      return;
    }
    if (command.method === "Runtime.evaluate") {
      const expr = command.params?.expression ?? "";
      if (expr.startsWith("({ url:")) {
        sock.reply(command, { result: { value: { url: "https://gemini.google.com/app" } } });
      } else if (expr.includes("captchaEl") && !expr.includes("responseCount")) {
        sock.reply(command, {
          result: {
            value: {
              url: "https://gemini.google.com/app",
              title: "Google Gemini",
              bodyText: "",
              hasComposer: true,
              hasToolsTrigger: true,
              hasSignInLink: false,
              captchaDom: "",
            },
          },
        });
      } else if (expr.includes("composer_missing")) {
        submitted = true;
        sock.reply(command, { result: { value: { ok: true, method: "gem-host" } } });
        // Early stage=5 complete frame emitted while Nano Banana 3 is still streaming
        const earlyEnvelope = protoBytes(
          2,
          Buffer.concat([
            protoVarint(1, 5),
            protoBytes(7, protoBytes(1, protoBytes(4, protoBytes(4, protoBytes(43, "4 Neon"))))),
          ]),
        );
        const earlyBody = `100\n[[5,[${JSON.stringify(earlyEnvelope.toString("base64"))}]]]\n`;
        queueMicrotask(() => {
          sock.frame({
            sessionId: "sess-1",
            method: "Runtime.bindingCalled",
            params: {
              name: "__lycheeGeminiReport",
              payload: JSON.stringify({ type: "chunk", status: 200, body: earlyBody }),
            },
          });
        });
      } else if (expr.includes("credentials: \"include\"")) {
        const match = /const targetUrl = ("[^"]+")/.exec(expr);
        const url = match ? JSON.parse(match[1]) : "";
        fetchedUrls.push(url);
        sock.reply(command, {
          result: {
            value: url.startsWith("blob:")
              ? { ok: true, mimeType: "image/webp", base64: Buffer.from([0x52, 0x49, 0x46, 0x46]).toString("base64") }
              : { ok: false },
          },
        });
      } else if (expr.includes("responseCount")) {
        if (submitted) pollsAfterSubmit++;
        if (pollsAfterSubmit === 3) {
          // Final Nano Banana 3 frame with XML placeholder + gg-dl URL
          const cand = Buffer.concat([
            protoBytes(1, "rc_nb3"),
            protoBytes(2, protoBytes(1, '<Image alt="leaf" src="image_generation_content/814734341408907849"/>\n\n<StyleElicitation />')),
            protoBytes(12, protoBytes(1, "https://lh3.googleusercontent.com/gg-dl/mock-cors-blocked")),
          ]);
          const payload = Buffer.concat([protoBytes(5, cand), protoBytes(43, "Nano Banana 3")]);
          const finalEnvelope = protoBytes(
            2,
            Buffer.concat([
              protoVarint(1, 5),
              protoBytes(7, protoBytes(1, protoBytes(4, protoBytes(4, payload)))),
            ]),
          );
          const finalBody = `200\n[[11,[${JSON.stringify(finalEnvelope.toString("base64"))}]]]\n`;
          sock.frame({
            sessionId: "sess-1",
            method: "Runtime.bindingCalled",
            params: {
              name: "__lycheeGeminiReport",
              payload: JSON.stringify({ type: "chunk", status: 200, body: finalBody }),
            },
          });
        }
        const finished = pollsAfterSubmit >= 4;
        sock.reply(command, {
          result: {
            value: {
              url: submitted ? "https://gemini.google.com/app/directimg1" : "https://gemini.google.com/app",
              title: "Google Gemini",
              bodyText: "",
              hasComposer: true,
              hasSignInLink: false,
              captchaDom: "",
              isStreaming: !finished,
              responseCount: submitted ? 1 : 0,
              domText: !submitted ? "" : (finished ? "Gemini said" : "Generating a minimalist green leaf icon\nGemini said"),
              domImages: finished ? [{ url: "blob:https://gemini.google.com/leaf-blob-1", alt: "AI generated" }] : [],
              quotaBanner: "",
            },
          },
        });
      } else {
        sock.reply(command, { result: { value: true } });
      }
      return;
    }
    sock.reply(command, {});
  });

  try {
    const res = await engine.sendTurn(tab, {
      prompt: "请画一张极简绿色叶子图标",
      timeoutMs: 5_000,
    }, store, new AbortController().signal);
    assert.equal(res.text, "");
    assert.equal(res.images.length, 1);
    assert.equal(res.nativeUrl, "https://gemini.google.com/app/directimg1");
    // Should prefer DOM blob: image and skip redundant CORS-blocked gg-dl network fetch
    assert.deepEqual(fetchedUrls, ["blob:https://gemini.google.com/leaf-blob-1"]);
  } finally {
    client.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("buildToggleScript('image') recognizes /image route, Deselect Images chip, and delayed hydration trigger", async () => {
  const makeEl = (props = {}) => ({
    innerText: props.innerText ?? "",
    attrs: props.attrs ?? {},
    classes: new Set(props.classes ?? []),
    getAttribute(name) { return this.attrs[name] ?? null; },
    classList: { contains: (c) => (props.classes ?? []).includes(c) },
    closest: () => null,
    click: props.click ?? (() => {}),
    dispatchEvent: () => {},
  });

  // 1. Already on /image route
  const routeResult = await vm.runInNewContext(buildToggleScript("image"), {
    location: { pathname: "/image" },
    document: { querySelector: () => null, querySelectorAll: () => [], contains: () => false },
    setTimeout,
    MouseEvent: class {},
  });
  assert.deepEqual({ ...routeResult }, { found: true, active: true });

  // 2. Deselect Images chip already active on /app/<id>
  const chipResult = await vm.runInNewContext(buildToggleScript("image"), {
    location: { pathname: "/app/abc123" },
    document: {
      querySelector: (sel) => (sel.includes("Deselect Image") ? makeEl() : null),
      querySelectorAll: () => [],
      contains: () => false,
    },
    setTimeout,
    MouseEvent: class {},
  });
  assert.deepEqual({ ...chipResult }, { found: true, active: true });

  // 3. Delayed hydration trigger + second click opens overlay with Create image
  let triggerQueries = 0;
  let triggerClicks = 0;
  let menuClicked = false;
  const menuItem = makeEl({
    innerText: "Create image",
    attrs: { role: "menuitemcheckbox" },
    click: () => { menuClicked = true; },
  });
  const triggerBtn = makeEl({
    attrs: { "aria-label": "Upload & tools" },
    click: () => { triggerClicks++; },
  });
  const overlay = {
    querySelector: (sel) => (triggerClicks >= 2 && sel.includes("gem-menu-item") ? menuItem : null),
    querySelectorAll: () => (triggerClicks >= 2 ? [menuItem] : []),
  };
  const delayedResult = await vm.runInNewContext(buildToggleScript("image"), {
    location: { pathname: "/app" },
    document: {
      querySelector: (sel) => (sel === ".cdk-overlay-container" ? overlay : null),
      querySelectorAll: (sel) => {
        if (sel === "button") {
          triggerQueries++;
          return triggerQueries >= 2 ? [triggerBtn] : [];
        }
        return [];
      },
      contains: () => false,
    },
    setTimeout: (fn) => setTimeout(fn, 1),
    MouseEvent: class {},
  });
  assert.deepEqual({ ...delayedResult }, { found: true, active: true });
  assert.equal(triggerClicks, 2);
  assert.equal(menuClicked, true);
});

test("buildToggleScript('image') does not deselect quoted Chinese chip or click Nano Banana in conversation history", async () => {
  const makeEl = (props = {}) => ({
    innerText: props.innerText ?? "",
    attrs: props.attrs ?? {},
    getAttribute(name) { return this.attrs[name] ?? null; },
    classList: { contains: (c) => (props.classes ?? []).includes(c) },
    closest: props.closest ?? (() => null),
    click: props.click ?? (() => {}),
    dispatchEvent: () => {},
  });

  // 1. Quoted Chinese deselect chip in input-area-v2 must be recognized as active without clicking
  let deselectClicked = false;
  const quotedChip = makeEl({
    innerText: "制作图片",
    attrs: { "aria-label": "取消选择“制作图片”" },
    click: () => { deselectClicked = true; },
  });
  const chipRes = await vm.runInNewContext(buildToggleScript("image"), {
    location: { pathname: "/app/conv1" },
    document: {
      querySelector: () => null,
      querySelectorAll: (sel) => (sel.includes("input-area-v2") ? [quotedChip] : [quotedChip]),
      contains: () => false,
    },
    setTimeout: (fn) => setTimeout(fn, 1),
    MouseEvent: class {},
  });
  assert.deepEqual({ ...chipRes }, { found: true, active: true });
  assert.equal(deselectClicked, false);

  // 2. Conversation history button mentioning Nano Banana must not be clicked or falsely reported active
  let historyClicked = false;
  const historyBtn = makeEl({
    innerText: "Created with Nano Banana 3",
    closest: (sel) => (sel.includes("model-response") ? {} : null),
    click: () => { historyClicked = true; },
  });
  const historyRes = await vm.runInNewContext(buildToggleScript("image"), {
    location: { pathname: "/app/conv2" },
    document: {
      querySelector: () => null,
      querySelectorAll: (sel) => (sel.includes("input-area-v2") ? [] : (sel === "button" ? [] : [historyBtn])),
      contains: () => false,
    },
    setTimeout: (fn) => setTimeout(fn, 1),
    MouseEvent: class {},
  });
  assert.deepEqual({ ...historyRes }, { found: false, active: false });
  assert.equal(historyClicked, false);

  // 3. Nano Banana menu item inside opened overlay IS matched and clicked
  let overlayItemClicked = false;
  const overlayItem = makeEl({
    innerText: "Nano Banana",
    attrs: { role: "menuitem" },
    click: () => { overlayItemClicked = true; },
  });
  let triggerClicked = false;
  const triggerBtn = makeEl({
    attrs: { "aria-label": "Upload & tools" },
    click: () => { triggerClicked = true; },
  });
  const overlay = {
    querySelector: () => (triggerClicked ? overlayItem : null),
    querySelectorAll: () => (triggerClicked ? [overlayItem] : []),
  };
  const overlayRes = await vm.runInNewContext(buildToggleScript("image"), {
    location: { pathname: "/app" },
    document: {
      querySelector: (sel) => (sel === ".cdk-overlay-container" ? overlay : null),
      querySelectorAll: (sel) => (sel === "button" ? [triggerBtn] : []),
      contains: () => false,
    },
    setTimeout: (fn) => setTimeout(fn, 1),
    MouseEvent: class {},
  });
  assert.deepEqual({ ...overlayRes }, { found: true, active: true });
  assert.equal(overlayItemClicked, true);
});

test("sendTurn resets imageWaitStartedAt when isStreaming flickers false -> true (>imageSettleTimeoutMs) -> false", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lychee-gemini-flicker-"));
  const store = new LocalStore(dir);
  const engine = new CdpGeminiEngine({ pollIntervalMs: 12, settlePolls: 1, imageSettleTimeoutMs: 50 });

  let submitted = false;
  let pollsAfterSubmit = 0;

  const { client, tab } = await createMockTab((command, sock) => {
    if (command.method === "Network.getCookies") {
      sock.reply(command, { cookies: [{ name: "__Secure-1PSID", value: "ok" }] });
      return;
    }
    if (command.method === "Runtime.evaluate") {
      const expr = String(command.params?.expression ?? "");
      if (expr.startsWith("({ url:")) {
        sock.reply(command, { result: { value: { url: "https://gemini.google.com/app" } } });
      } else if (expr.includes("captchaEl") && !expr.includes("responseCount")) {
        sock.reply(command, {
          result: {
            value: {
              url: "https://gemini.google.com/app",
              title: "Google Gemini",
              bodyText: "",
              hasComposer: true,
              hasToolsTrigger: true,
              hasSignInLink: false,
              captchaDom: "",
            },
          },
        });
      } else if (expr.includes("composer_missing")) {
        submitted = true;
        sock.reply(command, { result: { value: { ok: true, method: "gem-host" } } });
      } else if (expr.includes("credentials: \"include\"")) {
        sock.reply(command, {
          result: {
            value: { ok: true, mimeType: "image/webp", base64: Buffer.from([0x52, 0x49, 0x46, 0x46]).toString("base64") },
          },
        });
      } else if (expr.includes("responseCount")) {
        if (submitted) pollsAfterSubmit++;
        // Poll 1: brief false (starts imageWaitStartedAt)
        // Polls 2..7: true for > 60ms (> imageSettleTimeoutMs=50)
        // Poll 8: false without image yet (must NOT time out immediately)
        // Poll 9: false with rendered blob image
        const isStreaming = submitted && pollsAfterSubmit >= 2 && pollsAfterSubmit <= 7;
        const hasBlob = submitted && pollsAfterSubmit >= 9;
        sock.reply(command, {
          result: {
            value: {
              url: "https://gemini.google.com/app/flicker1",
              title: "Google Gemini",
              bodyText: "",
              hasComposer: true,
              hasSignInLink: false,
              captchaDom: "",
              isStreaming,
              responseCount: submitted ? 1 : 0,
              domText: submitted ? '<Image alt="cat" src="image_generation_content/123"/>' : "",
              domImages: hasBlob ? [{ url: "blob:https://gemini.google.com/flicker-img", alt: "cat" }] : [],
              quotaBanner: "",
            },
          },
        });
      } else {
        sock.reply(command, { result: { value: true } });
      }
      return;
    }
    sock.reply(command, {});
  });

  try {
    const res = await engine.sendTurn(tab, {
      prompt: "画一只猫",
      timeoutMs: 5_000,
    }, store, new AbortController().signal);
    assert.equal(res.images.length, 1);
    assert.ok(pollsAfterSubmit >= 9);
  } finally {
    client.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("ensureConversationPage skips 2.1s tools hydration wait on captcha/login page with hidden textarea", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lychee-gemini-captcha-fast-"));
  const store = new LocalStore(dir);
  const engine = new CdpGeminiEngine({ pollIntervalMs: 50, settlePolls: 1, imageSettleTimeoutMs: 50 });

  let probeCount = 0;

  const { client, tab } = await createMockTab((command, sock) => {
    if (command.method === "Network.getCookies") {
      sock.reply(command, { cookies: [{ name: "__Secure-1PSID", value: "ok" }] });
      return;
    }
    if (command.method === "Runtime.evaluate") {
      const expr = String(command.params?.expression ?? "");
      if (expr.startsWith("({ url:")) {
        sock.reply(command, { result: { value: { url: "about:blank" } } });
      } else if (expr.includes("captchaEl") && !expr.includes("responseCount")) {
        probeCount++;
        sock.reply(command, {
          result: {
            value: {
              url: "https://www.google.com/sorry/index",
              title: "Sorry...",
              bodyText: "unusual traffic from your computer",
              hasComposer: true,
              hasToolsTrigger: false,
              hasSignInLink: false,
              captchaDom: "iframe[src*='recaptcha']",
            },
          },
        });
      } else {
        sock.reply(command, { result: { value: true } });
      }
      return;
    }
    sock.reply(command, {});
  });

  const startedAt = Date.now();
  try {
    await assert.rejects(
      () => engine.sendTurn(tab, { prompt: "hi", timeoutMs: 5_000 }, store, new AbortController().signal),
      (err) => err?.profileReason === "captcha",
    );
    const elapsedMs = Date.now() - startedAt;
    assert.ok(elapsedMs < 1_000, `expected fast captcha fail without 2.1s hydration wait, got ${elapsedMs}ms`);
    // 1 probe in ensureConversationPage + 1 probe in checkPageHealth (no 6x hydrateStep probes)
    assert.equal(probeCount, 2);
  } finally {
    client.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});
