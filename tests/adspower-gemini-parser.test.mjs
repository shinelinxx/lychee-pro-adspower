import assert from "node:assert/strict";
import test from "node:test";
import {
  cleanGeminiDomText,
  dedupeRepeatedText,
  detectCaptchaSignal,
  detectLoginSignal,
  detectQuotaSignal,
  hasImageGenerationPlaceholder,
  parseCooldownUntil,
  parseGeminiChannelFrames,
  parseGeminiPayload,
  parseGeminiProcessSessionFrames,
  parseGeminiStreamGenerate,
  stripImagePlaceholders,
} from "../server/adspower/geminiParser.ts";

test("parseGeminiStreamGenerate extracts text, thinking, citations, images, and conversation id", () => {
  const inner1 = JSON.stringify([
    null,
    ["c_abc12345", "r_resp01"],
    null,
    null,
    [
      [
        "rc_1",
        ["Hello **world**"],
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
        [
          ["https://example.com/doc", "Example Doc", "A helpful summary"],
          ["https://lh3.googleusercontent.com/gg/image123=s1024", "Generated cat"],
        ],
        ...Array(24).fill(null),
        [["Thinking step 1 -> step 2"]],
      ],
    ],
  ]);
  const raw = [
    ")]}'",
    "",
    String(inner1.length + 20),
    JSON.stringify([["wrb.fr", null, inner1]]),
  ].join("\n");

  const parsed = parseGeminiStreamGenerate(raw);
  assert.equal(parsed.text, "Hello **world**");
  assert.equal(parsed.thinking, "Thinking step 1 -> step 2");
  assert.equal(parsed.conversationRemoteId, "c_abc12345");
  assert.equal(parsed.responseRemoteId, "r_resp01");
  assert.equal(parsed.citations.length, 1);
  assert.equal(parsed.citations[0].url, "https://example.com/doc");
  assert.equal(parsed.citations[0].title, "Example Doc");
  assert.equal(parsed.images.length, 1);
  assert.equal(parsed.images[0].url, "https://lh3.googleusercontent.com/gg/image123=s1024");
  assert.equal(parsed.quotaExceeded, false);
});

test("parseGeminiStreamGenerate detects wrb.fr quota error code", () => {
  const raw = [
    ")]}'",
    JSON.stringify([["wrb.fr", null, null, null, null, [1037]]]),
  ].join("\n");
  const parsed = parseGeminiStreamGenerate(raw);
  assert.equal(parsed.errorCode, 1037);
  assert.equal(parsed.quotaExceeded, true);
});

test("parseGeminiChannelFrames parses 2026-11 SSE long-connection frames", () => {
  const raw = [
    'data: {"conversationId":"c_chan99","delta":"Part 1 "}',
    'data: {"delta":"Part 2","thinking":"Deep reasoning"}',
    'data: {"citations":[{"url":"https://docs.example.org","title":"Docs"}],"images":[{"url":"https://lh3.googleusercontent.com/gen/a.png","alt":"Chart"}]}',
    "data: [DONE]",
  ].join("\n");

  const parsed = parseGeminiChannelFrames(raw);
  assert.equal(parsed.text, "Part 1 Part 2");
  assert.equal(parsed.thinking, "Deep reasoning");
  assert.equal(parsed.conversationRemoteId, "c_chan99");
  assert.equal(parsed.citations[0]?.url, "https://docs.example.org");
  assert.equal(parsed.images[0]?.url, "https://lh3.googleusercontent.com/gen/a.png");

  const unified = parseGeminiPayload(raw);
  assert.equal(unified.text, "Part 1 Part 2");
  assert.equal(unified.conversationRemoteId, "c_chan99");
});

test("cleanGeminiDomText strips UI chrome and leading prompt echo", () => {
  const dom = [
    "Explain quantum tunneling",
    "Show thinking",
    "Quantum tunneling is a quantum mechanical phenomenon.",
    "Copy",
    "Regenerate",
    "显示思路",
    "分享和导出",
  ].join("\n");
  const cleaned = cleanGeminiDomText(dom, "Explain quantum tunneling");
  assert.equal(cleaned, "Quantum tunneling is a quantum mechanical phenomenon.");
});

test("signal detectors identify captcha, login, quota, and cooldown durations", () => {
  assert.ok(detectCaptchaSignal({ url: "https://challenges.cloudflare.com/cdn-cgi", title: "Just a moment..." }));
  assert.ok(detectCaptchaSignal({ url: "https://www.google.com/sorry/index", bodyText: "unusual traffic from your computer" }));
  assert.ok(detectCaptchaSignal({ bodyText: "请完成人机验证以继续" }));
  assert.equal(detectCaptchaSignal({ url: "https://gemini.google.com/app", title: "Gemini", bodyText: "Hello" }), undefined);

  assert.equal(detectLoginSignal({ url: "https://accounts.google.com/v3/signin", hasComposer: false }), true);
  assert.equal(detectLoginSignal({ url: "https://gemini.google.com/app", hasAuthCookie: false, hasSignInLink: true, hasComposer: true }), true);
  assert.equal(detectLoginSignal({ url: "https://gemini.google.com/app", hasAuthCookie: true, hasSignInLink: false, hasComposer: true }), false);

  assert.equal(detectQuotaSignal({ status: 429 }), true);
  assert.equal(detectQuotaSignal({ text: "You have reached your usage limit. Try again in 30 minutes." }), true);
  assert.equal(detectQuotaSignal({ text: "请求过于频繁，请稍后再试" }), true);
  assert.equal(detectQuotaSignal({ status: 200, text: "Normal response" }), false);

  const now = 1_700_000_000_000;
  assert.equal(parseCooldownUntil("Try again in 30 minutes", now), now + 30 * 60_000);
  assert.equal(parseCooldownUntil("请等待 2 小时后再试", now), now + 2 * 60 * 60_000);
  assert.equal(parseCooldownUntil("Rate limited", now), now + 60 * 60_000);
});

function encodeVarint(value) {
  const bytes = [];
  let v = value >>> 0;
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  bytes.push(v);
  return Buffer.from(bytes);
}

function protoVarint(field, value) {
  return Buffer.concat([encodeVarint((field << 3) | 0), encodeVarint(value)]);
}

function protoBytes(field, payload) {
  const buf = typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
  return Buffer.concat([encodeVarint((field << 3) | 2), encodeVarint(buf.length), buf]);
}

test("parseGeminiProcessSessionFrames decodes 2026-12 protobuf channel frames and filters favicon/internal URLs", () => {
  const cand = Buffer.concat([
    protoBytes(1, "rc_proto1"),
    protoBytes(2, protoBytes(1, "The capital of France is Paris.")),
    protoBytes(12, Buffer.concat([
      protoBytes(1, "https://en.wikipedia.org/wiki/Paris"),
      protoBytes(2, "https://t2.gstatic.com/faviconV2?url=https://en.wikipedia.org/&client=BARD"),
      protoBytes(3, "https://www.gstatic.com/images/branding/productlogos/googleg.png"),
      protoBytes(4, "https://encrypted-tbn0.gstatic.com/favicon-tbn?q=tbn:mock"),
      protoBytes(5, "https://drive-thirdparty.googleusercontent.com/32/type/text/code"),
      protoBytes(6, "https://lh3.googleusercontent.com/gg/generated-sample.png"),
    ])),
    protoBytes(37, protoBytes(1, "Checked geography facts.")),
  ]);
  const payload = Buffer.concat([
    protoBytes(2, Buffer.concat([protoBytes(1, "c_proto123"), protoBytes(2, "r_proto456")])),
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
  const raw = `14\n[[1,["noop"]]]\n200\n[[5,[${JSON.stringify(envelope.toString("base64"))}]]]\n`;

  const parsed = parseGeminiProcessSessionFrames(raw);
  assert.equal(parsed.text, "The capital of France is Paris.");
  assert.equal(parsed.thinking, "Checked geography facts.");
  assert.equal(parsed.conversationRemoteId, "c_proto123");
  assert.equal(parsed.responseRemoteId, "r_proto456");
  assert.equal(parsed.model, "4 Neon");
  assert.equal(parsed.complete, true);
  assert.deepEqual(parsed.citations, [{ url: "https://en.wikipedia.org/wiki/Paris" }]);
  assert.deepEqual(parsed.images, [{ url: "https://lh3.googleusercontent.com/gg/generated-sample.png" }]);

  const unified = parseGeminiPayload(raw);
  assert.equal(unified.text, "The capital of France is Paris.");
  assert.equal(unified.complete, true);
  assert.equal(unified.model, "4 Neon");
});

test("hasImageGenerationPlaceholder and stripImagePlaceholders remove placeholder links while keeping captions", () => {
  const bare = "http://googleusercontent.com/image_generation_content/0_1065";
  assert.equal(hasImageGenerationPlaceholder(bare), true);
  assert.equal(stripImagePlaceholders(bare), "");

  const withCaption = "Here is your blue geometric circle:\n\n![AI generated](https://googleusercontent.com/image_generation_content/1_42)\n\nHope you like it!";
  assert.equal(hasImageGenerationPlaceholder(withCaption), true);
  assert.equal(stripImagePlaceholders(withCaption), "Here is your blue geometric circle:\n\nHope you like it!");

  const plain = "Just a normal text answer with https://example.com/photo.png";
  assert.equal(hasImageGenerationPlaceholder(plain), false);
  assert.equal(stripImagePlaceholders(plain), plain);
});

test("citation filter excludes vertexaisearch grounding-api-redirect URLs across all parser formats", () => {
  const redirectUrl = "https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQH_mock_token_1234567890";
  const goodUrl = "https://developer.mozilla.org/en-US/docs/Web/API";

  // 1. StreamGenerate (wrb.fr)
  const inner = JSON.stringify([
    null,
    ["c_ground1", "r_1"],
    null,
    null,
    [[
      "rc_1",
      ["Answer with citations."],
      null, null, null, null, null, null, null, null, null, null,
      [
        [redirectUrl, "Internal Redirect"],
        [goodUrl, "MDN Web Docs"],
      ],
    ]],
  ]);
  const streamRaw = `)]}'\n${JSON.stringify([["wrb.fr", null, inner]])}`;
  const streamParsed = parseGeminiStreamGenerate(streamRaw);
  assert.deepEqual(streamParsed.citations, [{ url: goodUrl, title: "MDN Web Docs" }]);

  // 2. Channel JSON
  const channelRaw = `data: ${JSON.stringify({
    text: "Channel answer",
    citations: [
      { url: redirectUrl, title: "Internal Redirect" },
      { url: goodUrl, title: "MDN" },
    ],
  })}\ndata: [DONE]`;
  const channelParsed = parseGeminiChannelFrames(channelRaw);
  assert.deepEqual(channelParsed.citations, [{ url: goodUrl, title: "MDN" }]);

  // 3. ProcessSession protobuf
  const cand = Buffer.concat([
    protoBytes(1, "rc_proto_g"),
    protoBytes(2, protoBytes(1, "Proto answer")),
    protoBytes(12, Buffer.concat([
      protoBytes(1, redirectUrl),
      protoBytes(2, goodUrl),
    ])),
  ]);
  const payload = Buffer.concat([
    protoBytes(2, Buffer.concat([protoBytes(1, "c_proto_g"), protoBytes(2, "r_proto_g")])),
    protoBytes(5, cand),
  ]);
  const envelope = protoBytes(
    2,
    Buffer.concat([
      protoVarint(1, 5),
      protoBytes(7, protoBytes(1, protoBytes(4, protoBytes(4, payload)))),
    ]),
  );
  const protoRaw = `200\n[[5,[${JSON.stringify(envelope.toString("base64"))}]]]\n`;
  const protoParsed = parseGeminiProcessSessionFrames(protoRaw);
  assert.deepEqual(protoParsed.citations, [{ url: goodUrl }]);
});

test("2026-12 XML image_generation_content tags, StyleElicitation tags, and Gemini said chrome are detected and stripped", () => {
  const xmlOnly = '<Image alt="纯白背景上的极简绿色叶子图标" src="image_generation_content/814734341408907849"/>\n\n<StyleElicitation />';
  assert.equal(hasImageGenerationPlaceholder(xmlOnly), true);
  assert.equal(stripImagePlaceholders(xmlOnly), "");

  const xmlWithCaption = '已为你绘制图标：\n<Image alt="leaf" src="image_generation_content/998877"/>\n<StyleElicitation mode="compact"></StyleElicitation>\n希望你喜欢！';
  assert.equal(hasImageGenerationPlaceholder(xmlWithCaption), true);
  assert.equal(stripImagePlaceholders(xmlWithCaption), "已为你绘制图标：\n\n希望你喜欢！");

  assert.equal(cleanGeminiDomText("Gemini said"), "");
  assert.equal(cleanGeminiDomText("Gemini 说\n"), "");
  assert.equal(cleanGeminiDomText("Gemini 說\n实际正文"), "实际正文");
});

test("stripImagePlaceholders preserves body between self-closing StyleElicitation and literal closing tag and stays linear", () => {
  const input = "前缀\n<StyleElicitation />\n重要正文内容，绝对不应该被删掉\n解释：上面讲到 </StyleElicitation> 标签。";
  assert.equal(
    stripImagePlaceholders(input),
    "前缀\n\n重要正文内容，绝对不应该被删掉\n解释：上面讲到 </StyleElicitation> 标签。",
  );

  const start = performance.now();
  const unclosed = "<StyleElicitation>".repeat(5000);
  assert.equal(stripImagePlaceholders(unclosed), unclosed);
  const afterClosed = "<StyleElicitation></StyleElicitation>" + "<StyleElicitation>".repeat(5000);
  assert.equal(stripImagePlaceholders(afterClosed), unclosed);
  assert.ok(performance.now() - start < 200, "stripImagePlaceholders should remain linear on unclosed tags");
});

test("stripImagePlaceholders protects Markdown fenced code blocks (inCodeFence) and dedupes doubled captions", () => {
  const withBacktickFence = [
    '外部标签：<StyleElicitation /><Image src="image_generation_content/123"/>',
    "```xml",
    '<Image src="image_generation_content/keep_me"/>',
    "<StyleElicitation />",
    "```",
    "外部正文保留。",
  ].join("\n");
  assert.equal(
    stripImagePlaceholders(withBacktickFence),
    [
      "外部标签：",
      "```xml",
      '<Image src="image_generation_content/keep_me"/>',
      "<StyleElicitation />",
      "```",
      "外部正文保留。",
    ].join("\n"),
  );

  const withTildeFence = [
    "~~~html",
    "<StyleElicitation>keep inside tilde</StyleElicitation>",
    "https://googleusercontent.com/image_generation_content/keep_url",
    "~~~",
    "<StyleElicitation />",
  ].join("\n");
  assert.equal(
    stripImagePlaceholders(withTildeFence),
    [
      "~~~html",
      "<StyleElicitation>keep inside tilde</StyleElicitation>",
      "https://googleusercontent.com/image_generation_content/keep_url",
      "~~~",
    ].join("\n"),
  );

  assert.equal(dedupeRepeatedText("Here is your generated image.Here is your generated image."), "Here is your generated image.");
  assert.equal(dedupeRepeatedText("已为你生成四宫格拼贴图。\n\n已为你生成四宫格拼贴图。"), "已为你生成四宫格拼贴图。");
  assert.equal(dedupeRepeatedText("Line 1\nLine 2\n\nLine 1\nLine 2"), "Line 1\nLine 2");
  assert.equal(dedupeRepeatedText("短文本"), "短文本");
  assert.equal(dedupeRepeatedText("abababababab"), "abababababab");
  assert.equal(stripImagePlaceholders("图片已生成完成。\n图片已生成完成。\n<StyleElicitation />"), "图片已生成完成。");
});

test("parseGeminiProcessSessionFrames ignores template gallery and user avatar URLs without leaking to citations", () => {
  const tplUrl = "https://www.gstatic.com/bard-robin-zs/media_gen_templates/image_templates/apple.png";
  const avatarUrl = "https://lh3.googleusercontent.com/a/ACg8ocAvatar123=w128-h128";
  const ogwUrl = "https://lh3.googleusercontent.com/ogw/ADea4IAvatar456=s64-c-mo";
  const sslGstaticUrl = "https://ssl.gstatic.com/ui/v1/icons/mail/rfr/logo.png";
  const realImgUrl = "https://lh3.googleusercontent.com/gg-dl/real-generated-image";
  const realCitationUrl = "https://example.com/reference-article";
  const cand = Buffer.concat([
    protoBytes(1, "rc_tpl"),
    protoBytes(2, protoBytes(1, "done")),
    protoBytes(12, protoBytes(1, tplUrl)),
    protoBytes(13, protoBytes(1, avatarUrl)),
    protoBytes(14, protoBytes(1, realImgUrl)),
    protoBytes(15, protoBytes(1, ogwUrl)),
    protoBytes(16, protoBytes(1, sslGstaticUrl)),
    protoBytes(17, protoBytes(1, realCitationUrl)),
  ]);
  const payload = Buffer.concat([protoBytes(5, cand)]);
  const envelope = protoBytes(
    2,
    Buffer.concat([
      protoVarint(1, 5),
      protoBytes(7, protoBytes(1, protoBytes(4, protoBytes(4, payload)))),
    ]),
  );
  const parsed = parseGeminiProcessSessionFrames(`100\n[[1,[${JSON.stringify(envelope.toString("base64"))}]]]\n`);
  assert.deepEqual(parsed.images, [{ url: realImgUrl }]);
  assert.deepEqual(parsed.citations, [{ url: realCitationUrl }]);
});

test("parseGeminiStreamGenerate and parseGeminiChannelFrames filter avatars and template URLs via dedupeImages", () => {
  const tplUrl = "https://www.gstatic.com/bard-robin-zs/media_gen_templates/image_templates/apple.png";
  const avatarUrl = "https://lh3.googleusercontent.com/a/ACg8ocAvatar123=w128-h128";
  const ogwUrl = "https://lh3.googleusercontent.com/ogw/ADea4IAvatar456=s64-c-mo";
  const sslGstaticUrl = "https://ssl.gstatic.com/ui/v1/icons/mail/rfr/logo.png";
  const realStreamImg = "https://lh3.googleusercontent.com/gg-dl/real-stream-img";
  const realChannelImg = "https://lh3.googleusercontent.com/gg-dl/real-channel-img";

  const streamInner = JSON.stringify([
    null,
    ["c_stream_filter", "r_1"],
    null,
    null,
    [
      [
        "rc_1",
        ["Here is your image."],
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
        [
          [avatarUrl, "avatar"],
          [tplUrl, "template"],
          [realStreamImg, "real"],
        ],
      ],
    ],
  ]);
  const streamRaw = `)]}'\n\n99\n${JSON.stringify([["wrb.fr", null, streamInner]])}\n`;
  const streamParsed = parseGeminiStreamGenerate(streamRaw);
  assert.deepEqual(streamParsed.images, [{ url: realStreamImg, alt: "real" }]);
  assert.deepEqual(streamParsed.citations, []);

  const channelRaw = [
    `data: ${JSON.stringify({
      delta: "done",
      images: [{ url: avatarUrl }, { url: ogwUrl }, { url: tplUrl }, { url: sslGstaticUrl }, { url: realChannelImg }],
      citations: [{ url: tplUrl }, { url: avatarUrl }, { url: sslGstaticUrl }, { url: "https://example.com/ok" }],
    })}`,
  ].join("\n");
  const channelParsed = parseGeminiChannelFrames(channelRaw);
  assert.deepEqual(channelParsed.images, [{ url: realChannelImg }]);
  assert.deepEqual(channelParsed.citations, [{ url: "https://example.com/ok" }]);
});
