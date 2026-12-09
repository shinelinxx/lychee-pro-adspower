import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import vm from "node:vm";
import { CdpClient } from "../server/adspower/cdp.ts";
import { attachReadyScript, buildSubmitScript, buildToggleScript, CdpGeminiEngine, GeminiProfileError, isValidSidebarConversationHref, pageProbeScript, pollStateScript } from "../server/adspower/geminiEngine.ts";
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
        if (expr.includes("chipGroup") && expr.includes("uploading")) {
          sock.reply(command, {
            result: {
              value: {
                chipCount: setFilesCalls.length,
                chipGroup: setFilesCalls.length > 0 ? "container" : "none",
                chipSelector: setFilesCalls.length > 0 ? "uploader-file-preview" : "",
                groupCounts: { container: setFilesCalls.length, removeButton: 0, composerOnly: 0 },
                hasChip: setFilesCalls.length > 0,
                uploading: false,
                sendReady: true,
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

test("attachReadyScript counts distinct uploader-file-preview containers instead of triple-counting nested nodes", () => {
  const chip1 = { tag: "UPLOADER-FILE-PREVIEW" };
  const chip2 = { tag: "UPLOADER-FILE-PREVIEW" };
  const nestedImg1 = { tag: "IMG" };
  const nestedImg2 = { tag: "IMG" };
  const removeBtn1 = { tag: "BUTTON" };
  const removeBtn2 = { tag: "BUTTON" };

  const composer = {
    querySelector: () => null,
    querySelectorAll(sel) {
      if (sel === "uploader-file-preview") return [chip1, chip2];
      if (sel.includes("file-preview")) return [{ tag: "DIV" }, { tag: "DIV" }];
      if (sel.includes("Remove file")) return [removeBtn1, removeBtn2];
      if (sel === 'img[src^="blob:"]') return [nestedImg1, nestedImg2];
      return [];
    },
  };
  const document = {
    querySelector(sel) {
      if (sel.includes("input-area-v2")) return composer;
      return null;
    },
    querySelectorAll: () => [],
  };

  const result = vm.runInNewContext(attachReadyScript, { document });
  assert.equal(result.chipCount, 2);
  assert.equal(result.hasChip, true);
  assert.equal(result.uploading, false);
});

test("attachFiles waits for all 4 expected chips + !uploading, supports non-multiple sequential fallback, and errors on upload timeout", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lychee-multi-attach-"));
  const store = new LocalStore(dir);

  try {
    // Case A: 4 files on multiple=true input must wait until chipCount reaches 4 and uploading becomes false
    const engine = new CdpGeminiEngine({
      pollIntervalMs: 5,
      settlePolls: 1,
      attachReadyTimeoutMs: 1_500,
      attachFallbackDelayMs: 40,
      attachSettleDelayMs: 0,
    });
    const setFilesCalls = [];
    let attachPolls = 0;
    let submittedAtAttachPoll = 0;
    const states = [
      { chipCount: 1, hasChip: true, uploading: false, sendReady: true },
      { chipCount: 2, hasChip: true, uploading: true, sendReady: true },
      { chipCount: 4, hasChip: true, uploading: true, sendReady: true },
      { chipCount: 4, hasChip: true, uploading: false, sendReady: true },
    ];
    let submitted = false;

    const { client: c1, tab: t1 } = await createMockTab((command, sock) => {
      if (command.method === "Network.getCookies") return sock.reply(command, { cookies: [{ name: "SID" }] });
      if (command.method === "DOM.getDocument") return sock.reply(command, { root: { nodeId: 1 } });
      if (command.method === "DOM.querySelectorAll") return sock.reply(command, { nodeIds: [42, 43] });
      if (command.method === "DOM.getAttributes") {
        const attrs = command.params?.nodeId === 42
          ? ["type", "file", "multiple", "", "accept", ".txt,.pdf"]
          : ["type", "file", "multiple", "", "accept", "image/*"];
        return sock.reply(command, { attributes: attrs });
      }
      if (command.method === "DOM.setFileInputFiles") {
        setFilesCalls.push(command.params);
        return sock.reply(command, {});
      }
      if (command.method === "Runtime.evaluate") {
        const expr = String(command.params?.expression ?? "");
        if (expr.startsWith("({ url:")) return sock.reply(command, { result: { value: { url: "https://gemini.google.com/app" } } });
        if (expr.includes("captchaEl") && !expr.includes("responseCount")) {
          return sock.reply(command, { result: { value: { url: "https://gemini.google.com/app", title: "Gemini", bodyText: "", hasComposer: true, hasSignInLink: false, captchaDom: "" } } });
        }
        if (expr.includes("chipCount") && expr.includes("uploading")) {
          if (setFilesCalls.length === 0) {
            return sock.reply(command, { result: { value: { chipCount: 0, hasChip: false, uploading: false, sendReady: true } } });
          }
          const idx = Math.min(attachPolls++, states.length - 1);
          return sock.reply(command, { result: { value: states[idx] } });
        }
        if (expr.includes("composer_missing")) {
          submitted = true;
          submittedAtAttachPoll = attachPolls;
          return sock.reply(command, { result: { value: { ok: true, method: "gem-host" } } });
        }
        if (expr.includes("responseCount")) {
          return sock.reply(command, {
            result: {
              value: {
                url: submitted ? "https://gemini.google.com/image/imgthread99" : "https://gemini.google.com/image",
                title: "Gemini",
                bodyText: "",
                hasComposer: true,
                hasSignInLink: false,
                captchaDom: "",
                isStreaming: false,
                responseCount: submitted ? 1 : 0,
                domText: submitted ? "4 images merged" : "",
                domImages: [],
                quotaBanner: "",
                composerTextLen: submitted ? 0 : 12,
              },
            },
          });
        }
        return sock.reply(command, { result: { value: true } });
      }
      sock.reply(command, {});
    });

    try {
      const res = await engine.sendTurn(
        t1,
        {
          prompt: "Merge 4 JPGs",
          attachments: ["/tmp/1.jpg", "/tmp/2.jpg", "/tmp/3.jpg", "/tmp/4.jpg"],
          timeoutMs: 5_000,
        },
        store,
        new AbortController().signal,
      );
      assert.equal(res.text, "4 images merged");
      assert.equal(res.nativeUrl, "https://gemini.google.com/app/imgthread99");
      assert.equal(setFilesCalls.length, 4, "multi-file uploads mount sequentially (1 file per call)");
      assert.deepEqual(
        setFilesCalls.map((c) => c.files),
        [["/tmp/1.jpg"], ["/tmp/2.jpg"], ["/tmp/3.jpg"], ["/tmp/4.jpg"]],
      );
      assert.ok(submittedAtAttachPoll >= 4, "must wait for all 4 chips and uploading=false before submitting");
    } finally {
      c1.dispose();
    }

    // Case B: Non-multiple input mounts files sequentially one by one
    const seqCalls = [];
    let seqChips = 0;
    let seqSubmitted = false;
    const { client: c2, tab: t2 } = await createMockTab((command, sock) => {
      if (command.method === "Network.getCookies") return sock.reply(command, { cookies: [{ name: "SID" }] });
      if (command.method === "DOM.getDocument") return sock.reply(command, { root: { nodeId: 1 } });
      if (command.method === "DOM.querySelectorAll") return sock.reply(command, { nodeIds: [50] });
      if (command.method === "DOM.getAttributes") return sock.reply(command, { attributes: ["type", "file", "accept", "image/*"] });
      if (command.method === "DOM.setFileInputFiles") {
        seqCalls.push(command.params.files);
        seqChips += command.params.files.length;
        return sock.reply(command, {});
      }
      if (command.method === "Runtime.evaluate") {
        const expr = String(command.params?.expression ?? "");
        if (expr.startsWith("({ url:")) return sock.reply(command, { result: { value: { url: "https://gemini.google.com/app" } } });
        if (expr.includes("captchaEl") && !expr.includes("responseCount")) {
          return sock.reply(command, { result: { value: { url: "https://gemini.google.com/app", title: "Gemini", bodyText: "", hasComposer: true, hasSignInLink: false, captchaDom: "" } } });
        }
        if (expr.includes("chipCount") && expr.includes("uploading")) {
          return sock.reply(command, { result: { value: { chipCount: seqChips, hasChip: seqChips > 0, uploading: false, sendReady: true } } });
        }
        if (expr.includes("composer_missing")) {
          seqSubmitted = true;
          return sock.reply(command, { result: { value: { ok: true, method: "gem-host" } } });
        }
        if (expr.includes("responseCount")) {
          return sock.reply(command, {
            result: {
              value: {
                url: "https://gemini.google.com/app",
                title: "Gemini",
                bodyText: "",
                hasComposer: true,
                hasSignInLink: false,
                captchaDom: "",
                isStreaming: false,
                responseCount: seqSubmitted ? 1 : 0,
                domText: seqSubmitted ? "seq ok" : "",
                domImages: [],
                quotaBanner: "",
                composerTextLen: seqSubmitted ? 0 : 10,
              },
            },
          });
        }
        return sock.reply(command, { result: { value: true } });
      }
      sock.reply(command, {});
    });

    try {
      const res = await engine.sendTurn(
        t2,
        { prompt: "Sequential", attachments: ["/tmp/a.jpg", "/tmp/b.jpg"], timeoutMs: 5_000 },
        store,
        new AbortController().signal,
      );
      assert.equal(res.text, "seq ok");
      assert.deepEqual(seqCalls, [["/tmp/a.jpg"], ["/tmp/b.jpg"]]);
    } finally {
      c2.dispose();
    }

    // Case C: Still uploading at attachReadyTimeoutMs throws clear timeout error instead of silent bypass
    const timeoutEngine = new CdpGeminiEngine({
      pollIntervalMs: 5,
      settlePolls: 1,
      attachReadyTimeoutMs: 35,
      attachFallbackDelayMs: 10,
      attachSettleDelayMs: 0,
    });
    const { client: c3, tab: t3 } = await createMockTab((command, sock) => {
      if (command.method === "Network.getCookies") return sock.reply(command, { cookies: [{ name: "SID" }] });
      if (command.method === "DOM.getDocument") return sock.reply(command, { root: { nodeId: 1 } });
      if (command.method === "DOM.querySelectorAll") return sock.reply(command, { nodeIds: [42] });
      if (command.method === "DOM.getAttributes") return sock.reply(command, { attributes: ["type", "file", "multiple", ""] });
      if (command.method === "DOM.setFileInputFiles") return sock.reply(command, {});
      if (command.method === "Runtime.evaluate") {
        const expr = String(command.params?.expression ?? "");
        if (expr.startsWith("({ url:")) return sock.reply(command, { result: { value: { url: "https://gemini.google.com/app" } } });
        if (expr.includes("captchaEl") && !expr.includes("responseCount")) {
          return sock.reply(command, { result: { value: { url: "https://gemini.google.com/app", title: "Gemini", bodyText: "", hasComposer: true, hasSignInLink: false, captchaDom: "" } } });
        }
        if (expr.includes("chipCount") && expr.includes("uploading")) {
          return sock.reply(command, { result: { value: { chipCount: 2, hasChip: true, uploading: true, sendReady: false } } });
        }
        return sock.reply(command, { result: { value: true } });
      }
      sock.reply(command, {});
    });

    try {
      await assert.rejects(
        () => timeoutEngine.sendTurn(t3, { prompt: "Slow upload", attachments: ["/tmp/1.jpg", "/tmp/2.jpg"], timeoutMs: 5_000 }, store, new AbortController().signal),
        (err) => err?.kind === "timeout" && /附件上传超时/.test(err.message),
      );
    } finally {
      c3.dispose();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("buildSubmitScript never fires fake Enter when upload is active or send button is disabled", async () => {
  async function runSubmit({ uploading = false, sendBtnDisabled = false, hasSendControl = true, clearUploadAfterAttempt = -1 }) {
    let enterCount = 0;
    let clicked = 0;
    let checks = 0;
    const editor = {
      tagName: "DIV",
      textContent: "",
      innerText: "",
      focus() {},
      dispatchEvent(ev) {
        if (ev?.type === "keydown" && ev?.key === "Enter") enterCount++;
      },
    };
    const sendBtn = hasSendControl
      ? {
          hasAttribute: (attr) => attr === "disabled" && sendBtnDisabled,
          getAttribute: (attr) => (attr === "aria-disabled" ? (sendBtnDisabled ? "true" : "false") : null),
          click() {
            clicked++;
          },
        }
      : null;
    const composer = {
      querySelector(sel) {
        if (sel.includes("progressbar")) {
          checks++;
          if (clearUploadAfterAttempt >= 0 && checks > clearUploadAfterAttempt) return null;
          return uploading ? { tag: "MAT-PROGRESS-SPINNER" } : null;
        }
        return null;
      },
    };
    const document = {
      execCommand(_cmd, _ui, val) {
        if (val) {
          editor.textContent = val;
          editor.innerText = val;
        }
        return true;
      },
      querySelector(sel) {
        if (sel.includes("contenteditable")) return editor;
        if (sel.includes("input-area-v2")) return composer;
        if (sel.includes("uploader-file-preview")) return null;
        if (sel === "gem-icon-button.send-button") return null;
        if (sel.includes("Send")) return sendBtn;
        return null;
      },
    };
    const script = buildSubmitScript("hello", { maxWaitAttempts: 3, waitStepMs: 1 });
    const result = await vm.runInNewContext(script, {
      document,
      setTimeout,
      InputEvent: class { constructor(type) { this.type = type; } },
      Event: class { constructor(type) { this.type = type; } },
      KeyboardEvent: class { constructor(type, init) { this.type = type; Object.assign(this, init); } },
    });
    return { result: { ...result }, enterCount, clicked };
  }

  // 1. Uploading stays active -> fails with upload_in_progress, ZERO fake Enter
  const stillUploading = await runSubmit({ uploading: true, sendBtnDisabled: false });
  assert.deepEqual(stillUploading.result, { ok: false, reason: "upload_in_progress" });
  assert.equal(stillUploading.enterCount, 0);
  assert.equal(stillUploading.clicked, 0);

  // 2. Send button exists but stays disabled -> fails with send_button_disabled, ZERO fake Enter
  const disabledBtn = await runSubmit({ uploading: false, sendBtnDisabled: true });
  assert.deepEqual(disabledBtn.result, { ok: false, reason: "send_button_disabled" });
  assert.equal(disabledBtn.enterCount, 0);
  assert.equal(disabledBtn.clicked, 0);

  // 3. Uploading clears on 2nd check -> clicks send button cleanly
  const uploadClears = await runSubmit({ uploading: true, sendBtnDisabled: false, clearUploadAfterAttempt: 1 });
  assert.deepEqual(uploadClears.result, { ok: true, method: "button" });
  assert.equal(uploadClears.clicked, 1);
  assert.equal(uploadClears.enterCount, 0);

  // 4. Only when NO send control exists and not uploading -> Enter fallback allowed
  const noButton = await runSubmit({ uploading: false, hasSendControl: false });
  assert.deepEqual(noButton.result, { ok: true, method: "enter" });
  assert.equal(noButton.enterCount, 1);
});

test("sendTurn verifies dispatched signal, retries on silent drop, and fails fast instead of hanging until timeoutMs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lychee-dispatch-"));
  const store = new LocalStore(dir);

  try {
    // Case A: First click is silently ignored, retry succeeds and dispatches
    let submitCalls = 0;
    const engine = new CdpGeminiEngine({
      pollIntervalMs: 5,
      settlePolls: 1,
      dispatchConfirmTimeoutMs: 25,
      maxSubmitRetries: 2,
    });
    const { client: c1, tab: t1 } = await createMockTab((command, sock) => {
      if (command.method === "Network.getCookies") return sock.reply(command, { cookies: [{ name: "SID" }] });
      if (command.method === "Runtime.evaluate") {
        const expr = String(command.params?.expression ?? "");
        if (expr.startsWith("({ url:")) return sock.reply(command, { result: { value: { url: "https://gemini.google.com/image" } } });
        if (expr.includes("captchaEl") && !expr.includes("responseCount")) {
          return sock.reply(command, { result: { value: { url: "https://gemini.google.com/image", title: "Gemini", bodyText: "", hasComposer: true, hasSignInLink: false, captchaDom: "" } } });
        }
        if (expr.includes("composer_missing")) {
          submitCalls++;
          return sock.reply(command, { result: { value: { ok: true, method: submitCalls === 1 ? "gem-host" : "button" } } });
        }
        if (expr.includes("responseCount")) {
          const accepted = submitCalls >= 2;
          return sock.reply(command, {
            result: {
              value: {
                url: "https://gemini.google.com/image",
                title: "Gemini",
                bodyText: "",
                hasComposer: true,
                hasSignInLink: false,
                captchaDom: "",
                isStreaming: false,
                responseCount: accepted ? 1 : 0,
                domText: accepted ? "retry dispatched ok" : "",
                domImages: [],
                quotaBanner: "",
                composerTextLen: accepted ? 0 : 18,
              },
            },
          });
        }
        return sock.reply(command, { result: { value: true } });
      }
      sock.reply(command, {});
    });

    try {
      const res = await engine.sendTurn(t1, { prompt: "Retry dispatch", timeoutMs: 5_000 }, store, new AbortController().signal);
      assert.equal(res.text, "retry dispatched ok");
      assert.equal(submitCalls, 2);
    } finally {
      c1.dispose();
    }

    // Case B: All retries silently ignored -> fails fast well before 10s timeoutMs
    let failSubmitCalls = 0;
    const { client: c2, tab: t2 } = await createMockTab((command, sock) => {
      if (command.method === "Network.getCookies") return sock.reply(command, { cookies: [{ name: "SID" }] });
      if (command.method === "Runtime.evaluate") {
        const expr = String(command.params?.expression ?? "");
        if (expr.startsWith("({ url:")) return sock.reply(command, { result: { value: { url: "https://gemini.google.com/image" } } });
        if (expr.includes("captchaEl") && !expr.includes("responseCount")) {
          return sock.reply(command, { result: { value: { url: "https://gemini.google.com/image", title: "Gemini", bodyText: "", hasComposer: true, hasSignInLink: false, captchaDom: "" } } });
        }
        if (expr.includes("composer_missing")) {
          failSubmitCalls++;
          return sock.reply(command, { result: { value: { ok: true, method: "gem-host" } } });
        }
        if (expr.includes("responseCount")) {
          return sock.reply(command, {
            result: {
              value: {
                url: "https://gemini.google.com/image",
                title: "Gemini",
                bodyText: "",
                hasComposer: true,
                hasSignInLink: false,
                captchaDom: "",
                isStreaming: false,
                responseCount: 0,
                domText: "",
                domImages: [],
                quotaBanner: "",
                composerTextLen: 18,
              },
            },
          });
        }
        return sock.reply(command, { result: { value: true } });
      }
      sock.reply(command, {});
    });

    const startedAt = Date.now();
    try {
      await assert.rejects(
        () => engine.sendTurn(t2, { prompt: "Never dispatched", timeoutMs: 10_000 }, store, new AbortController().signal),
        (err) => err?.kind === "protocol" && /未能成功提交/.test(err.message),
      );
      assert.equal(failSubmitCalls, 3);
      assert.ok(Date.now() - startedAt < 1_000, "must fail fast instead of hanging until 10s timeoutMs");
    } finally {
      c2.dispose();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("attachFiles waits for delayed input[type=file] hydration on image:false without failing prematurely", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lychee-delayed-input-"));
  const store = new LocalStore(dir);
  const engine = new CdpGeminiEngine({
    pollIntervalMs: 50,
    settlePolls: 1,
    attachReadyTimeoutMs: 1_500,
    attachFallbackDelayMs: 100,
    attachSettleDelayMs: 0,
    dispatchConfirmTimeoutMs: 100,
  });

  let queryAllCalls = 0;
  let setFilesCalled = 0;
  let submitted = false;

  const { client, tab } = await createMockTab((command, sock) => {
    if (command.method === "Network.getCookies") return sock.reply(command, { cookies: [{ name: "SID" }] });
    if (command.method === "DOM.getDocument") return sock.reply(command, { root: { nodeId: 1 } });
    if (command.method === "DOM.querySelectorAll") {
      queryAllCalls++;
      // Simulate delayed Angular hydration: first 2 queries see 0 file inputs, 3rd query sees mounted input
      return sock.reply(command, { nodeIds: queryAllCalls >= 3 ? [77] : [] });
    }
    if (command.method === "DOM.querySelector") return sock.reply(command, { nodeId: 0 });
    if (command.method === "DOM.getAttributes") return sock.reply(command, { attributes: ["type", "file", "multiple", ""] });
    if (command.method === "DOM.setFileInputFiles") {
      setFilesCalled++;
      return sock.reply(command, {});
    }
    if (command.method === "Runtime.evaluate") {
      const expr = String(command.params?.expression ?? "");
      if (expr.startsWith("({ url:")) return sock.reply(command, { result: { value: { url: "https://gemini.google.com/app", hasStaleAttachments: false } } });
      if (expr.includes("captchaEl") && !expr.includes("responseCount")) {
        return sock.reply(command, { result: { value: { url: "https://gemini.google.com/app", title: "Gemini", bodyText: "", hasComposer: true, hasSignInLink: false, captchaDom: "" } } });
      }
      if (expr.includes("chipCount") && expr.includes("uploading")) {
        return sock.reply(command, {
          result: { value: { chipCount: setFilesCalled > 0 ? 3 : 0, hasChip: setFilesCalled > 0, uploading: false, sendReady: true } },
        });
      }
      if (expr.includes("composer_missing")) {
        submitted = true;
        return sock.reply(command, { result: { value: { ok: true, method: "gem-host" } } });
      }
      if (expr.includes("responseCount")) {
        return sock.reply(command, {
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
              domText: submitted ? "3 files analyzed" : "",
              domImages: [],
              quotaBanner: "",
              composerTextLen: submitted ? 0 : 12,
            },
          },
        });
      }
      return sock.reply(command, { result: { value: true } });
    }
    sock.reply(command, {});
  });

  try {
    const res = await engine.sendTurn(
      tab,
      { prompt: "Analyze 3 files", attachments: ["/tmp/1.jpg", "/tmp/2.jpg", "/tmp/3.jpg"], timeoutMs: 10_000 },
      store,
      new AbortController().signal,
    );
    assert.equal(res.text, "3 files analyzed");
    assert.equal(queryAllCalls, 5, "3 hydration queries + 2 refreshes for sequential files #2 and #3");
    assert.equal(setFilesCalled, 3, "3 files mounted sequentially");
  } finally {
    client.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("ISS-017: attachReadyScript & attachFiles align baseline per selector group (no 60s stall or duplicate upload) and honor alternateImageInput.multiple", async () => {
  // 1. VM check: baseline mat-chip -> 4 uploader-file-preview switches chipGroup cleanly
  const makeComposer = (previewsCount, hasMatChip) => ({
    querySelector: (sel) => (sel.includes("progressbar") ? null : null),
    querySelectorAll: (sel) => {
      if (sel === "uploader-file-preview") return Array.from({ length: previewsCount }, () => ({}));
      if (sel === "mat-chip") return hasMatChip ? [{}] : [];
      return [];
    },
  });
  const runAttachReady = (composer) => vm.runInNewContext(attachReadyScript, {
    document: {
      querySelector: (sel) => (sel.includes("input-area-v2") ? composer : null),
      querySelectorAll: () => [],
    },
  });
  const baseRes = runAttachReady(makeComposer(0, true));
  assert.equal(baseRes.chipGroup, "composerOnly");
  assert.equal(baseRes.chipCount, 1);
  assert.equal(baseRes.groupCounts.container, 0);
  assert.equal(baseRes.groupCounts.composerOnly, 1);

  const afterRes = runAttachReady(makeComposer(4, true));
  assert.equal(afterRes.chipGroup, "container");
  assert.equal(afterRes.chipCount, 4);
  assert.equal(afterRes.groupCounts.container, 4);

  const dir = await mkdtemp(join(tmpdir(), "lychee-iss017-"));
  const store = new LocalStore(dir);
  try {
    // 2. 4 images + baseline mat-chip must match immediately without stalling attachReadyTimeoutMs
    const engine4 = new CdpGeminiEngine({
      pollIntervalMs: 10,
      settlePolls: 1,
      attachReadyTimeoutMs: 600,
      attachFallbackDelayMs: 40,
      attachSettleDelayMs: 0,
      dispatchConfirmTimeoutMs: 60,
    });
    const setFiles4 = [];
    let submitted4 = false;
    const { client: c4, tab: t4 } = await createMockTab((command, sock) => {
      if (command.method === "Network.getCookies") return sock.reply(command, { cookies: [{ name: "SID" }] });
      if (command.method === "DOM.getDocument") return sock.reply(command, { root: { nodeId: 1 } });
      if (command.method === "DOM.querySelectorAll") return sock.reply(command, { nodeIds: [41, 42] });
      if (command.method === "DOM.getAttributes") {
        const nid = command.params?.nodeId;
        return sock.reply(command, {
          attributes: nid === 41 ? ["type", "file", "multiple", ""] : ["type", "file", "accept", "image/*", "multiple", ""],
        });
      }
      if (command.method === "DOM.setFileInputFiles") {
        setFiles4.push({ nodeId: command.params.nodeId, files: command.params.files });
        return sock.reply(command, {});
      }
      if (command.method === "Runtime.evaluate") {
        const expr = String(command.params?.expression ?? "");
        if (expr.startsWith("({ url:")) return sock.reply(command, { result: { value: { url: "https://gemini.google.com/app", hasStaleAttachments: false } } });
        if (expr.includes("captchaEl") && !expr.includes("responseCount")) {
          return sock.reply(command, { result: { value: { url: "https://gemini.google.com/app", title: "Gemini", bodyText: "", hasComposer: true, hasSignInLink: false, captchaDom: "" } } });
        }
        if (expr.includes("chipGroup") && expr.includes("uploading")) {
          const mounted = setFiles4.length > 0;
          return sock.reply(command, {
            result: {
              value: mounted
                ? { chipCount: 4, chipGroup: "container", chipSelector: "uploader-file-preview", groupCounts: { container: 4, removeButton: 0, composerOnly: 1 }, hasChip: true, uploading: false, sendReady: true }
                : { chipCount: 1, chipGroup: "composerOnly", chipSelector: "mat-chip", groupCounts: { container: 0, removeButton: 0, composerOnly: 1 }, hasChip: true, uploading: false, sendReady: true },
            },
          });
        }
        if (expr.includes("composer_missing")) {
          submitted4 = true;
          return sock.reply(command, { result: { value: { ok: true, method: "button" } } });
        }
        if (expr.includes("responseCount")) {
          return sock.reply(command, {
            result: {
              value: {
                url: "https://gemini.google.com/app/ok4",
                title: "Gemini",
                bodyText: "",
                hasComposer: true,
                hasSignInLink: false,
                captchaDom: "",
                isStreaming: false,
                responseCount: submitted4 ? 1 : 0,
                domText: submitted4 ? "4 images ok" : "",
                domImages: [],
                quotaBanner: "",
                composerTextLen: submitted4 ? 0 : 10,
              },
            },
          });
        }
        return sock.reply(command, { result: { value: true } });
      }
      sock.reply(command, {});
    });
    const t4Start = Date.now();
    try {
      const res4 = await engine4.sendTurn(
        t4,
        { prompt: "4 pics", attachments: ["/tmp/1.jpg", "/tmp/2.jpg", "/tmp/3.jpg", "/tmp/4.jpg"], timeoutMs: 5_000 },
        store,
        new AbortController().signal,
      );
      assert.equal(res4.text, "4 images ok");
      assert.equal(setFiles4.length, 4, "4 images mount sequentially on primary input");
      assert.ok(setFiles4.every((call) => call.nodeId === 41 && call.files.length === 1));
      assert.ok(Date.now() - t4Start < 400, "must not stall full attachReadyTimeoutMs on group switch");
    } finally {
      c4.dispose();
    }

    // 3. 1 image + baseline mat-chip + alternateImageInput must NOT duplicate-upload onto alternateImageInput
    const setFiles1 = [];
    let submitted1 = false;
    const { client: c1, tab: t1 } = await createMockTab((command, sock) => {
      if (command.method === "Network.getCookies") return sock.reply(command, { cookies: [{ name: "SID" }] });
      if (command.method === "DOM.getDocument") return sock.reply(command, { root: { nodeId: 1 } });
      if (command.method === "DOM.querySelectorAll") return sock.reply(command, { nodeIds: [41, 42] });
      if (command.method === "DOM.getAttributes") {
        const nid = command.params?.nodeId;
        return sock.reply(command, {
          attributes: nid === 41 ? ["type", "file", "multiple", ""] : ["type", "file", "accept", "image/*"],
        });
      }
      if (command.method === "DOM.setFileInputFiles") {
        setFiles1.push({ nodeId: command.params.nodeId, files: command.params.files });
        return sock.reply(command, {});
      }
      if (command.method === "Runtime.evaluate") {
        const expr = String(command.params?.expression ?? "");
        if (expr.startsWith("({ url:")) return sock.reply(command, { result: { value: { url: "https://gemini.google.com/app", hasStaleAttachments: false } } });
        if (expr.includes("captchaEl") && !expr.includes("responseCount")) {
          return sock.reply(command, { result: { value: { url: "https://gemini.google.com/app", title: "Gemini", bodyText: "", hasComposer: true, hasSignInLink: false, captchaDom: "" } } });
        }
        if (expr.includes("chipGroup") && expr.includes("uploading")) {
          const mounted = setFiles1.length > 0;
          return sock.reply(command, {
            result: {
              value: mounted
                ? { chipCount: 1, chipGroup: "container", chipSelector: "uploader-file-preview", groupCounts: { container: 1, removeButton: 0, composerOnly: 1 }, hasChip: true, uploading: false, sendReady: true }
                : { chipCount: 1, chipGroup: "composerOnly", chipSelector: "mat-chip", groupCounts: { container: 0, removeButton: 0, composerOnly: 1 }, hasChip: true, uploading: false, sendReady: true },
            },
          });
        }
        if (expr.includes("composer_missing")) {
          submitted1 = true;
          return sock.reply(command, { result: { value: { ok: true, method: "button" } } });
        }
        if (expr.includes("responseCount")) {
          return sock.reply(command, {
            result: {
              value: {
                url: "https://gemini.google.com/app/ok1",
                title: "Gemini",
                bodyText: "",
                hasComposer: true,
                hasSignInLink: false,
                captchaDom: "",
                isStreaming: false,
                responseCount: submitted1 ? 1 : 0,
                domText: submitted1 ? "1 image ok" : "",
                domImages: [],
                quotaBanner: "",
                composerTextLen: submitted1 ? 0 : 10,
              },
            },
          });
        }
        return sock.reply(command, { result: { value: true } });
      }
      sock.reply(command, {});
    });
    try {
      const res1 = await engine4.sendTurn(
        t1,
        { prompt: "1 pic", attachments: ["/tmp/single.jpg"], timeoutMs: 5_000 },
        store,
        new AbortController().signal,
      );
      assert.equal(res1.text, "1 image ok");
      assert.deepEqual(setFiles1, [{ nodeId: 41, files: ["/tmp/single.jpg"] }]);
    } finally {
      c1.dispose();
    }

    // 4. Non-multiple alternateImageInput fallback re-queries fresh nodeId and mounts sequentially (1 file/call)
    const setFilesAlt = [];
    let queryCount = 0;
    let altMounted = 0;
    let submittedAlt = false;
    const { client: cAlt, tab: tAlt } = await createMockTab((command, sock) => {
      if (command.method === "Network.getCookies") return sock.reply(command, { cookies: [{ name: "SID" }] });
      if (command.method === "DOM.getDocument") return sock.reply(command, { root: { nodeId: 1 } });
      if (command.method === "DOM.querySelectorAll") {
        queryCount++;
        return sock.reply(command, { nodeIds: queryCount === 1 ? [51, 52] : [51, 99] });
      }
      if (command.method === "DOM.getAttributes") {
        const nid = command.params?.nodeId;
        if (nid === 51) return sock.reply(command, { attributes: ["type", "file", "multiple", ""] });
        // alternate image input has NO `multiple` attribute
        return sock.reply(command, { attributes: ["type", "file", "accept", "image/*"] });
      }
      if (command.method === "DOM.setFileInputFiles") {
        setFilesAlt.push({ nodeId: command.params.nodeId, files: command.params.files });
        if (command.params.nodeId === 99) altMounted += command.params.files.length;
        return sock.reply(command, {});
      }
      if (command.method === "Runtime.evaluate") {
        const expr = String(command.params?.expression ?? "");
        if (expr.startsWith("({ url:")) return sock.reply(command, { result: { value: { url: "https://gemini.google.com/app", hasStaleAttachments: false } } });
        if (expr.includes("captchaEl") && !expr.includes("responseCount")) {
          return sock.reply(command, { result: { value: { url: "https://gemini.google.com/app", title: "Gemini", bodyText: "", hasComposer: true, hasSignInLink: false, captchaDom: "" } } });
        }
        if (expr.includes("chipGroup") && expr.includes("uploading")) {
          return sock.reply(command, {
            result: {
              value: {
                chipCount: altMounted,
                chipGroup: altMounted > 0 ? "container" : "none",
                chipSelector: altMounted > 0 ? "uploader-file-preview" : "",
                groupCounts: { container: altMounted, removeButton: 0, composerOnly: 0 },
                hasChip: altMounted > 0,
                uploading: false,
                sendReady: true,
              },
            },
          });
        }
        if (expr.includes("composer_missing")) {
          submittedAlt = true;
          return sock.reply(command, { result: { value: { ok: true, method: "button" } } });
        }
        if (expr.includes("responseCount")) {
          return sock.reply(command, {
            result: {
              value: {
                url: "https://gemini.google.com/app/ok-alt",
                title: "Gemini",
                bodyText: "",
                hasComposer: true,
                hasSignInLink: false,
                captchaDom: "",
                isStreaming: false,
                responseCount: submittedAlt ? 1 : 0,
                domText: submittedAlt ? "alt sequential ok" : "",
                domImages: [],
                quotaBanner: "",
                composerTextLen: submittedAlt ? 0 : 10,
              },
            },
          });
        }
        return sock.reply(command, { result: { value: true } });
      }
      sock.reply(command, {});
    });
    try {
      const resAlt = await engine4.sendTurn(
        tAlt,
        { prompt: "2 pics", attachments: ["/tmp/a.jpg", "/tmp/b.jpg"], timeoutMs: 5_000 },
        store,
        new AbortController().signal,
      );
      assert.equal(resAlt.text, "alt sequential ok");
      assert.deepEqual(setFilesAlt, [
        { nodeId: 51, files: ["/tmp/a.jpg"] },
        { nodeId: 99, files: ["/tmp/a.jpg"] },
        { nodeId: 99, files: ["/tmp/b.jpg"] },
      ]);
    } finally {
      cAlt.dispose();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ISS-018: buildSubmitScript forbids sendHost bypass on disabled sendBtn, pollStateScript handles textarea/missing composer, and sendTurn passes >20s CDP timeout & preserves late dispatch", async () => {
  // 1. buildSubmitScript must NOT click sendHost while inner sendBtn is disabled
  let hostClicks = 0;
  let btnClicks = 0;
  let pollTicks = 0;
  const editor = { tagName: "DIV", focus() {}, textContent: "", innerText: "", dispatchEvent() {} };
  const sendHost = { hasAttribute: () => false, getAttribute: () => null, click: () => { hostClicks++; } };
  const sendBtn = {
    get disabled() { return pollTicks < 3; },
    hasAttribute: (name) => name === "disabled" && pollTicks < 3,
    getAttribute: () => null,
    click: () => { btnClicks++; },
  };
  const submitRes = await vm.runInNewContext(
    buildSubmitScript("hello", { fillEditor: false, preferButton: true, maxWaitAttempts: 5, waitStepMs: 1 }),
    {
      document: {
        querySelector: (sel) => {
          if (sel.includes("rich-textarea")) return editor;
          if (sel === "gem-icon-button.send-button") {
            pollTicks++;
            return sendHost;
          }
          if (sel.includes("button.send-button")) return sendBtn;
          return null;
        },
        querySelectorAll: () => [],
      },
      setTimeout: (fn) => setTimeout(fn, 1),
      Event: class {},
      InputEvent: class {},
      KeyboardEvent: class {},
    },
  );
  assert.deepEqual({ ...submitRes }, { ok: true, method: "button" });
  assert.equal(hostClicks, 0);
  assert.equal(btnClicks, 1);
  assert.ok(pollTicks >= 3);

  // 2. pollStateScript reads <textarea>.value and returns undefined when composer is missing
  const textareaPoll = vm.runInNewContext(pollStateScript, {
    location: { href: "https://gemini.google.com/app" },
    document: {
      title: "Gemini",
      body: { innerText: "" },
      querySelector: (sel) => (sel.includes("rich-textarea") ? { tagName: "TEXTAREA", value: "draft text", innerText: "", textContent: "" } : null),
      querySelectorAll: () => [],
    },
  });
  assert.equal(textareaPoll.composerTextLen, "draft text".length);

  const missingComposerPoll = vm.runInNewContext(pollStateScript, {
    location: { href: "https://gemini.google.com/app" },
    document: {
      title: "Gemini",
      body: { innerText: "" },
      querySelector: () => null,
      querySelectorAll: () => [],
    },
  });
  assert.equal(missingComposerPoll.composerTextLen, undefined);

  // 3. sendTurn passes timeoutMs >= 25_000 for hasAttachments submit & preserves late-dispatched reply
  const dir = await mkdtemp(join(tmpdir(), "lychee-iss018-"));
  const store = new LocalStore(dir);
  const engine = new CdpGeminiEngine({
    pollIntervalMs: 10,
    settlePolls: 1,
    attachReadyTimeoutMs: 500,
    attachFallbackDelayMs: 40,
    attachSettleDelayMs: 0,
    dispatchConfirmTimeoutMs: 25,
    maxSubmitRetries: 2,
  });

  const evalTimeouts = [];
  let submitCalls = 0;
  let lateDispatched = false;
  let boundSocket;

  const { client, tab, socket } = await createMockTab((command, sock) => {
    boundSocket = sock;
    if (command.method === "Network.getCookies") return sock.reply(command, { cookies: [{ name: "SID" }] });
    if (command.method === "DOM.getDocument") return sock.reply(command, { root: { nodeId: 1 } });
    if (command.method === "DOM.querySelectorAll") return sock.reply(command, { nodeIds: [41] });
    if (command.method === "DOM.getAttributes") return sock.reply(command, { attributes: ["type", "file", "multiple", ""] });
    if (command.method === "DOM.setFileInputFiles") return sock.reply(command, {});
    if (command.method === "Runtime.evaluate") {
      const expr = String(command.params?.expression ?? "");
      if (expr.startsWith("({ url:")) return sock.reply(command, { result: { value: { url: "https://gemini.google.com/app", hasStaleAttachments: false } } });
      if (expr.includes("captchaEl") && !expr.includes("responseCount")) {
        return sock.reply(command, { result: { value: { url: "https://gemini.google.com/app", title: "Gemini", bodyText: "", hasComposer: true, hasSignInLink: false, captchaDom: "" } } });
      }
      if (expr.includes("chipGroup") && expr.includes("uploading")) {
        return sock.reply(command, { result: { value: { chipCount: 1, chipGroup: "container", chipSelector: "uploader-file-preview", groupCounts: { container: 1, removeButton: 0, composerOnly: 0 }, hasChip: true, uploading: false, sendReady: true } } });
      }
      if (expr.includes("composer_missing")) {
        submitCalls++;
        if (submitCalls === 1) {
          return sock.reply(command, { result: { value: { ok: true, method: "gem-host" } } });
        }
        // Simulate late network dispatch arriving right as retry attempt hits send_button_disabled
        lateDispatched = true;
        const inner = JSON.stringify([null, ["c_late", "r_late"], null, null, [["rc_1", ["Late reply preserved"]]]]);
        const body = `)]}'\n\n99\n${JSON.stringify([["wrb.fr", null, inner]])}\n`;
        boundSocket.frame({
          sessionId: "sess-1",
          method: "Runtime.bindingCalled",
          params: {
            name: "__lycheeGeminiReport",
            payload: JSON.stringify({ type: "chunk", status: 200, body }),
          },
        });
        boundSocket.frame({
          sessionId: "sess-1",
          method: "Runtime.bindingCalled",
          params: {
            name: "__lycheeGeminiReport",
            payload: JSON.stringify({ type: "done", status: 200 }),
          },
        });
        return sock.reply(command, { result: { value: { ok: false, reason: "send_button_disabled" } } });
      }
      if (expr.includes("responseCount")) {
        return sock.reply(command, {
          result: {
            value: {
              url: "https://gemini.google.com/app/c_late",
              title: "Gemini",
              bodyText: "",
              hasComposer: true,
              hasSignInLink: false,
              captchaDom: "",
              isStreaming: false,
              responseCount: lateDispatched ? 1 : 0,
              domText: lateDispatched ? "Late reply preserved" : "",
              domImages: [],
              quotaBanner: "",
              composerTextLen: lateDispatched ? 0 : 12,
            },
          },
        });
      }
      return sock.reply(command, { result: { value: true } });
    }
    sock.reply(command, {});
  });

  // Spy on tab.send to capture timeoutMs passed for buildSubmitScript
  const origSend = tab.send.bind(tab);
  tab.send = (method, params, options) => {
    if (method === "Runtime.evaluate" && String(params?.expression ?? "").includes("composer_missing")) {
      evalTimeouts.push(options?.timeoutMs);
    }
    return origSend(method, params, options);
  };

  try {
    const res = await engine.sendTurn(
      tab,
      { prompt: "late test", attachments: ["/tmp/one.jpg"], timeoutMs: 5_000 },
      store,
      new AbortController().signal,
    );
    assert.equal(res.text, "Late reply preserved");
    assert.ok(evalTimeouts.length >= 1 && evalTimeouts[0] >= 25_000, `expected submit timeoutMs >= 25000, got ${evalTimeouts[0]}`);
  } finally {
    client.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("ISS-020: sendTurn maps deadline expiry during attachFiles to timeout and ensureConversationPage waits for stale attachments to clear", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lychee-iss020-"));
  const store = new LocalStore(dir);
  try {
    // 1. Deadline expiring during attachFiles must throw LycheeError("timeout"), not "cancelled"
    const engineTimeout = new CdpGeminiEngine({
      pollIntervalMs: 10,
      settlePolls: 1,
      attachReadyTimeoutMs: 5_000,
      attachFallbackDelayMs: 5_000,
      attachSettleDelayMs: 0,
    });
    const { client: c1, tab: t1 } = await createMockTab((command, sock) => {
      if (command.method === "Network.getCookies") return sock.reply(command, { cookies: [{ name: "SID" }] });
      if (command.method === "DOM.getDocument") return sock.reply(command, { root: { nodeId: 1 } });
      if (command.method === "DOM.querySelectorAll") return sock.reply(command, { nodeIds: [41] });
      if (command.method === "DOM.getAttributes") return sock.reply(command, { attributes: ["type", "file", "multiple", ""] });
      if (command.method === "DOM.setFileInputFiles") return sock.reply(command, {});
      if (command.method === "Runtime.evaluate") {
        const expr = String(command.params?.expression ?? "");
        if (expr.startsWith("({ url:")) return sock.reply(command, { result: { value: { url: "https://gemini.google.com/app", hasStaleAttachments: false } } });
        if (expr.includes("captchaEl") && !expr.includes("responseCount")) {
          return sock.reply(command, { result: { value: { url: "https://gemini.google.com/app", title: "Gemini", bodyText: "", hasComposer: true, hasSignInLink: false, captchaDom: "" } } });
        }
        if (expr.includes("chipGroup") && expr.includes("uploading")) {
          return sock.reply(command, { result: { value: { chipCount: 0, chipGroup: "none", chipSelector: "", groupCounts: { container: 0, removeButton: 0, composerOnly: 0 }, hasChip: false, uploading: true, sendReady: false } } });
        }
        return sock.reply(command, { result: { value: true } });
      }
      sock.reply(command, {});
    });
    try {
      await assert.rejects(
        () => engineTimeout.sendTurn(t1, { prompt: "slow attach", attachments: ["/tmp/big.jpg"], timeoutMs: 60 }, store, new AbortController().signal),
        (err) => err?.kind === "timeout",
      );
    } finally {
      c1.dispose();
    }

    // 2. ensureConversationPage refreshing /app for hasStaleAttachments waits until probe reports !hasStaleAttachments
    const engineStale = new CdpGeminiEngine({ pollIntervalMs: 10, settlePolls: 1, dispatchConfirmTimeoutMs: 50 });
    let navCount = 0;
    let pageProbeCalls = 0;
    let submitted = false;
    const { client: c2, tab: t2 } = await createMockTab((command, sock) => {
      if (command.method === "Network.getCookies") return sock.reply(command, { cookies: [{ name: "SID" }] });
      if (command.method === "Page.navigate") {
        navCount++;
        return sock.reply(command, {});
      }
      if (command.method === "Runtime.evaluate") {
        const expr = String(command.params?.expression ?? "");
        if (expr.startsWith("({ url:")) {
          return sock.reply(command, { result: { value: { url: "https://gemini.google.com/app", hasStaleAttachments: true } } });
        }
        if (expr.includes("hasToolsTrigger")) {
          pageProbeCalls++;
          // First probe after Page.navigate still sees old dirty DOM; second probe sees clean page
          return sock.reply(command, {
            result: {
              value: {
                url: "https://gemini.google.com/app",
                title: "Gemini",
                bodyText: "",
                hasComposer: true,
                hasToolsTrigger: true,
                hasStaleAttachments: pageProbeCalls === 1,
                hasSignInLink: false,
                captchaDom: "",
              },
            },
          });
        }
        if (expr.includes("composer_missing")) {
          submitted = true;
          return sock.reply(command, { result: { value: { ok: true, method: "button" } } });
        }
        if (expr.includes("responseCount")) {
          return sock.reply(command, {
            result: {
              value: {
                url: "https://gemini.google.com/app/clean",
                title: "Gemini",
                bodyText: "",
                hasComposer: true,
                hasSignInLink: false,
                captchaDom: "",
                isStreaming: false,
                responseCount: submitted ? 1 : 0,
                domText: submitted ? "clean page ok" : "",
                domImages: [],
                quotaBanner: "",
                composerTextLen: submitted ? 0 : 8,
              },
            },
          });
        }
        return sock.reply(command, { result: { value: true } });
      }
      sock.reply(command, {});
    });
    try {
      const res = await engineStale.sendTurn(t2, { prompt: "fresh", timeoutMs: 5_000 }, store, new AbortController().signal);
      assert.equal(res.text, "clean page ok");
      assert.equal(navCount, 1);
      // 2 probes inside ensureConversationPage (1 dirty + 1 clean) + 1 probe in probeLogin
      assert.ok(pageProbeCalls >= 3, `expected >= 3 page probes (dirty then clean + login), got ${pageProbeCalls}`);
    } finally {
      c2.dispose();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("T-047: attachReadyScript ignores hidden spinners, sequential multi-file shares total timeout budget, refreshes nodeId, and throws GeminiProfileError(attachment_timeout)", async () => {
  // 1. Hidden / aria-hidden spinner inside composer must NOT trigger uploading=true
  const hiddenSpinner = {
    getAttribute: (name) => (name === "aria-hidden" ? "true" : null),
    _style: { display: "block", visibility: "visible", opacity: "1" },
  };
  const displayNoneSpinner = {
    getAttribute: () => null,
    _style: { display: "none", visibility: "visible", opacity: "1" },
  };
  const visibleSpinner = {
    getAttribute: () => null,
    _style: { display: "block", visibility: "visible", opacity: "1" },
  };
  const runHiddenCheck = (spinners) => vm.runInNewContext(attachReadyScript, {
    getComputedStyle: (el) => el._style,
    document: {
      querySelector: (sel) => {
        if (sel.includes("input-area-v2")) {
          return {
            querySelectorAll: (s) => {
              if (s.includes("mat-progress-spinner")) return spinners;
              if (s === "uploader-file-preview") return [{ id: 1 }];
              return [];
            },
          };
        }
        return null;
      },
      querySelectorAll: () => [],
    },
  });
  const resHidden = runHiddenCheck([hiddenSpinner, displayNoneSpinner]);
  assert.equal(resHidden.uploading, false, "hidden/aria-hidden spinners must not report uploading=true");
  assert.equal(resHidden.chipCount, 1);
  const resVisible = runHiddenCheck([hiddenSpinner, visibleSpinner]);
  assert.equal(resVisible.uploading, true, "visible spinner must report uploading=true");

  // 2. Multi-file sequential upload refreshes nodeId on re-render and shares single total attachReadyTimeoutMs budget
  const dir = await mkdtemp(join(tmpdir(), "lychee-t047-"));
  const store = new LocalStore(dir);
  try {
    const engine = new CdpGeminiEngine({
      pollIntervalMs: 5,
      settlePolls: 1,
      attachReadyTimeoutMs: 500,
      attachFallbackDelayMs: 40,
      attachSettleDelayMs: 0,
      dispatchConfirmTimeoutMs: 60,
    });
    const calls = [];
    let queryIdx = 0;
    let mounted = 0;
    let submitted = false;
    const { client: c1, tab: t1 } = await createMockTab((command, sock) => {
      if (command.method === "Network.getCookies") return sock.reply(command, { cookies: [{ name: "SID" }] });
      if (command.method === "DOM.getDocument") return sock.reply(command, { root: { nodeId: 1 } });
      if (command.method === "DOM.querySelectorAll") {
        queryIdx++;
        // Simulate Angular re-rendering the primary file input with a new nodeId after each upload
        return sock.reply(command, { nodeIds: [100 + queryIdx, 200 + queryIdx] });
      }
      if (command.method === "DOM.getAttributes") {
        const nid = command.params?.nodeId;
        return sock.reply(command, {
          attributes: nid < 200 ? ["type", "file", "multiple", ""] : ["type", "file", "multiple", "", "accept", "image/*"],
        });
      }
      if (command.method === "DOM.setFileInputFiles") {
        calls.push({ nodeId: command.params.nodeId, files: command.params.files });
        mounted += command.params.files.length;
        return sock.reply(command, {});
      }
      if (command.method === "Runtime.evaluate") {
        const expr = String(command.params?.expression ?? "");
        if (expr.startsWith("({ url:")) return sock.reply(command, { result: { value: { url: "https://gemini.google.com/app", hasStaleAttachments: false } } });
        if (expr.includes("captchaEl") && !expr.includes("responseCount")) {
          return sock.reply(command, { result: { value: { url: "https://gemini.google.com/app", title: "Gemini", bodyText: "", hasComposer: true, hasSignInLink: false, captchaDom: "" } } });
        }
        if (expr.includes("chipGroup") && expr.includes("uploading")) {
          return sock.reply(command, {
            result: {
              value: {
                chipCount: mounted,
                chipGroup: mounted > 0 ? "container" : "none",
                chipSelector: mounted > 0 ? "uploader-file-preview" : "",
                groupCounts: { container: mounted, removeButton: 0, composerOnly: 0 },
                hasChip: mounted > 0,
                uploading: false,
                sendReady: true,
              },
            },
          });
        }
        if (expr.includes("composer_missing")) {
          submitted = true;
          return sock.reply(command, { result: { value: { ok: true, method: "button" } } });
        }
        if (expr.includes("responseCount")) {
          return sock.reply(command, {
            result: {
              value: {
                url: "https://gemini.google.com/image/t047ok",
                title: "Gemini",
                bodyText: "",
                hasComposer: true,
                hasSignInLink: false,
                captchaDom: "",
                isStreaming: false,
                responseCount: submitted ? 1 : 0,
                domText: submitted ? "t047 sequential ok" : "",
                domImages: [],
                quotaBanner: "",
                composerTextLen: submitted ? 0 : 10,
              },
            },
          });
        }
        return sock.reply(command, { result: { value: true } });
      }
      sock.reply(command, {});
    });
    try {
      const res = await engine.sendTurn(
        t1,
        { prompt: "4 HD JPGs", attachments: ["/tmp/1.jpg", "/tmp/2.jpg", "/tmp/3.jpg", "/tmp/4.jpg"], timeoutMs: 5_000 },
        store,
        new AbortController().signal,
      );
      assert.equal(res.text, "t047 sequential ok");
      assert.deepEqual(calls, [
        { nodeId: 101, files: ["/tmp/1.jpg"] },
        { nodeId: 102, files: ["/tmp/2.jpg"] },
        { nodeId: 103, files: ["/tmp/3.jpg"] },
        { nodeId: 104, files: ["/tmp/4.jpg"] },
      ]);
    } finally {
      c1.dispose();
    }

    // 3. Shared total budget timeout throws GeminiProfileError(attachment_timeout, kind=timeout, hasOutput=false)
    const timeoutEngine = new CdpGeminiEngine({
      pollIntervalMs: 5,
      settlePolls: 1,
      attachReadyTimeoutMs: 45,
      attachFallbackDelayMs: 15,
      attachSettleDelayMs: 0,
    });
    const { client: c2, tab: t2 } = await createMockTab((command, sock) => {
      if (command.method === "Network.getCookies") return sock.reply(command, { cookies: [{ name: "SID" }] });
      if (command.method === "DOM.getDocument") return sock.reply(command, { root: { nodeId: 1 } });
      if (command.method === "DOM.querySelectorAll") return sock.reply(command, { nodeIds: [41] });
      if (command.method === "DOM.getAttributes") return sock.reply(command, { attributes: ["type", "file", "multiple", ""] });
      if (command.method === "DOM.setFileInputFiles") return sock.reply(command, {});
      if (command.method === "Runtime.evaluate") {
        const expr = String(command.params?.expression ?? "");
        if (expr.startsWith("({ url:")) return sock.reply(command, { result: { value: { url: "https://gemini.google.com/app", hasStaleAttachments: false } } });
        if (expr.includes("captchaEl") && !expr.includes("responseCount")) {
          return sock.reply(command, { result: { value: { url: "https://gemini.google.com/app", title: "Gemini", bodyText: "", hasComposer: true, hasSignInLink: false, captchaDom: "" } } });
        }
        if (expr.includes("chipGroup") && expr.includes("uploading")) {
          return sock.reply(command, {
            result: {
              value: {
                chipCount: 1,
                chipGroup: "container",
                chipSelector: "uploader-file-preview",
                groupCounts: { container: 1, removeButton: 0, composerOnly: 0 },
                hasChip: true,
                uploading: true,
                sendReady: true,
              },
            },
          });
        }
        return sock.reply(command, { result: { value: true } });
      }
      sock.reply(command, {});
    });
    const tTimeoutStart = Date.now();
    try {
      await assert.rejects(
        () => timeoutEngine.sendTurn(
          t2,
          { prompt: "stuck upload", attachments: ["/tmp/1.jpg", "/tmp/2.jpg"], timeoutMs: 5_000 },
          store,
          new AbortController().signal,
        ),
        (err) => err instanceof GeminiProfileError
          && err.profileReason === "attachment_timeout"
          && err.kind === "timeout"
          && err.hasOutput === false
          && /附件上传超时/.test(err.message),
      );
      assert.ok(Date.now() - tTimeoutStart < 400, "must enforce single shared attachReadyTimeoutMs budget");
    } finally {
      c2.dispose();
    }

    // 4. Route bounce (/image -> /app without conversation ID) must NOT trigger false dispatched=true
    const routeBounceEngine = new CdpGeminiEngine({
      pollIntervalMs: 5,
      settlePolls: 1,
      dispatchConfirmTimeoutMs: 25,
      maxSubmitRetries: 1,
    });
    let bounceSubmitCalls = 0;
    const { client: c3, tab: t3 } = await createMockTab((command, sock) => {
      if (command.method === "Network.getCookies") return sock.reply(command, { cookies: [{ name: "SID" }] });
      if (command.method === "Runtime.evaluate") {
        const expr = String(command.params?.expression ?? "");
        if (expr.startsWith("({ url:")) return sock.reply(command, { result: { value: { url: "https://gemini.google.com/app", hasStaleAttachments: false } } });
        if (expr.includes("captchaEl") && !expr.includes("responseCount")) {
          return sock.reply(command, { result: { value: { url: "https://gemini.google.com/image", title: "Gemini", bodyText: "", hasComposer: true, hasSignInLink: false, captchaDom: "" } } });
        }
        if (expr.includes("composer_missing")) {
          bounceSubmitCalls++;
          return sock.reply(command, { result: { value: { ok: true, method: "button" } } });
        }
        if (expr.includes("responseCount")) {
          // Baseline is /image, after submit it bounces to /app (no conversation ID) while composer still holds 2800 chars
          const url = bounceSubmitCalls === 0 ? "https://gemini.google.com/image" : "https://gemini.google.com/app";
          return sock.reply(command, {
            result: {
              value: {
                url,
                title: "Gemini",
                bodyText: "",
                hasComposer: true,
                hasSignInLink: false,
                captchaDom: "",
                isStreaming: false,
                responseCount: 0,
                domText: "",
                domImages: [],
                quotaBanner: "",
                composerTextLen: 2800,
              },
            },
          });
        }
        return sock.reply(command, { result: { value: true } });
      }
      sock.reply(command, {});
    });
    try {
      await assert.rejects(
        () => routeBounceEngine.sendTurn(t3, { prompt: "long prompt", timeoutMs: 3_000 }, store, new AbortController().signal),
        (err) => err?.kind === "protocol" && /未能成功提交/.test(err.message),
      );
      assert.equal(bounceSubmitCalls, 2, "must retry instead of treating /image -> /app bounce as dispatched");
    } finally {
      c3.dispose();
    }

    // 5. Sidebar thread recovery: when POST /v1/processSession dispatches on /image but tab fails to navigate,
    //    detect new topConversationHref in sidebar and navigate to recover the generated response.
    const recoverEngine = new CdpGeminiEngine({
      pollIntervalMs: 5,
      settlePolls: 1,
      dispatchConfirmTimeoutMs: 40,
      maxSubmitRetries: 0,
    });
    const navUrls = [];
    let recoveredNav = false;
    let recoverPolls = 0;
    const { client: c4, tab: t4 } = await createMockTab((command, sock) => {
      if (command.method === "Network.getCookies") return sock.reply(command, { cookies: [{ name: "SID" }] });
      if (command.method === "Page.navigate") {
        navUrls.push(command.params?.url);
        if (String(command.params?.url || "").includes("/app/newthread99")) {
          recoveredNav = true;
        }
        return sock.reply(command, {});
      }
      if (command.method === "Runtime.evaluate") {
        const expr = String(command.params?.expression ?? "");
        if (expr.startsWith("({ url:")) return sock.reply(command, { result: { value: { url: "https://gemini.google.com/app", hasStaleAttachments: false } } });
        if (expr.includes("captchaEl") && !expr.includes("responseCount")) {
          return sock.reply(command, { result: { value: { url: "https://gemini.google.com/image", title: "Gemini", bodyText: "", hasComposer: true, hasSignInLink: false, captchaDom: "" } } });
        }
        if (expr.includes("composer_missing")) {
          queueMicrotask(() => {
            sock.frame({
              sessionId: "sess-1",
              method: "Runtime.bindingCalled",
              params: {
                name: "__lycheeGeminiReport",
                payload: JSON.stringify({ type: "dispatch", isProcessSession: true }),
              },
            });
          });
          return sock.reply(command, { result: { value: { ok: true, method: "button" } } });
        }
        if (expr.includes("responseCount")) {
          recoverPolls++;
          if (recoveredNav) {
            return sock.reply(command, {
              result: {
                value: {
                  url: "https://gemini.google.com/app/newthread99",
                  title: "Gemini",
                  bodyText: "",
                  hasComposer: true,
                  hasSignInLink: false,
                  captchaDom: "",
                  isStreaming: false,
                  responseCount: 1,
                  domText: "Recovered image thread",
                  domImages: [],
                  quotaBanner: "",
                  composerTextLen: 0,
                  topConversationHref: "/app/newthread99",
                },
              },
            });
          }
          return sock.reply(command, {
            result: {
              value: {
                url: "https://gemini.google.com/image",
                title: "Gemini",
                bodyText: "",
                hasComposer: true,
                hasSignInLink: false,
                captchaDom: "",
                isStreaming: false,
                responseCount: 0,
                domText: "",
                domImages: [],
                quotaBanner: "",
                composerTextLen: 2800,
                topConversationHref: recoverPolls <= 1 ? "/app/oldthread01" : "/app/newthread99",
              },
            },
          });
        }
        return sock.reply(command, { result: { value: true } });
      }
      sock.reply(command, {});
    });
    try {
      const res = await recoverEngine.sendTurn(t4, { prompt: "Recover me", timeoutMs: 5_000 }, store, new AbortController().signal);
      assert.equal(res.text, "Recovered image thread");
      assert.equal(res.nativeUrl, "https://gemini.google.com/app/newthread99");
      assert.ok(navUrls.includes("https://gemini.google.com/app/newthread99"), "must navigate to newly created sidebar thread");
    } finally {
      c4.dispose();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("T-049 ISS-021 regression: no early fallback without alternate input or on freshAlternate, and multi-file first-image timeout throws attachment_timeout", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lychee-iss021-"));
  const store = new LocalStore(dir);

  try {
    // probe1A: Single file input (no alternate image/*), 4 HD images where 1st image preview appears AFTER attachFallbackDelayMs (60ms > 15ms)
    // Must wait within attachReadyTimeoutMs and mount all 4 files instead of early-exiting at fallbackMs and skipping files 2..4.
    const engine1A = new CdpGeminiEngine({
      pollIntervalMs: 5,
      settlePolls: 1,
      attachReadyTimeoutMs: 600,
      attachFallbackDelayMs: 15,
      attachSettleDelayMs: 0,
    });
    const setFiles1A = [];
    let firstMountAt1A = 0;
    let submitted1A = false;
    const { client: c1A, tab: t1A } = await createMockTab((command, sock) => {
      if (command.method === "Network.getCookies") return sock.reply(command, { cookies: [{ name: "SID" }] });
      if (command.method === "DOM.getDocument") return sock.reply(command, { root: { nodeId: 1 } });
      if (command.method === "DOM.querySelectorAll") return sock.reply(command, { nodeIds: [61] });
      if (command.method === "DOM.getAttributes") return sock.reply(command, { attributes: ["type", "file", "multiple", "", "accept", "*/*"] });
      if (command.method === "DOM.setFileInputFiles") {
        setFiles1A.push(command.params);
        if (setFiles1A.length === 1) firstMountAt1A = Date.now();
        return sock.reply(command, {});
      }
      if (command.method === "Runtime.evaluate") {
        const expr = String(command.params?.expression ?? "");
        if (expr.startsWith("({ url:")) return sock.reply(command, { result: { value: { url: "https://gemini.google.com/app", hasStaleAttachments: false } } });
        if (expr.includes("captchaEl") && !expr.includes("responseCount")) {
          return sock.reply(command, { result: { value: { url: "https://gemini.google.com/app", title: "Gemini", bodyText: "", hasComposer: true, hasSignInLink: false, captchaDom: "" } } });
        }
        if (expr.includes("chipGroup") && expr.includes("uploading")) {
          // 1st file takes 60ms (> 15ms fallbackMs) to render its preview chip; subsequent files render immediately
          const rendered = setFiles1A.length === 0
            ? 0
            : (setFiles1A.length === 1 && Date.now() - firstMountAt1A < 60 ? 0 : setFiles1A.length);
          return sock.reply(command, {
            result: {
              value: {
                chipCount: rendered,
                chipGroup: rendered > 0 ? "container" : "none",
                chipSelector: rendered > 0 ? "uploader-file-preview" : "",
                groupCounts: { container: rendered, removeButton: 0, composerOnly: 0 },
                hasChip: rendered > 0,
                uploading: false,
                sendReady: true,
              },
            },
          });
        }
        if (expr.includes("composer_missing")) {
          submitted1A = true;
          return sock.reply(command, { result: { value: { ok: true, method: "button" } } });
        }
        if (expr.includes("responseCount")) {
          return sock.reply(command, {
            result: {
              value: {
                url: "https://gemini.google.com/app/probe1a001",
                title: "Gemini",
                bodyText: "",
                hasComposer: true,
                hasSignInLink: false,
                captchaDom: "",
                isStreaming: false,
                responseCount: submitted1A ? 1 : 0,
                domText: submitted1A ? "probe1A all 4 mounted" : "",
                domImages: [],
                quotaBanner: "",
                composerTextLen: submitted1A ? 0 : 10,
              },
            },
          });
        }
        return sock.reply(command, { result: { value: true } });
      }
      sock.reply(command, {});
    });
    try {
      const res = await engine1A.sendTurn(
        t1A,
        { prompt: "4 HD single input", attachments: ["/tmp/1.jpg", "/tmp/2.jpg", "/tmp/3.jpg", "/tmp/4.jpg"], timeoutMs: 5_000 },
        store,
        new AbortController().signal,
      );
      assert.equal(res.text, "probe1A all 4 mounted");
      assert.deepEqual(
        setFiles1A.map((c) => c.files),
        [["/tmp/1.jpg"], ["/tmp/2.jpg"], ["/tmp/3.jpg"], ["/tmp/4.jpg"]],
        "must not early-exit at fallbackMs and skip files 2..4 when no alternate input exists",
      );
    } finally {
      c1A.dispose();
    }

    // probe1B: Primary input fails to render chip -> falls back to freshAlternate (image/*).
    // On freshAlternate, 1st image takes 60ms (> 15ms fallbackMs) to render -> must wait full budget and mount all 4 files!
    const engine1B = new CdpGeminiEngine({
      pollIntervalMs: 5,
      settlePolls: 1,
      attachReadyTimeoutMs: 600,
      attachFallbackDelayMs: 15,
      attachSettleDelayMs: 0,
    });
    const setFiles1B = [];
    let altMountCount = 0;
    let altFirstMountAt = 0;
    let submitted1B = false;
    const { client: c1B, tab: t1B } = await createMockTab((command, sock) => {
      if (command.method === "Network.getCookies") return sock.reply(command, { cookies: [{ name: "SID" }] });
      if (command.method === "DOM.getDocument") return sock.reply(command, { root: { nodeId: 1 } });
      if (command.method === "DOM.querySelectorAll") return sock.reply(command, { nodeIds: [71, 72] });
      if (command.method === "DOM.getAttributes") {
        const attrs = command.params?.nodeId === 71
          ? ["type", "file", "multiple", "", "accept", ".pdf,.txt"]
          : ["type", "file", "multiple", "", "accept", "image/*"];
        return sock.reply(command, { attributes: attrs });
      }
      if (command.method === "DOM.setFileInputFiles") {
        setFiles1B.push(command.params);
        if (command.params.nodeId === 72) {
          altMountCount++;
          if (altMountCount === 1) altFirstMountAt = Date.now();
        }
        return sock.reply(command, {});
      }
      if (command.method === "Runtime.evaluate") {
        const expr = String(command.params?.expression ?? "");
        if (expr.startsWith("({ url:")) return sock.reply(command, { result: { value: { url: "https://gemini.google.com/app", hasStaleAttachments: false } } });
        if (expr.includes("captchaEl") && !expr.includes("responseCount")) {
          return sock.reply(command, { result: { value: { url: "https://gemini.google.com/app", title: "Gemini", bodyText: "", hasComposer: true, hasSignInLink: false, captchaDom: "" } } });
        }
        if (expr.includes("chipGroup") && expr.includes("uploading")) {
          // Primary (nodeId 71) never renders any chip; freshAlternate (nodeId 72) takes 60ms on 1st file then renders immediately
          const rendered = altMountCount === 0
            ? 0
            : (altMountCount === 1 && Date.now() - altFirstMountAt < 60 ? 0 : altMountCount);
          return sock.reply(command, {
            result: {
              value: {
                chipCount: rendered,
                chipGroup: rendered > 0 ? "container" : "none",
                chipSelector: rendered > 0 ? "uploader-file-preview" : "",
                groupCounts: { container: rendered, removeButton: 0, composerOnly: 0 },
                hasChip: rendered > 0,
                uploading: false,
                sendReady: true,
              },
            },
          });
        }
        if (expr.includes("composer_missing")) {
          submitted1B = true;
          return sock.reply(command, { result: { value: { ok: true, method: "button" } } });
        }
        if (expr.includes("responseCount")) {
          return sock.reply(command, {
            result: {
              value: {
                url: "https://gemini.google.com/app/probe1b001",
                title: "Gemini",
                bodyText: "",
                hasComposer: true,
                hasSignInLink: false,
                captchaDom: "",
                isStreaming: false,
                responseCount: submitted1B ? 1 : 0,
                domText: submitted1B ? "probe1B alternate all 4 mounted" : "",
                domImages: [],
                quotaBanner: "",
                composerTextLen: submitted1B ? 0 : 10,
              },
            },
          });
        }
        return sock.reply(command, { result: { value: true } });
      }
      sock.reply(command, {});
    });
    try {
      const res = await engine1B.sendTurn(
        t1B,
        { prompt: "4 HD fallback to alternate", attachments: ["/tmp/1.jpg", "/tmp/2.jpg", "/tmp/3.jpg", "/tmp/4.jpg"], timeoutMs: 5_000 },
        store,
        new AbortController().signal,
      );
      assert.equal(res.text, "probe1B alternate all 4 mounted");
      assert.deepEqual(
        setFiles1B,
        [
          { nodeId: 71, files: ["/tmp/1.jpg"] },
          { nodeId: 72, files: ["/tmp/1.jpg"] },
          { nodeId: 72, files: ["/tmp/2.jpg"] },
          { nodeId: 72, files: ["/tmp/3.jpg"] },
          { nodeId: 72, files: ["/tmp/4.jpg"] },
        ],
        "freshAlternate must not early-exit on 1st file and must mount all 4 files",
      );
    } finally {
      c1B.dispose();
    }

    // probe1C: Single input with 4 files where 1st file NEVER renders chip (addedChips=0, uploading=false) through full attachReadyTimeoutMs
    // Must throw GeminiProfileError("attachment_timeout", hasOutput: false) instead of silently skipping files 2..4 and submitting.
    const engine1C = new CdpGeminiEngine({
      pollIntervalMs: 5,
      settlePolls: 1,
      attachReadyTimeoutMs: 45,
      attachFallbackDelayMs: 10,
      attachSettleDelayMs: 0,
    });
    let submitted1C = false;
    const { client: c1C, tab: t1C } = await createMockTab((command, sock) => {
      if (command.method === "Network.getCookies") return sock.reply(command, { cookies: [{ name: "SID" }] });
      if (command.method === "DOM.getDocument") return sock.reply(command, { root: { nodeId: 1 } });
      if (command.method === "DOM.querySelectorAll") return sock.reply(command, { nodeIds: [81] });
      if (command.method === "DOM.getAttributes") return sock.reply(command, { attributes: ["type", "file", "multiple", ""] });
      if (command.method === "DOM.setFileInputFiles") return sock.reply(command, {});
      if (command.method === "Runtime.evaluate") {
        const expr = String(command.params?.expression ?? "");
        if (expr.startsWith("({ url:")) return sock.reply(command, { result: { value: { url: "https://gemini.google.com/app", hasStaleAttachments: false } } });
        if (expr.includes("captchaEl") && !expr.includes("responseCount")) {
          return sock.reply(command, { result: { value: { url: "https://gemini.google.com/app", title: "Gemini", bodyText: "", hasComposer: true, hasSignInLink: false, captchaDom: "" } } });
        }
        if (expr.includes("chipGroup") && expr.includes("uploading")) {
          return sock.reply(command, {
            result: {
              value: {
                chipCount: 0,
                chipGroup: "none",
                chipSelector: "",
                groupCounts: { container: 0, removeButton: 0, composerOnly: 0 },
                hasChip: false,
                uploading: false,
                sendReady: true,
              },
            },
          });
        }
        if (expr.includes("composer_missing")) {
          submitted1C = true;
          return sock.reply(command, { result: { value: { ok: true, method: "button" } } });
        }
        return sock.reply(command, { result: { value: true } });
      }
      sock.reply(command, {});
    });
    try {
      await assert.rejects(
        () => engine1C.sendTurn(
          t1C,
          { prompt: "Never renders chip", attachments: ["/tmp/1.jpg", "/tmp/2.jpg", "/tmp/3.jpg", "/tmp/4.jpg"], timeoutMs: 5_000 },
          store,
          new AbortController().signal,
        ),
        (err) => err instanceof GeminiProfileError
          && err.profileReason === "attachment_timeout"
          && err.kind === "timeout"
          && err.hasOutput === false,
      );
      assert.equal(submitted1C, false, "must never silently submit when multi-file first image timed out");
    } finally {
      c1C.dispose();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("T-049 ISS-022 regression: sidebar recovery guards against lazy-load hijack, active streaming, and non-conversation routes", async () => {
  // probe2B: pollStateScript only extracts valid conversation hrefs inside sidebar containers, skipping feature routes
  const makeLink = (href) => ({ getAttribute: (attr) => (attr === "href" ? href : null) });
  const sideNavWithFeatureLinks = {
    querySelectorAll(sel) {
      if (sel === 'a[href^="/app/"]') {
        return [
          makeLink("/app/settings"),
          makeLink("/app/gems"),
          makeLink("/app/extensions"),
          makeLink("/app/mystuff"),
          makeLink("/app/activity"),
          makeLink("/app/help"),
          makeLink("/app/download"),
          makeLink("/app/updates"),
          makeLink("/app/faq"),
          makeLink("/app/a1b2c3d4e5f67890"),
        ];
      }
      return [];
    },
  };
  const docWithSideNav = {
    title: "Gemini",
    body: { innerText: "" },
    querySelector(sel) {
      // Main page link outside sidebar should never be picked up
      if (sel === 'a[href^="/app/"]') return makeLink("/app/settings");
      return null;
    },
    querySelectorAll(sel) {
      if (sel.includes("bard-sidenav")) return [sideNavWithFeatureLinks];
      return [];
    },
  };
  const pollRes2B = vm.runInNewContext(pollStateScript, {
    document: docWithSideNav,
    location: { href: "https://gemini.google.com/image" },
  });
  assert.equal(pollRes2B.topConversationHref, "/app/a1b2c3d4e5f67890");

  // When sidebar only contains feature links or no sidebar exists, topConversationHref must be empty
  const docOnlyFeatureLinks = {
    title: "Gemini",
    body: { innerText: "" },
    querySelector: (sel) => (sel === 'a[href^="/app/"]' ? makeLink("/app/outside123456") : null),
    querySelectorAll(sel) {
      if (sel.includes("bard-sidenav")) {
        return [{
          querySelectorAll: () => [makeLink("/app/settings"), makeLink("/app/gems"), makeLink("/app/extensions")],
        }];
      }
      return [];
    },
  };
  const pollResEmpty = vm.runInNewContext(pollStateScript, {
    document: docOnlyFeatureLinks,
    location: { href: "https://gemini.google.com/app" },
  });
  assert.equal(pollResEmpty.topConversationHref, "");

  assert.equal(isValidSidebarConversationHref("/app/settings"), false);
  assert.equal(isValidSidebarConversationHref("/app/gems"), false);
  assert.equal(isValidSidebarConversationHref("/app/extensions"), false);
  assert.equal(isValidSidebarConversationHref("/app/mystuff"), false);
  assert.equal(isValidSidebarConversationHref("/app/a1b2c3d4e5f67890"), true);
  assert.equal(isValidSidebarConversationHref("/app/abcdefabcdefabcd"), true);
  assert.equal(isValidSidebarConversationHref("/app/newthread99"), true);

  // probe2A: Lazy-loaded sidebar (baselineTopConversationHref === "") and active streaming (isStreaming === true)
  // must NEVER hijack the current generation with Page.navigate to an older thread.
  const dir = await mkdtemp(join(tmpdir(), "lychee-iss022-"));
  const store = new LocalStore(dir);
  try {
    const engine = new CdpGeminiEngine({
      pollIntervalMs: 5,
      settlePolls: 1,
      dispatchConfirmTimeoutMs: 40,
      maxSubmitRetries: 0,
    });

    // Case 2A-1: baselineTopConversationHref === "" (sidebar lazy-loaded after submit), old thread appears while waiting on /app
    const navUrlsLazy = [];
    let pollsLazy = 0;
    let submittedLazy = false;
    const { client: cLazy, tab: tLazy } = await createMockTab((command, sock) => {
      if (command.method === "Network.getCookies") return sock.reply(command, { cookies: [{ name: "SID" }] });
      if (command.method === "Page.navigate") {
        navUrlsLazy.push(command.params?.url);
        return sock.reply(command, {});
      }
      if (command.method === "Runtime.evaluate") {
        const expr = String(command.params?.expression ?? "");
        if (expr.startsWith("({ url:")) return sock.reply(command, { result: { value: { url: "https://gemini.google.com/app", hasStaleAttachments: false } } });
        if (expr.includes("captchaEl") && !expr.includes("responseCount")) {
          return sock.reply(command, { result: { value: { url: "https://gemini.google.com/app", title: "Gemini", bodyText: "", hasComposer: true, hasSignInLink: false, captchaDom: "" } } });
        }
        if (expr.includes("composer_missing")) {
          submittedLazy = true;
          return sock.reply(command, { result: { value: { ok: true, method: "button" } } });
        }
        if (expr.includes("responseCount")) {
          pollsLazy++;
          const ready = submittedLazy && pollsLazy >= 6;
          return sock.reply(command, {
            result: {
              value: {
                url: "https://gemini.google.com/app",
                title: "Gemini",
                bodyText: "",
                hasComposer: true,
                hasSignInLink: false,
                captchaDom: "",
                isStreaming: false,
                responseCount: ready ? 1 : 0,
                domText: ready ? "Fresh current answer" : "",
                domImages: [],
                quotaBanner: "",
                composerTextLen: submittedLazy ? 0 : 12,
                // Baseline poll returns "" (lazy-load not ready); later polls expose yesterday's old thread
                topConversationHref: pollsLazy <= 1 ? "" : "/app/yesterday012345",
              },
            },
          });
        }
        return sock.reply(command, { result: { value: true } });
      }
      sock.reply(command, {});
    });
    try {
      const res = await engine.sendTurn(tLazy, { prompt: "Fresh question", timeoutMs: 5_000 }, store, new AbortController().signal);
      assert.equal(res.text, "Fresh current answer");
      assert.equal(navUrlsLazy.length, 0, "must never navigate to lazy-loaded old sidebar thread when baselineTopConversationHref is empty");
    } finally {
      cLazy.dispose();
    }

    // Case 2A-2: isStreaming === true on /image with new topConversationHref -> must NOT interrupt active streaming with Page.navigate
    const navUrlsStreaming = [];
    let pollsStreaming = 0;
    let submittedStreaming = false;
    const { client: cStream, tab: tStream } = await createMockTab((command, sock) => {
      if (command.method === "Network.getCookies") return sock.reply(command, { cookies: [{ name: "SID" }] });
      if (command.method === "Page.navigate") {
        navUrlsStreaming.push(command.params?.url);
        return sock.reply(command, {});
      }
      if (command.method === "Runtime.evaluate") {
        const expr = String(command.params?.expression ?? "");
        if (expr.startsWith("({ url:")) return sock.reply(command, { result: { value: { url: "https://gemini.google.com/app", hasStaleAttachments: false } } });
        if (expr.includes("captchaEl") && !expr.includes("responseCount")) {
          return sock.reply(command, { result: { value: { url: "https://gemini.google.com/image", title: "Gemini", bodyText: "", hasComposer: true, hasSignInLink: false, captchaDom: "" } } });
        }
        if (expr.includes("composer_missing")) {
          submittedStreaming = true;
          return sock.reply(command, { result: { value: { ok: true, method: "button" } } });
        }
        if (expr.includes("responseCount")) {
          pollsStreaming++;
          const finished = submittedStreaming && pollsStreaming >= 6;
          return sock.reply(command, {
            result: {
              value: {
                url: "https://gemini.google.com/image",
                title: "Gemini",
                bodyText: "",
                hasComposer: true,
                hasSignInLink: false,
                captchaDom: "",
                isStreaming: submittedStreaming && !finished,
                responseCount: finished ? 1 : 0,
                domText: finished ? "Streamed answer without hijack" : "",
                domImages: [],
                quotaBanner: "",
                composerTextLen: submittedStreaming ? 0 : 12,
                topConversationHref: pollsStreaming <= 1 ? "/app/oldthread01" : "/app/newthread99",
              },
            },
          });
        }
        return sock.reply(command, { result: { value: true } });
      }
      sock.reply(command, {});
    });
    try {
      const res = await engine.sendTurn(tStream, { prompt: "Streaming question", timeoutMs: 5_000 }, store, new AbortController().signal);
      assert.equal(res.text, "Streamed answer without hijack");
      assert.equal(navUrlsStreaming.length, 0, "must never interrupt active isStreaming=true turn with sidebar navigation");
    } finally {
      cStream.dispose();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("T-049 ISS-023 regression: pageProbeScript/ensureConversationPage filter hidden spinners and upload_in_progress throws GeminiProfileError(attachment_timeout)", async () => {
  // 1. pageProbeScript filters hidden spinners (aria-hidden / display:none / visibility:hidden / opacity:0)
  const hiddenSpinnerAria = { getAttribute: (a) => (a === "aria-hidden" ? "true" : null), _style: { display: "block", visibility: "visible", opacity: "1" } };
  const hiddenSpinnerDisplay = { getAttribute: () => null, _style: { display: "none", visibility: "visible", opacity: "1" } };
  const hiddenSpinnerOpacity = { getAttribute: () => null, _style: { display: "block", visibility: "visible", opacity: "0" } };
  const visibleSpinner = { getAttribute: () => null, _style: { display: "block", visibility: "visible", opacity: "1" } };

  const runProbeWithSpinners = (spinners) => vm.runInNewContext(pageProbeScript, {
    document: {
      title: "Gemini",
      body: { innerText: "" },
      querySelector: () => null,
      querySelectorAll(sel) {
        if (sel.includes("progressbar")) return spinners;
        return [];
      },
    },
    location: { href: "https://gemini.google.com/app" },
    getComputedStyle: (el) => el._style,
  });

  assert.equal(runProbeWithSpinners([hiddenSpinnerAria, hiddenSpinnerDisplay, hiddenSpinnerOpacity]).hasStaleAttachments, false);
  assert.equal(runProbeWithSpinners([hiddenSpinnerDisplay, visibleSpinner]).hasStaleAttachments, true);

  // 2. ensureConversationPage evaluates hidden spinner as hasStaleAttachments=false (no spurious reload),
  //    and upload_in_progress from buildSubmitScript throws GeminiProfileError("attachment_timeout", { hasOutput: false }).
  const dir = await mkdtemp(join(tmpdir(), "lychee-iss023-"));
  const store = new LocalStore(dir);
  try {
    const engine = new CdpGeminiEngine({ pollIntervalMs: 5, settlePolls: 1, maxSubmitRetries: 0 });
    const navCalls = [];
    const { client, tab } = await createMockTab((command, sock) => {
      if (command.method === "Network.getCookies") return sock.reply(command, { cookies: [{ name: "SID" }] });
      if (command.method === "Page.navigate") {
        navCalls.push(command.params?.url);
        return sock.reply(command, {});
      }
      if (command.method === "Runtime.evaluate") {
        const expr = String(command.params?.expression ?? "");
        if (expr.startsWith("({ url:")) {
          // Actually execute ensureConversationPage's real expression in VM with a hidden spinner!
          const val = vm.runInNewContext(expr, {
            location: { href: "https://gemini.google.com/app" },
            document: {
              querySelector: () => null,
              querySelectorAll: (sel) => (sel.includes("progressbar") ? [hiddenSpinnerAria, hiddenSpinnerDisplay] : []),
            },
            getComputedStyle: (el) => el._style,
          });
          return sock.reply(command, { result: { value: val } });
        }
        if (expr.includes("captchaEl") && !expr.includes("responseCount")) {
          return sock.reply(command, { result: { value: { url: "https://gemini.google.com/app", title: "Gemini", bodyText: "", hasComposer: true, hasSignInLink: false, captchaDom: "" } } });
        }
        if (expr.includes("composer_missing")) {
          return sock.reply(command, { result: { value: { ok: false, reason: "upload_in_progress" } } });
        }
        if (expr.includes("responseCount")) {
          return sock.reply(command, {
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
                quotaBanner: "",
                composerTextLen: 10,
              },
            },
          });
        }
        return sock.reply(command, { result: { value: true } });
      }
      sock.reply(command, {});
    });
    try {
      await assert.rejects(
        () => engine.sendTurn(tab, { prompt: "Upload still active", timeoutMs: 5_000 }, store, new AbortController().signal),
        (err) => err instanceof GeminiProfileError
          && err.profileReason === "attachment_timeout"
          && err.kind === "timeout"
          && err.hasOutput === false,
      );
      assert.equal(navCalls.length, 0, "hidden spinner must not trigger spurious Page.navigate reload in ensureConversationPage");
    } finally {
      client.dispose();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("T-051: processSession non-content framing chunks (>64B) do not block sidebar recovery when foreground stays on /app", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lychee-t051-sidebar-"));
  const store = new LocalStore(dir);
  try {
    const engine = new CdpGeminiEngine({
      pollIntervalMs: 5,
      settlePolls: 1,
      dispatchConfirmTimeoutMs: 40,
      maxSubmitRetries: 0,
    });
    const navUrls = [];
    let submitted = false;
    let recovered = false;
    let polls = 0;

    const { client, tab } = await createMockTab((command, sock) => {
      if (command.method === "Network.getCookies") return sock.reply(command, { cookies: [{ name: "SID" }] });
      if (command.method === "Page.navigate") {
        navUrls.push(command.params?.url);
        if (command.params?.url === "https://gemini.google.com/app/newthread987654") {
          recovered = true;
        }
        return sock.reply(command, {});
      }
      if (command.method === "Runtime.evaluate") {
        const expr = String(command.params?.expression ?? "");
        if (expr.startsWith("({ url:")) {
          return sock.reply(command, { result: { value: { url: "https://gemini.google.com/app", hasStaleAttachments: false } } });
        }
        if (expr.includes("captchaEl") && !expr.includes("responseCount")) {
          return sock.reply(command, { result: { value: { url: "https://gemini.google.com/app", title: "Gemini", bodyText: "", hasComposer: true, hasSignInLink: false, captchaDom: "" } } });
        }
        if (expr.includes("composer_missing")) {
          submitted = true;
          queueMicrotask(() => {
            // Emit processSession dispatch + a >64B non-content framing chunk (no text, no images)
            sock.frame({
              sessionId: "sess-1",
              method: "Runtime.bindingCalled",
              params: {
                name: "__lycheeGeminiReport",
                payload: JSON.stringify({ type: "dispatch", isProcessSession: true }),
              },
            });
            sock.frame({
              sessionId: "sess-1",
              method: "Runtime.bindingCalled",
              params: {
                name: "__lycheeGeminiReport",
                payload: JSON.stringify({
                  type: "chunk",
                  status: 200,
                  isProcessSession: true,
                  body: JSON.stringify({ sessionMeta: "x".repeat(96), keepalive: true }),
                }),
              },
            });
          });
          return sock.reply(command, { result: { value: { ok: true, method: "button" } } });
        }
        if (expr.includes("responseCount")) {
          polls++;
          if (recovered) {
            return sock.reply(command, {
              result: {
                value: {
                  url: "https://gemini.google.com/app/newthread987654",
                  title: "Gemini",
                  bodyText: "",
                  hasComposer: true,
                  hasSignInLink: false,
                  captchaDom: "",
                  isStreaming: false,
                  responseCount: 1,
                  domText: "Recovered response from sidebar thread",
                  domImages: [],
                  quotaBanner: "",
                  composerTextLen: 0,
                  topConversationHref: "/app/newthread987654",
                },
              },
            });
          }
          return sock.reply(command, {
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
                quotaBanner: "",
                composerTextLen: submitted ? 2800 : 0,
                topConversationHref: polls <= 1 ? "/app/oldthread123456" : "/app/newthread987654",
              },
            },
          });
        }
        return sock.reply(command, { result: { value: true } });
      }
      sock.reply(command, {});
    });

    try {
      const result = await engine.sendTurn(tab, { prompt: "Long prompt", timeoutMs: 5_000 }, store, new AbortController().signal);
      assert.equal(result.text, "Recovered response from sidebar thread");
      assert.equal(result.nativeUrl, "https://gemini.google.com/app/newthread987654");
      assert.deepEqual(navUrls, ["https://gemini.google.com/app/newthread987654"]);
    } finally {
      client.dispose();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
