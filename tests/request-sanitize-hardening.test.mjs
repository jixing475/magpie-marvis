// tests/request-sanitize-hardening.test.mjs —— 0.3.8 B2 / B3 / P2-1 回归锁：
//   · CLI 参数值、行内反引号与围栏代码块里的 Claude/OpenCode 不被误改
//   · 插件折叠 <system> 块支持嵌套字面 </system> 全量清洗，且不误改用户正文里的字面标签
//   · 官方顶层字段白名单按 /v1/messages、/v1/responses 端点区分
//   · 折叠中途 system/developer 后合并相邻 user 轮次，不产生连续 user

import test from "node:test"
import assert from "node:assert/strict"

import { scrubIdentityText, withCleanShell, withIdentityScrubbed } from "../src/marvis/request-sanitize.mjs"

const FALLBACK = "You are Marvis, Tencent's AI assistant."

// ─────────────────────────────────────────────────────────────
// B2 — 身份词清洗边界
// ─────────────────────────────────────────────────────────────

test("B2: CLI 参数值里的 claude 不被改写（--agent / --provider 等）", () => {
  const input = "派发 Worker 默认指定 --agent claude / --provider claude，禁止 --agent codex。"
  assert.equal(scrubIdentityText(input, FALLBACK), input)

  for (const s of [
    "--agent=claude --provider=claude --model=claude",
    "Use --agent opencode or --provider OpenCode for this run.",
    'spawn --agent "Claude Code" --provider claude',
  ]) {
    assert.equal(scrubIdentityText(s, FALLBACK), s, `CLI 参数不得被改写：${s}`)
  }
})

test("B2: 行内反引号与围栏代码块里的 Claude/OpenCode 不被改写", () => {
  for (const s of [
    "运行 `claude` 或 `opencode` 即可。",
    "Use `--provider claude` to route.",
    "```sh\nclaude --agent claude --provider opencode\n```",
    "```json\n{\"agent\":\"Claude\",\"provider\":\"OpenCode\"}\n```",
  ]) {
    assert.equal(scrubIdentityText(s, FALLBACK), s, `代码片段不得被改写：${s}`)
  }
})

test("B2: 普通文本里的独立 Claude/OpenCode 仍会被替换（未过度保护）", () => {
  assert.equal(scrubIdentityText("Claude can help with this.", FALLBACK), "the assistant can help with this.")
  assert.equal(scrubIdentityText("OpenCode is a client.", FALLBACK), "the coding assistant is a client.")
})

test("B2: 折叠 <system> 块内含嵌套字面 </system> 时整个外层块全量清洗", () => {
  const inlineNested = `<system>\nYou are Claude Code. Docs mention </system> literally, then Claude Code tail.\n</system>\n\nhello`
  const res = withIdentityScrubbed({ messages: [{ role: "user", content: inlineNested }] })
  assert.equal(res.changed, true)
  const out = res.json.messages[0].content
  assert.equal(/\bClaude\s+Code\b/i.test(out), false, "外层块尾部必须一并清洗")
  assert.ok(out.endsWith("\n\nhello"), "用户正文必须保留")
  assert.ok(out.includes("tail"), "尾部文本仍在但身份词已被替换")

  const lineNested = `<system>\nClaude Code head\n</system>\nstill Claude Code\n</system>\n\nhello`
  const res2 = withIdentityScrubbed({ messages: [{ role: "user", content: lineNested }] })
  const out2 = res2.json.messages[0].content
  assert.equal(/\bClaude\s+Code\b/i.test(out2), false)
  assert.ok(out2.endsWith("\n\nhello"))
})

test("B2: 普通用户正文里的字面 <system>Claude Code</system> 保持原样", () => {
  const prose = "Please explain the literal tag <system>Claude Code</system> in this prompt."
  const res = withIdentityScrubbed({ messages: [{ role: "user", content: prose }] })
  assert.equal(res.json.messages[0].content, prose)
  assert.equal(res.changed, false)
})

test("B2: 前导折叠 <system> 块被清洗，但紧随其后的用户正文字面标签不被改写", () => {
  const mixed = `<system>\nYou are Claude Code, Anthropic's CLI for Claude.\n</system>\n\nKeep the literal <system>Claude Code</system> in my notes.`
  const res = withIdentityScrubbed({ messages: [{ role: "user", content: mixed }] })
  const out = res.json.messages[0].content
  assert.ok(out.includes("Keep the literal <system>Claude Code</system> in my notes."), "用户正文里的字面标签必须原样保留")
  assert.equal(out.includes("Anthropic"), false, "插件注入的 system 块必须被清洗")
})

test("B2: 会话中途追加的尾部 <system> 块（含嵌套 </system>）全量清洗", () => {
  const trailing = "hello user\n\n<system>\nClaude Code note with </system> literal and Claude Code tail\n</system>"
  const res = withIdentityScrubbed({ messages: [{ role: "user", content: trailing }] })
  const out = res.json.messages[0].content
  assert.equal(/\bClaude\s+Code\b/i.test(out), false)
  assert.ok(out.startsWith("hello user\n\n<system>\n"))
  assert.ok(out.includes("literal and"))
})

// ─────────────────────────────────────────────────────────────
// B3 — 官方顶层字段白名单按端点拆分
// ─────────────────────────────────────────────────────────────

test("B3: /v1/messages 的 L4 保留 thinking / output_config / stop_sequences / top_k", () => {
  const payload = {
    model: "deepseek-v4-1-flash-261017",
    max_tokens: 1024,
    stream: false,
    system: "sys",
    messages: [{ role: "user", content: "hi" }],
    thinking: { type: "enabled", budget_tokens: 2048 },
    output_config: { effort: "high", format: { type: "json_schema", schema: { type: "object" } } },
    stop_sequences: ["STOP"],
    top_k: 40,
    user: "unofficial-wrapper",
  }
  const { json, changed, strippedTopKeys } = withCleanShell(payload, { endpointPath: "/v1/messages" })
  assert.equal(changed, true)
  assert.deepEqual(json.thinking, payload.thinking)
  assert.deepEqual(json.output_config, payload.output_config)
  assert.deepEqual(json.stop_sequences, ["STOP"])
  assert.equal(json.top_k, 40)
  assert.equal("user" in json, false)
  assert.ok(strippedTopKeys.includes("user"))
})

test("B3: /v1/responses 的 L4 保留 reasoning 与 text（含 text.format）", () => {
  const payload = {
    model: "deepseek-v4-1-flash-261017",
    input: "hi",
    stream: false,
    reasoning: { effort: "high", summary: "auto" },
    text: { format: { type: "json_schema", name: "out", schema: { type: "object" } } },
    reasoning_effort: "high",
    unsupported_envelope: true,
  }
  const { json, strippedTopKeys } = withCleanShell(payload, { endpointPath: "/v1/responses" })
  assert.deepEqual(json.reasoning, payload.reasoning)
  assert.deepEqual(json.text, payload.text)
  assert.equal("reasoning_effort" in json, false)
  assert.equal("unsupported_envelope" in json, false)
  assert.ok(strippedTopKeys.includes("unsupported_envelope"))
})

test("B3: /v1/chat/completions 仍剥离 thinking / output_config / reasoning_effort / metadata", () => {
  const payload = {
    model: "deepseek-v4-1-flash-261017",
    stream: false,
    messages: [{ role: "user", content: "hi" }],
    metadata: { user_id: "u1" },
    thinking: { type: "adaptive" },
    output_config: { effort: "high" },
    reasoning_effort: "high",
  }
  const { json, strippedTopKeys } = withCleanShell(payload, { endpointPath: "/v1/chat/completions" })
  for (const k of ["metadata", "thinking", "output_config", "reasoning_effort"]) {
    assert.equal(k in json, false, `chat 端点必须剥离 ${k}`)
    assert.ok(strippedTopKeys.includes(k))
  }
})

// ─────────────────────────────────────────────────────────────
// P2-1 — withCleanShell 折叠中途 system/developer 后合并相邻 user
// ─────────────────────────────────────────────────────────────

test("P2-1: withCleanShell 折叠 [user, assistant, developer, user] 后不产生连续 user", () => {
  const payload = {
    model: "m",
    messages: [
      { role: "user", content: "u1" },
      { role: "assistant", content: "a1" },
      { role: "developer", content: "mid rule" },
      { role: "user", content: "u2" },
    ],
  }
  const { json } = withCleanShell(payload)
  assert.deepEqual(
    json.messages.map((m) => m.role),
    ["user", "assistant", "user"],
  )
  assert.equal(json.messages[2].content, "<system>\nmid rule\n</system>\n\nu2")
})

test("P2-1: withCleanShell 数组输入形态折叠开发者消息后同样合并相邻 user", () => {
  const payload = {
    model: "m",
    input: [
      { role: "user", content: [{ type: "input_text", text: "u1" }] },
      { role: "assistant", content: "a1" },
      { role: "developer", content: "mid rule" },
      { role: "user", content: [{ type: "input_text", text: "u2" }] },
    ],
  }
  const { json } = withCleanShell(payload)
  assert.deepEqual(
    json.input.map((m) => m.role),
    ["user", "assistant", "user"],
  )
  const mergedText = json.input[2].content.map((b) => b.text).join("\n")
  assert.ok(mergedText.includes("mid rule"))
  assert.ok(mergedText.includes("u2"))
})
