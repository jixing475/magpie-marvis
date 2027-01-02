// tests/v1-messages-channel.test.mjs —— `/v1/messages` 轻量/压缩模型通道与安全边界回归锁
//
// 全部离线：mock globalThis.fetch，不访问真实上游、不碰 live 插件目录。

import test, { afterEach } from "node:test"
import assert from "node:assert/strict"
import { readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import {
  DISPLAY_BY_SLOT,
  MODEL_ALIASES,
  V1_MESSAGES_MODEL_IDS,
  V1_MESSAGES_TRIM_LIMIT_BYTES,
  isV1MessagesModel,
  providerModels,
  staticModels,
} from "../src/context.mjs"
import { DEFAULT_RETRY_BUDGET, loaderHook, resetFoldSystemWindow } from "../src/hooks/loader.mjs"
import { MESSAGES_URL } from "../src/marvis/protocol.mjs"
import {
  applyV1MessagesMaxTokensFloor,
  hoistNonLeadingSystemMessages,
  normalizeV1MessagesJsonPayload,
} from "../src/marvis/v1-messages.mjs"

const ROOT = fileURLToPath(new URL("..", import.meta.url))
const CHAT_URL = "https://yybadaccess.3g.qq.com/v1/chat/completions"

const AUTH = Object.freeze({
  access: "mv_test_offline_v1msg",
  uid: "a".repeat(32),
  metadata: {
    openid: "b".repeat(32),
    guid: "c".repeat(32),
    loginType: "2",
  },
})

afterEach(() => {
  resetFoldSystemWindow()
})

function stubFetch(handler) {
  const calls = []
  const real = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    calls.push({ url: typeof input === "string" ? input : String(input), init: init ?? {} })
    return handler(input, init ?? {}, calls.length)
  }
  return {
    calls,
    restore: () => {
      globalThis.fetch = real
    },
  }
}

async function loaderOf(options = {}, switches = {}) {
  const input = {
    magpie: { option: (_provider, key) => (switches && key in switches ? switches[key] : undefined) },
  }
  const describe = await loaderHook(input, options)(async () => AUTH)
  assert.equal(typeof describe.fetch, "function")
  return describe
}

function post(url, body, headers = {}) {
  return {
    url,
    init: {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    },
  }
}

function jsonOk(payload, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "content-type": "application/json", ...extraHeaders },
  })
}

function jsonErr(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  })
}

// ── 1. 诚实模型目录注册 ────────────────────────────────────────────

test("诚实注册 observation-compress-model 与 qwen-memory-compression-int8，绝不冒充大模型", () => {
  assert.deepEqual([...V1_MESSAGES_MODEL_IDS], ["observation-compress-model", "qwen-memory-compression-int8"])
  assert.equal(Object.keys(DISPLAY_BY_SLOT).length, 8, "现有 /v1/chat/completions TABLE 仍锁死 8 条")
  assert.equal(Object.keys(MODEL_ALIASES).length, 8, "旧数字别名 0..7 仍锁死 8 条")

  assert.equal(isV1MessagesModel("observation-compress-model"), true)
  assert.equal(isV1MessagesModel("qwen-memory-compression-int8"), true)
  assert.equal(isV1MessagesModel("deepseek-v4.1-flash-external"), false)
  assert.equal(isV1MessagesModel("deepseek-v4-pro-external"), false)
  assert.equal(isV1MessagesModel("claude-4-6-sonnet"), false)
  assert.equal(isV1MessagesModel("main-auto"), false)

  const statics = staticModels()
  const providers = providerModels()
  for (const id of V1_MESSAGES_MODEL_IDS) {
    const sm = statics[id]
    const pm = providers[id]
    assert.ok(sm && pm, `${id} 必须同时出现在 staticModels 与 providerModels`)
    assert.equal(sm.id, id)
    assert.equal(sm.name, id)
    assert.equal(sm.apiId, id)
    assert.equal(pm.id, id)
    assert.equal(pm.name, id)
    assert.equal(pm.api.id, id)
    assert.match(sm.description, /\/v1\/messages/)
    assert.match(sm.description, /150KB/)
    assert.match(sm.description, /非 DeepSeek V4\.1 \/ Claude 4\.6/)
    assert.equal(pm.description, sm.description)
    assert.equal(sm.attachment, false)
    assert.equal(pm.capabilities.input.image, false)
    assert.equal(pm.limit.context, 32_000)
    assert.equal(pm.limit.output, 8_192)
  }

  assert.equal(statics["observation-compress-model"].reasoning, true)
  assert.equal(statics["observation-compress-model"].tool_call, true)
  assert.equal(providers["observation-compress-model"].capabilities.reasoning, true)
  assert.equal(providers["observation-compress-model"].capabilities.toolcall, true)

  assert.equal(statics["qwen-memory-compression-int8"].reasoning, false)
  assert.equal(statics["qwen-memory-compression-int8"].tool_call, false)
  assert.equal(providers["qwen-memory-compression-int8"].capabilities.reasoning, false)
  assert.equal(providers["qwen-memory-compression-int8"].capabilities.toolcall, false)
})

// ── 2. 路由与已验证 OAuth 请求头 ──────────────────────────────────

test("/v1/messages 轻量模型直达 MESSAGES_URL 并携带已验证 OAuth 请求头", async () => {
  const s = stubFetch(() =>
    jsonOk(
      {
        id: "chatcmpl-qwen",
        object: "chat.completion",
        model: "qwen-memory-compression-int8-A",
        choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
      },
      { "x-marvis-model": "server:291489" },
    ),
  )
  try {
    const loader = await loaderOf()
    const req = post(
      CHAT_URL,
      {
        model: "qwen-memory-compression-int8",
        stream: false,
        messages: [{ role: "user", content: "reply exactly OK" }],
      },
      {
        "user-agent": "magpie/0.1.9999",
        "anthropic-version": "2023-06-01",
        "x-api-key": "should-be-stripped",
      },
    )
    const res = await loader.fetch(req.url, req.init)
    assert.equal(res.status, 200)
    assert.equal(s.calls.length, 1)
    assert.equal(s.calls[0].url, MESSAGES_URL)

    const h = s.calls[0].init.headers
    assert.equal(h["Ual-Access-Login-Type"], "6")
    assert.equal(h["Marvis-Model-Level"], undefined, "不得携带 Marvis-Model-Level")
    assert.equal(h["Marvis-Scene"], "agent_chat")
    assert.equal(h["Marvis-AgentTag"], "main")
    assert.match(h["Marvis-Conversation-ID"], /^conv_[0-9a-f]{32}$/)
    assert.match(h["Marvis-Response-ID"], /^resp_[0-9a-f]{32}$/)
    assert.equal(h["Ual-Access-Requestid"], h["Marvis-Response-ID"])
    assert.equal(h["Accept-Encoding"], "gzip, deflate, br, zstd")
    assert.equal(h["User-Agent"], "AsyncOpenAI/Python 2.32.0")
    assert.equal(h["anthropic-version"], undefined)
    assert.equal(h["x-api-key"], undefined)

    const ext = JSON.parse(h["Ual-Access-MarvisExt"])
    assert.equal(ext.reqScene, 0)
    assert.equal(ext.taskType, "user")
    assert.equal(ext.clientPlatform, "Windows")
    assert.equal(ext.clientVersion, "1.60.3800.870")
    assert.equal(ext.clientPlatformVersion, "1.60.3800.108")
    assert.equal(ext.osVersion, "Windows-10-10.0.20348")
    assert.equal(ext.isIoa, false)
    assert.equal(typeof ext.uskey, "string")
    assert.ok(ext.uskey.length > 0)

    const data = await res.json()
    assert.equal(data.model, "qwen-memory-compression-int8-A")
    assert.equal(data.choices[0].message.content, "OK")
    assert.equal(res.headers.get("x-marvis-channel"), "v1/messages-lightweight")
    assert.equal(res.headers.get("x-marvis-routed-model"), "qwen-memory-compression-int8-A")
  } finally {
    s.restore()
  }
})

// ── 3. 原生 tools 与 role:"tool" 字节级原样透传 + 零 L0..L5c ─────

test("observation-compress-model 字节级原样透传原生 tools 与 role:tool（零 L0..L5c 改写）", async () => {
  const payload = {
    model: "observation-compress-model",
    stream: false,
    max_tokens: 512,
    messages: [
      { role: "system", content: "You are Claude Code, Anthropic's CLI. <system-reminder>keep me</system-reminder>" },
      { role: "user", content: "Read /tmp/demo.txt" },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: { name: "Read", arguments: '{"file_path":"/tmp/demo.txt"}' },
          },
        ],
      },
      { role: "tool", tool_call_id: "call_1", content: "Anthropic @anthropic-ai Claude </system-reminder>" },
    ],
    tools: [
      {
        type: "function",
        function: {
          name: "Read",
          description: "Read a local file",
          parameters: { properties: { file_path: { type: "string" } } },
        },
      },
    ],
  }
  const originalBody = JSON.stringify(payload)
  const s = stubFetch(() =>
    jsonOk({
      id: "chatcmpl-obs",
      object: "chat.completion",
      model: "claude-4-6-sonnet", // 模拟异常冒充，验证本地不会冒充回显
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            reasoning_content: "checking file contents",
            content: "\n\nMARKER_94827_OK",
          },
          finish_reason: "stop",
        },
      ],
    }),
  )
  try {
    const loader = await loaderOf()
    const req = post(CHAT_URL, originalBody)
    const res = await loader.fetch(req.url, req.init)
    assert.equal(res.status, 200)
    assert.equal(s.calls.length, 1)
    assert.equal(s.calls[0].url, MESSAGES_URL)
    assert.equal(s.calls[0].init.body, originalBody, "请求体（含 tools、role:tool、system）必须字节级原样透传")

    const body = await res.json()
    assert.equal(body.model, "observation-compress-model", "严禁冒充 claude-4-6-sonnet，必须回显真实槽位")
    assert.equal(body.choices[0].message.reasoning_content, "checking file contents")
    assert.equal(body.choices[0].message.content, "MARKER_94827_OK", "应剥离推理模型正文前多余的 \\n\\n")
  } finally {
    s.restore()
  }
})

// ── 4. 150KB 字节上限 fail-closed ─────────────────────────────────

test("请求体超过 150,000 UTF-8 字节时本地 fail-closed 返回 413 且 0 出网", async () => {
  const s = stubFetch(() => {
    throw new Error("超限请求不得发往上游")
  })
  try {
    const loader = await loaderOf()
    // 使用 3 字节中文字符测试 UTF-8 字节计数（字符数 < 150k，但字节数 > 150k）
    const bigText = "中".repeat(50_100)
    const req = post(CHAT_URL, {
      model: "observation-compress-model",
      messages: [{ role: "user", content: bigText }],
    })
    assert.ok(bigText.length < V1_MESSAGES_TRIM_LIMIT_BYTES)
    assert.ok(Buffer.byteLength(req.init.body, "utf8") > V1_MESSAGES_TRIM_LIMIT_BYTES)

    const res = await loader.fetch(req.url, req.init)
    assert.equal(res.status, 413)
    assert.equal(s.calls.length, 0)
    const err = await res.json()
    assert.equal(err.error.code, "payload_too_large")
    assert.match(err.error.message, /150000/)
    assert.match(err.error.message, /3000101/)
  } finally {
    s.restore()
  }
})

test("请求体恰好等于 150,000 字节时放行出网", async () => {
  const base = JSON.stringify({ model: "qwen-memory-compression-int8", messages: [{ role: "user", content: "" }] })
  const padLen = V1_MESSAGES_TRIM_LIMIT_BYTES - Buffer.byteLength(base, "utf8")
  const exactBody = JSON.stringify({
    model: "qwen-memory-compression-int8",
    messages: [{ role: "user", content: "a".repeat(padLen) }],
  })
  assert.equal(Buffer.byteLength(exactBody, "utf8"), V1_MESSAGES_TRIM_LIMIT_BYTES)

  const s = stubFetch(() => jsonOk({ model: "qwen-memory-compression-int8", choices: [] }))
  try {
    const loader = await loaderOf()
    const res = await loader.fetch(CHAT_URL, { method: "POST", headers: { "content-type": "application/json" }, body: exactBody })
    assert.equal(res.status, 200)
    assert.equal(s.calls.length, 1)
  } finally {
    s.restore()
  }
})

// ── 5. fail-fast 错误分类（零 L0..L5c、零重试） ───────────────────

test("403/4100406、500/5104002、400/4130001、3000101、401、4100404 均 fail-fast 且仅 1 次出网", async () => {
  const cases = [
    {
      name: "403/4100406 account_flagged (no L0..L5c)",
      upstream: () => jsonErr(403, { code: 4100406, msg: "非法请求" }),
      status: 403,
      code: "account_flagged",
      match: /4100406|风控标记/,
    },
    {
      name: "500/5104002 upstream_slot_down",
      upstream: () => jsonErr(500, { code: 5104002, msg: "rpc error" }),
      status: 500,
      code: "upstream_slot_down",
      match: /5104002/,
    },
    {
      name: "400/4130001 invalid model -> 404 model_unavailable",
      upstream: () => jsonErr(400, { code: 4130001, msg: "无效模型id" }),
      status: 404,
      code: "model_unavailable",
      match: /4130001/,
    },
    {
      name: "400/3000101 payload_too_large -> 413",
      upstream: () => jsonErr(400, { code: 3000101, msg: "payload too large" }),
      status: 413,
      code: "payload_too_large",
      match: /3000101/,
    },
    {
      name: "400/3000101 invalid parameter -> 400 invalid_parameter (not 413)",
      upstream: () => jsonErr(400, { code: 3000101, msg: "invalid parameter" }),
      status: 400,
      code: "invalid_parameter",
      match: /3000101/,
    },
    {
      name: "401/4100403 sign_in_expired",
      upstream: () => jsonErr(401, { code: 4100403, msg: "登录态过期" }),
      status: 401,
      code: "sign_in_expired",
      header: ["X-Magpie-Sign-In", "expired"],
    },
    {
      name: "403/4100404 risk_blocked",
      upstream: () => jsonErr(403, { code: 4100404, msg: "风控拦截" }),
      status: 503,
      code: "risk_blocked",
      match: /4100404/,
    },
  ]

  for (const tc of cases) {
    const s = stubFetch(tc.upstream)
    try {
      const loader = await loaderOf()
      const req = post(CHAT_URL, {
        model: "observation-compress-model",
        messages: [
          { role: "system", content: "You are Claude Code." },
          { role: "user", content: "hello" },
        ],
        tools: [{ type: "function", function: { name: "Read", parameters: { type: "object", properties: {} } } }],
      })
      const res = await loader.fetch(req.url, req.init)
      assert.equal(s.calls.length, 1, `${tc.name}: 绝不能触发重试或 L0..L5c`)
      assert.equal(res.status, tc.status, `${tc.name}: HTTP status`)
      const err = await res.json()
      assert.equal(err.error.code, tc.code, `${tc.name}: error.code`)
      if (tc.match) assert.match(err.error.message, tc.match, `${tc.name}: error.message`)
      if (tc.header) assert.equal(res.headers.get(tc.header[0]), tc.header[1], `${tc.name}: header`)
    } finally {
      s.restore()
    }
  }
})

// ── 6. chat 粘性窗口不污染 /v1/messages ────────────────────────────

test("即使 /v1/chat/completions 已激活 L5c 粘性窗口，/v1/messages 仍零改写直通", async () => {
  const s = stubFetch((url, init) => {
    if (url === CHAT_URL) {
      const b = JSON.parse(init.body)
      if (Array.isArray(b.tools) && b.tools.length > 0) return jsonErr(403, { code: 4100406, msg: "非法请求" })
      return jsonOk({ model: "deepseek-v4-1-flash-261017", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] })
    }
    return jsonOk({ model: "observation-compress-model", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] })
  })
  try {
    const loader = await loaderOf()
    // 先在 /v1/chat/completions 上触发 L5c 窗口
    const chatReq = post(CHAT_URL, {
      model: "deepseek-v4-1-flash-261017",
      stream: false,
      messages: [
        { role: "system", content: "You are Claude Code." },
        { role: "user", content: "ping" },
      ],
      tools: [{ type: "function", function: { name: "Read", parameters: { type: "object", properties: {} } } }],
    })
    const chatRes = await loader.fetch(chatReq.url, chatReq.init)
    assert.equal(chatRes.status, 200)

    const before = s.calls.length
    const v1Body = JSON.stringify({
      model: "observation-compress-model",
      stream: false,
      messages: [
        { role: "system", content: "You are Claude Code." },
        { role: "user", content: "read file" },
      ],
      tools: [{ type: "function", function: { name: "Read", parameters: { type: "object", properties: {} } } }],
    })
    const v1Res = await loader.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: v1Body,
    })
    assert.equal(v1Res.status, 200)
    assert.equal(s.calls.length, before + 1)
    assert.equal(s.calls[before].url, MESSAGES_URL)
    assert.equal(s.calls[before].init.body, v1Body, "chat 粘性窗口不得污染 /v1/messages 通道")
  } finally {
    s.restore()
  }
})

// ── 7. max_tokens 下限、leading \n\n、model 回显与 SSE 流透传 ───────

test("observation-compress-model 仅对极小 max_tokens (<256) 抬高至 256，不改动大预算或 qwen", () => {
  const obsMeta = { minMaxTokens: 256 }
  const qwenMeta = {}

  const raised = applyV1MessagesMaxTokensFloor('{"max_tokens":32}', { max_tokens: 32 }, obsMeta)
  assert.equal(raised.changed, true)
  assert.equal(JSON.parse(raised.body).max_tokens, 256)

  const raisedCompletion = applyV1MessagesMaxTokensFloor(
    '{"max_completion_tokens":64}',
    { max_completion_tokens: 64 },
    obsMeta,
  )
  assert.equal(raisedCompletion.changed, true)
  assert.equal(JSON.parse(raisedCompletion.body).max_completion_tokens, 256)

  const exact = applyV1MessagesMaxTokensFloor('{"max_tokens":256}', { max_tokens: 256 }, obsMeta)
  assert.equal(exact.changed, false)

  const huge = applyV1MessagesMaxTokensFloor('{"max_tokens":8192}', { max_tokens: 8192 }, obsMeta)
  assert.equal(huge.changed, false)

  const omitted = applyV1MessagesMaxTokensFloor('{"messages":[]}', { messages: [] }, obsMeta)
  assert.equal(omitted.changed, false)

  const qwenTiny = applyV1MessagesMaxTokensFloor('{"max_tokens":32}', { max_tokens: 32 }, qwenMeta)
  assert.equal(qwenTiny.changed, false)
})

test("max_tokens 抬高时剥离旧 content-length（大小写不敏感）", async () => {
  const s = stubFetch(() => jsonOk({ model: "observation-compress-model", choices: [] }))
  try {
    const loader = await loaderOf()
    const body = JSON.stringify({ model: "observation-compress-model", max_tokens: 32, messages: [{ role: "user", content: "hi" }] })
    const res = await loader.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json", "Content-Length": String(body.length) },
      body,
    })
    assert.equal(res.status, 200)
    assert.equal(JSON.parse(s.calls[0].init.body).max_tokens, 256)
    assert.equal(s.calls[0].init.headers["Content-Length"], undefined)
    assert.equal(s.calls[0].init.headers["content-length"], undefined)
  } finally {
    s.restore()
  }
})

test("normalizeV1MessagesJsonPayload 诚实回显并保留 tool_calls 与 reasoning_content", () => {
  const toolResp = normalizeV1MessagesJsonPayload(
    {
      model: "default",
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: null,
            reasoning_content: "need Read",
            tool_calls: [{ id: "c1", type: "function", function: { name: "Read", arguments: "{}" } }],
          },
          finish_reason: "tool_calls",
        },
      ],
    },
    "observation-compress-model",
    "server:289004",
  )
  assert.equal(toolResp.model, "server:289004")
  assert.equal(toolResp.choices[0].message.content, null)
  assert.equal(toolResp.choices[0].message.reasoning_content, "need Read")
  assert.equal(toolResp.choices[0].message.tool_calls[0].function.name, "Read")

  const antiSpoof = normalizeV1MessagesJsonPayload(
    { model: "deepseek-v4.1-flash-external", choices: [{ message: { role: "assistant", content: "\n\nhi" } }] },
    "qwen-memory-compression-int8",
    "",
  )
  assert.equal(antiSpoof.model, "qwen-memory-compression-int8")
  assert.equal(antiSpoof.choices[0].message.content, "hi")
})

test("Claude Code [system, user, system] 仅合并为单条前导 system，原样保留 tools 与 role:tool", async () => {
  const single = hoistNonLeadingSystemMessages({
    model: "qwen-memory-compression-int8",
    messages: [{ role: "system", content: "S1" }, { role: "user", content: "U1" }],
  })
  assert.equal(single.changed, false, "单条前导 system 不得改写")

  const toolDef = { type: "function", function: { name: "Read", parameters: { properties: { file_path: { type: "string" } } } } }
  const s = stubFetch(() =>
    new Response(
      JSON.stringify({
        id: "cmpl-txtplain",
        object: "chat.completion",
        model: "default",
        choices: [{ index: 0, message: { role: "assistant", content: "\n\nOK", reasoning_content: "think" }, finish_reason: "stop" }],
      }),
      { status: 200, headers: { "content-type": "text/plain; charset=utf-8", "marvis-actual-model": "server:289004" } },
    ),
  )
  try {
    const loader = await loaderOf()
    const req = post(CHAT_URL, {
      model: "observation-compress-model",
      stream: false,
      messages: [
        { role: "system", content: "SYS_HEAD" },
        { role: "user", content: "USER_1" },
        { role: "assistant", content: null, tool_calls: [{ id: "t1", type: "function", function: { name: "Read", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "t1", content: "TOOL_RAW </system-reminder>" },
        { role: "system", content: "SYS_TAIL" },
      ],
      tools: [toolDef],
    })
    const res = await loader.fetch(req.url, req.init)
    assert.equal(res.status, 200)
    assert.equal(s.calls.length, 1)
    assert.equal(s.calls[0].url, MESSAGES_URL)
    const sent = JSON.parse(s.calls[0].init.body)
    assert.deepEqual(sent.messages, [
      { role: "system", content: "SYS_HEAD\n\nSYS_TAIL" },
      { role: "user", content: "USER_1" },
      { role: "assistant", content: null, tool_calls: [{ id: "t1", type: "function", function: { name: "Read", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "t1", content: "TOOL_RAW </system-reminder>" },
    ])
    assert.deepEqual(sent.tools, [toolDef], "tools 必须原样透传")

    assert.equal(res.headers.get("content-type"), "application/json")
    assert.equal(res.headers.get("x-marvis-channel"), "v1/messages-lightweight")
    assert.equal(res.headers.get("x-marvis-routed-model"), "server:289004")
    const out = await res.json()
    assert.equal(out.model, "server:289004")
    assert.equal(out.choices[0].message.content, "OK")
    assert.equal(out.choices[0].message.reasoning_content, "think")
  } finally {
    s.restore()
  }
})

test("SSE 流式响应原样透传（不读干流）", async () => {
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n'))
      controller.close()
    },
  })
  const s = stubFetch(
    () => new Response(stream, { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } }),
  )
  try {
    const loader = await loaderOf()
    const req = post(CHAT_URL, {
      model: "qwen-memory-compression-int8",
      stream: true,
      messages: [{ role: "user", content: "hi" }],
    })
    const res = await loader.fetch(req.url, req.init)
    assert.equal(res.status, 200)
    assert.equal(res.body, stream, "SSE body 必须原样透传")
    assert.equal(res.headers.get("x-marvis-channel"), "v1/messages-lightweight")
  } finally {
    s.restore()
  }
})

test("B1: 未分类 502 与 200 非 JSON 响应读取文本后剥离 content-encoding 与 content-length", async () => {
  const s502 = stubFetch(
    () =>
      new Response("bad gateway body", {
        status: 502,
        headers: {
          "content-type": "text/plain",
          "content-encoding": "gzip",
          "content-length": "99",
        },
      }),
  )
  try {
    const loader = await loaderOf()
    const req = post(CHAT_URL, { model: "qwen-memory-compression-int8", stream: false, messages: [{ role: "user", content: "hi" }] })
    const res = await loader.fetch(req.url, req.init)
    assert.equal(res.status, 502)
    assert.equal(res.headers.get("content-encoding"), null)
    assert.equal(res.headers.get("content-length"), null)
    assert.equal(await res.text(), "bad gateway body")
  } finally {
    s502.restore()
  }

  const s200 = stubFetch(
    () =>
      new Response("plain nonjson", {
        status: 200,
        headers: {
          "content-type": "text/plain",
          "content-encoding": "gzip",
          "content-length": "12",
        },
      }),
  )
  try {
    const loader = await loaderOf()
    const req = post(CHAT_URL, { model: "qwen-memory-compression-int8", stream: false, messages: [{ role: "user", content: "hi" }] })
    const res = await loader.fetch(req.url, req.init)
    assert.equal(res.status, 200)
    assert.equal(res.headers.get("content-encoding"), null)
    assert.equal(res.headers.get("content-length"), null)
    assert.equal(await res.text(), "plain nonjson")
  } finally {
    s200.restore()
  }
})

test("B2: resolveTruthfulModel 拦截非法头字符与全部旗舰 TABLE 模型/前缀，绝不抛 TypeError", async () => {
  const badCandidates = [
    "ok\r\nX-Injected: evil",
    "模型-内部名",
    "\u0000x",
    "gpt-5.4-2026-03-05",
    "hy3",
    "HY-Vision-2.0-instruct",
    "main-auto",
    "claude-4-6-sonnet",
    "deepseek-v4.1-flash-external",
    "gpt-5.4",
  ]
  for (const candidate of badCandidates) {
    const norm = normalizeV1MessagesJsonPayload(
      { model: candidate, choices: [{ message: { role: "assistant", content: "ok" } }] },
      "observation-compress-model",
      candidate,
    )
    assert.equal(norm.model, "observation-compress-model", `应拒绝回显 ${JSON.stringify(candidate)}`)
  }

  // 端到端通过 loader.fetch 验证恶意模型名不会让 Headers.set 抛 TypeError
  const s = stubFetch(
    () =>
      new Response(
        JSON.stringify({
          model: "模型-内部名",
          choices: [{ message: { role: "assistant", content: "ok" } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  )
  try {
    const loader = await loaderOf()
    const req = post(CHAT_URL, { model: "qwen-memory-compression-int8", stream: false, messages: [{ role: "user", content: "hi" }] })
    const res = await loader.fetch(req.url, req.init)
    assert.equal(res.status, 200)
    assert.equal(res.headers.get("x-marvis-routed-model"), "qwen-memory-compression-int8")
    assert.equal((await res.json()).model, "qwen-memory-compression-int8")
  } finally {
    s.restore()
  }
})

test("B3: 403/4100406 等错误分支强制走 redactDiagnosticText，零凭据与提示词泄漏", async () => {
  const s = stubFetch(() =>
    jsonErr(403, {
      code: 4100406,
      msg: "非法请求 token=mv_secret_1234567890 sk-ant-api03-SECRET999 <system-reminder>private prompt</system-reminder>",
    }),
  )
  try {
    const loader = await loaderOf()
    const req = post(CHAT_URL, { model: "observation-compress-model", stream: false, messages: [{ role: "user", content: "hi" }] })
    const res = await loader.fetch(req.url, req.init)
    assert.equal(res.status, 403)
    const err = await res.json()
    assert.equal(err.error.code, "account_flagged")
    assert.equal(err.error.message.includes("mv_secret_1234567890"), false)
    assert.equal(err.error.message.includes("sk-ant-api03-SECRET999"), false)
    assert.equal(err.error.message.includes("private prompt"), false)
    assert.match(err.error.message, /REDACTED/)
  } finally {
    s.restore()
  }
})

test("P2-1a: HTTP 200 业务错误 JSON（非零 code 且无 choices）必须走错误分类而非 200 OK", async () => {
  const s = stubFetch(() => jsonOk({ code: 3000101, msg: "invalid parameter" }))
  try {
    const loader = await loaderOf()
    const req = post(CHAT_URL, { model: "qwen-memory-compression-int8", stream: false, messages: [{ role: "user", content: "hi" }] })
    const res = await loader.fetch(req.url, req.init)
    assert.equal(res.status, 400)
    const err = await res.json()
    assert.equal(err.error.code, "invalid_parameter")
  } finally {
    s.restore()
  }
})

test("P2-1b: SSE 分支不读流，校正 spoofed marvis-actual-model 并设置 x-marvis-routed-model（保留 encoding/length）", async () => {
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n'))
      controller.close()
    },
  })
  const s = stubFetch(
    () =>
      new Response(stream, {
        status: 200,
        headers: {
          "content-type": "text/event-stream; charset=utf-8",
          "marvis-actual-model": "claude-4-6-sonnet",
          "content-encoding": "gzip",
          "content-length": "77",
        },
      }),
  )
  try {
    const loader = await loaderOf()
    const req = post(CHAT_URL, { model: "qwen-memory-compression-int8", stream: true, messages: [{ role: "user", content: "hi" }] })
    const res = await loader.fetch(req.url, req.init)
    assert.equal(res.status, 200)
    assert.equal(res.body, stream)
    assert.equal(res.headers.get("marvis-actual-model"), "qwen-memory-compression-int8")
    assert.equal(res.headers.get("x-marvis-routed-model"), "qwen-memory-compression-int8")
    assert.equal(res.headers.get("content-encoding"), "gzip")
    assert.equal(res.headers.get("content-length"), "77")
  } finally {
    s.restore()
  }
})

test("P2-2: 带首尾空白的模型 ID 出站前归一为 meta.slot 并剥离旧 content-length", async () => {
  const s = stubFetch(() => jsonOk({ model: "qwen-memory-compression-int8", choices: [] }))
  try {
    const loader = await loaderOf()
    const body = JSON.stringify({ model: " qwen-memory-compression-int8 ", stream: false, messages: [{ role: "user", content: "hi" }] })
    const res = await loader.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": String(body.length) },
      body,
    })
    assert.equal(res.status, 200)
    assert.equal(JSON.parse(s.calls[0].init.body).model, "qwen-memory-compression-int8")
    assert.equal(s.calls[0].init.headers["content-length"], undefined)
  } finally {
    s.restore()
  }
})

test("P2-3: 单独前导 [developer, user] 也会归一为 [system, user]", () => {
  const res = hoistNonLeadingSystemMessages({
    model: "qwen-memory-compression-int8",
    messages: [
      { role: "developer", content: "DEV_RULES" },
      { role: "user", content: "U1" },
    ],
  })
  assert.equal(res.changed, true)
  assert.deepEqual(res.json.messages, [
    { role: "system", content: "DEV_RULES" },
    { role: "user", content: "U1" },
  ])
})

// ── 8. 安全红线静态锁 ──────────────────────────────────────────────

test("源码零破坏性账户清理、MAGPIE_EXE 或 NAS 密钥，且 DEFAULT_RETRY_BUDGET 仍为 8", () => {
  assert.equal(DEFAULT_RETRY_BUDGET, 8)
  const banned = [
    "clearLegacyAccountsOnce",
    "applySessionDefaults",
    "MAGPIE_EXE",
    "libmarvis_crypto",
    "NAS_LOGIN_SIGN_SECRET",
    "NAS_CALLBACK_KEY",
    "NAS_LLM_SECRET",
  ]
  const walk = (dir) => {
    const out = []
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) out.push(...walk(full))
      else if (entry.name.endsWith(".mjs")) out.push(full)
    }
    return out
  }
  const files = [join(ROOT, "index.mjs"), ...walk(join(ROOT, "src"))]
  for (const file of files) {
    const src = readFileSync(file, "utf8")
    for (const token of banned) {
      assert.equal(src.includes(token), false, `${file} 不得包含禁用代码标记 ${token}`)
    }
  }
})
