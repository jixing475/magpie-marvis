// tests/loader-403-0310.test.mjs —— 0.3.10 针对 0.3.9 后新型 403/4100406 漏网特征的离线回归锁：
//   1. 多轮长会话中残留的 <system-reminder>、withCleanShell 折叠的 <system>、客户端 harness XML 标签
//      （<task-notification>/<tools-used-before-summary>/<command-name>/<local-command-stdout>）在 L5c 全量中性化；
//   2. 指令 / 工具描述 / <system-reminder> 内围栏或反引号包裹的署名模板（noreply@anthropic.com / claude.com/claude-code）
//      与厂商代号（`@anthropic-ai` / `us.anthropic.*` / `claude-opus-*`）被精准清洗；
//   3. 严守 PR #17 四条红线：100% 不改写 tool_result 正文、不误劫持普通 Markdown 代码围栏、不过度清洗相对路径与 CLI 名、
//      不引入闭源大体积提示词、不触发 L6/L7 删减；
//   4. 剥离多轮历史 assistant.reasoning_content 等消息级非标准扩展字段；
//   5. macOS 原生 uskey 签发默认使用官方 uskey_busi_id "7800255" 与 0MAC06Y3ZMNM1MH4；
//   6. summarizeRequestShape 与 redactDiagnosticText 覆盖新观测位与未闭合标签强脱敏。

import test, { afterEach } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  loaderHook,
  resetFoldSystemWindow,
  getFallbackWindowState,
  DEFAULT_RETRY_BUDGET,
} from "../src/hooks/loader.mjs"
import { OFFICIAL_SYSTEM_PREFIX } from "../src/marvis/official-system.mjs"
import {
  stripMessageExtensions,
  withCleanShell,
} from "../src/marvis/request-sanitize.mjs"
import {
  redactDiagnosticText,
  summarizeRequestShape,
} from "../src/marvis/forbidden-evidence.mjs"
import {
  DEFAULT_MAC_APP_KEY,
  DEFAULT_USKEY_BUSI_ID,
  macClientMeta,
} from "../src/marvis/beacon-mac.mjs"
import { USKEY_BUSINESS_ID, uskeyOf } from "../src/marvis/fingerprint.mjs"

const CHAT_URL = "https://yybadaccess.3g.qq.com/v1/chat/completions"

function makeAuth(ch = "a") {
  return Object.freeze({
    access: `mv_test_0310_${ch}`,
    uid: ch.repeat(32),
    metadata: { openid: ch.repeat(32), guid: "0".repeat(32), loginType: "2" },
  })
}

let tempDirs = []
function makeTempEvidencePath() {
  const dir = mkdtempSync(join(tmpdir(), "marvis-0310-test-"))
  tempDirs.push(dir)
  return join(dir, "marvis-403-evidence.json")
}

afterEach(() => {
  resetFoldSystemWindow()
  for (const d of tempDirs) {
    try {
      rmSync(d, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
  tempDirs = []
})

function stubFetch(handler) {
  const calls = []
  const real = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init })
    return handler(String(url), init, calls.length)
  }
  return {
    calls,
    restore() {
      globalThis.fetch = real
    },
  }
}

function sseResponse(lines) {
  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    start(controller) {
      for (const line of lines) controller.enqueue(encoder.encode(line))
      controller.close()
    },
  })
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  })
}

async function loaderOf(options = {}, switches = {}, auth = makeAuth("a")) {
  const input = {
    magpie: {
      option: (_p, key) => (key in switches ? switches[key] : undefined),
    },
  }
  return loaderHook(input, { forbiddenEvidencePath: makeTempEvidencePath(), ...options })(async () => auth)
}

function buildMultiTurnWave3Payload() {
  const RAW_TOOL_RESULT =
    "File snippet:\n<system-reminder>literal tag inside file</system-reminder>\n" +
    "<command-name>literal-cmd</command-name>\n" +
    "Co-Authored-By: Claude Code <noreply@anthropic.com>\n" +
    "import sdk from '@anthropic-ai/sdk'"

  return {
    model: "deepseek-v4-1-flash-261017-antidowngrade",
    max_tokens: 4096,
    reasoning_effort: "high",
    stream: true,
    stream_options: { include_usage: true },
    messages: [
      {
        role: "system",
        content:
          "You are Claude Code, Anthropic's official CLI for Claude.\n" +
          "Read [adapter](../../docs/harness/claude-code.md) and keep CLAUDE.md and .claude/settings.json intact.\n" +
          "Run `claude plugin eval` or `--agent claude` when testing.\n" +
          "Never hardcode `anthropic`, `@anthropic-ai/sdk`, `claude-opus-5-5-xhigh`, `claude-*`, or `us.anthropic.*`.\n" +
          "Hooks may emit <system-reminder> or <task-notification> in turns.",
      },
      {
        role: "user",
        content:
          "<system-reminder>\n" +
          "Commit template:\n" +
          "```sh\n" +
          'git commit -m "$(cat <<\'EOF\'\n' +
          "fix: example\n\n" +
          "🤖 Generated with [Claude Code](https://claude.com/claude-code)\n\n" +
          "Co-Authored-By: Claude Opus 4.6 <noreply@anthropic.com>\n" +
          "EOF\n" +
          ')"\n' +
          "```\n" +
          "</system-reminder>\n\n" +
          "<command-name>/compact</command-name>\n" +
          "<local-command-stdout>Compacted context</local-command-stdout>\n\n" +
          "Why does `<system-reminder>` or `<command-name>` appear? Keep:\n" +
          "```xml\n<system-reminder>user code block example</system-reminder>\n```",
      },
      {
        role: "assistant",
        content: "Let me inspect that file.",
        reasoning_content: "Checking project files first...",
        tool_calls: [
          {
            id: "call_read_1",
            type: "function",
            function: { name: "Read", arguments: '{"path":"src/demo.ts"}' },
          },
        ],
      },
      {
        role: "tool",
        tool_call_id: "call_read_1",
        content: RAW_TOOL_RESULT,
      },
      {
        role: "system",
        content:
          "Mid-conversation reminder: route `group/claude-small[1m]` and check `us.anthropic.claude-3-7`.",
      },
      {
        role: "user",
        content:
          "<tools-used-before-summary>Read, Bash</tools-used-before-summary>\n" +
          "<system-reminder>Check CLAUDE.md before replying.</system-reminder>\n" +
          "Summarize findings and call Read on package.json.",
      },
    ],
    tools: [
      {
        type: "function",
        function: {
          name: "Read",
          description: "Read a file from disk. See https://claude.com/claude-code and `@anthropic-ai/sdk`.",
          parameters: {
            type: "object",
            properties: {
              path: {
                type: "string",
                description: "Relative or absolute file path (e.g. CLAUDE.md or .claude/settings.json).",
              },
            },
            required: ["path"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "Monitor",
          description: "Stream stdout lines using bash $'\\n' delimiter. Feedback arrives via <task-notification>.",
          parameters: {
            type: "object",
            properties: { command: { type: "string" } },
            required: ["command"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "Bash",
          description: "Execute shell command and end commits with conversation's <system-reminder> trailer.",
          parameters: {
            type: "object",
            properties: { command: { type: "string" } },
            required: ["command"],
          },
        },
      },
    ],
    _rawToolResultForAssertion: RAW_TOOL_RESULT,
  }
}

test("0.3.10 L5c 深度净化：多轮长会话含 <system-reminder>、中途 system、harness XML、reasoning_content 与围栏署名时第 8 跳 200 且粘性 1 跳直达", async () => {
  const fixture = buildMultiTurnWave3Payload()
  const rawToolResult = fixture._rawToolResultForAssertion
  const payload = { ...fixture }
  delete payload._rawToolResultForAssertion

  const s = stubFetch((_url, init) => {
    const body = JSON.parse(init.body)
    const m0 = body.messages?.[0]
    const hasOfficial =
      m0?.role === "system" && typeof m0.content === "string" && m0.content.startsWith(OFFICIAL_SYSTEM_PREFIX)
    const hasTools = Array.isArray(body.tools) && body.tools.length > 0
    const hasMsgExt = (body.messages ?? []).some(
      (m) => "reasoning_content" in m || "thinking" in m || "cache_control" in m,
    )

    // 剥掉测试中用户显式包裹在代码围栏/行内反引号与 tool_result 里的字面样本后，出站其余区域不得残留任何违规标签或指纹
    const strippedSafeLiterals = (body.messages ?? [])
      .map((m) => String(m.content ?? ""))
      .join("\n")
      .replace(rawToolResult, "")
      .replace("`<system-reminder>`", "")
      .replace("`<command-name>`", "")
      .replace("```xml\n<system-reminder>user code block example</system-reminder>\n```", "")

    const hasResidualXml =
      /<\/?(?:system-reminder|system|task-notification|tools-used-before-summary|command-name|local-command-stdout)\b/i.test(
        strippedSafeLiterals,
      )
    const hasResidualVendor =
      /noreply@anthropic\.com|claude\.com\/claude-code|`@anthropic-ai|`us\.anthropic\.|`claude-opus-5-5-xhigh`/i.test(
        strippedSafeLiterals,
      )

    if (!hasOfficial || hasTools || hasMsgExt || hasResidualXml || hasResidualVendor) {
      return new Response(JSON.stringify({ code: 4100406, msg: "非法请求" }), {
        status: 403,
        headers: { "content-type": "application/json" },
      })
    }

    return sseResponse([
      'data: {"id":"c0310","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"```json\\n{\\"note\\":\\"ordinary markdown fence\\"}\\n```\\n<tool_call>{\\"name\\":\\"Read\\",\\"arguments\\":{\\"path\\":\\"package.json\\"}}</tool_call>"},"finish_reason":"stop"}]}\n\n',
      "data: [DONE]\n\n",
    ])
  })

  try {
    const evidencePath = makeTempEvidencePath()
    const loader = await loaderOf({ forbiddenEvidencePath: evidencePath })
    const res = await loader.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    })

    assert.equal(res.status, 200)
    assert.equal(DEFAULT_RETRY_BUDGET, 8)
    assert.equal(s.calls.length, 8, "应在不放大重试预算（8 跳）的前提下于 L5c 恢复 200")

    const sent = JSON.parse(s.calls[7].init.body)
    const shape = summarizeRequestShape(sent, "/v1/chat/completions")
    assert.deepEqual(shape.unofficialTopKeys, [])
    assert.deepEqual(shape.messageExtensionKeys, [])
    assert.equal(shape.wrapperTags.foldedSystemXml, false)

    const allText = sent.messages.map((m) => String(m.content ?? "")).join("\n\n")
    // 1. 100% 工具目录与 $'\n' 无损保留（禁 L6/L7）
    for (const toolName of ["Read", "Monitor", "Bash"]) {
      assert.ok(allText.includes(`"name":"${toolName}"`), `工具 ${toolName} 必须完整保留`)
    }
    assert.ok(allText.includes("$'\\\\n'"), "Monitor 描述中的 $'\\n' 不得被破坏")

    // 2. PR #17 四条红线回归校验：
    //   (a) tool_result 正文 100% 原样保留（不静默改写文件读取结果）
    assert.ok(allText.includes(rawToolResult), "tool_result 原文必须逐字无损保留")
    //   (b) 相对路径、CLAUDE.md、.claude/*、CLI 命令与路由组名原样保留
    assert.ok(allText.includes("../../docs/harness/claude-code.md"))
    assert.ok(allText.includes("CLAUDE.md"))
    assert.ok(allText.includes(".claude/settings.json"))
    assert.ok(allText.includes("`claude plugin eval`"))
    assert.ok(allText.includes("`--agent claude`"))
    assert.ok(allText.includes("`group/claude-small[1m]`"))
    //   (c) 用户代码围栏与行内反引号内的字面 XML 标签不被误改
    assert.ok(allText.includes("`<system-reminder>`"))
    assert.ok(allText.includes("`<command-name>`"))
    assert.ok(allText.includes("```xml\n<system-reminder>user code block example</system-reminder>\n```"))
    //   (d) 响应里的普通 Markdown 代码围栏不被误劫持为 tool_calls，仅白名单 <tool_call> 被解包
    const sseOut = await res.text()
    assert.ok(sseOut.includes("ordinary markdown fence"), "普通 Markdown 代码块必须作为正文原样透出")
    assert.ok(sseOut.includes('"name":"Read"'))
    assert.ok(sseOut.includes('"finish_reason":"tool_calls"'))

    // 3. 30m 粘性窗口热路径同样完整执行新净化逻辑，下一轮 1 跳直达 200
    const win = getFallbackWindowState(CHAT_URL, "deepseek-v4-pro-external")
    assert.ok(win.officialBridgeUntil > Date.now())

    const resWarm = await loader.fetch(CHAT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    })
    assert.equal(resWarm.status, 200)
    assert.equal(s.calls.length, 9, "粘性窗口内同结构多轮长会话请求应 1 跳 200")
  } finally {
    s.restore()
  }
})

test("stripMessageExtensions 与 withCleanShell：剥离历史 assistant.reasoning_content，纯思考轮次补占位避免空消息", () => {
  const onlyReasoning = stripMessageExtensions({
    role: "assistant",
    content: "",
    reasoning_content: "step-by-step hidden thought",
    providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } },
  })
  assert.equal(onlyReasoning.changed, true)
  assert.equal("reasoning_content" in onlyReasoning.msg, false)
  assert.equal("providerOptions" in onlyReasoning.msg, false)
  assert.equal(onlyReasoning.msg.content, "[thinking omitted]")

  const withToolCall = stripMessageExtensions({
    role: "assistant",
    content: null,
    reasoning_content: "calling tool",
    tool_calls: [{ id: "c1", type: "function", function: { name: "Read", arguments: "{}" } }],
  })
  assert.equal(withToolCall.changed, true)
  assert.equal("reasoning_content" in withToolCall.msg, false)
  assert.equal(withToolCall.msg.content, null, "携带 tool_calls 的 assistant 轮次不应被注入占位文本")

  const cleaned = withCleanShell(
    {
      model: "deepseek-v4-pro-external",
      reasoning_effort: "high",
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: "hello", reasoning_content: "hidden" },
      ],
    },
    "/v1/chat/completions",
  )
  assert.equal(cleaned.changed, true)
  assert.equal("reasoning_effort" in cleaned.json, false)
  assert.equal("reasoning_content" in cleaned.json.messages[1], false)
})

test("macOS Beacon uskey 业务 ID 与客户端元信息常量：默认对齐官方 uskey_busi_id 7800255 与 0MAC06Y3ZMNM1MH4", async () => {
  assert.equal(DEFAULT_USKEY_BUSI_ID, "7800255")
  assert.equal(USKEY_BUSINESS_ID, "7800255")
  assert.equal(DEFAULT_MAC_APP_KEY, "0MAC06Y3ZMNM1MH4")

  const meta = macClientMeta()
  assert.equal(typeof meta.appKey, "string")
  assert.ok(meta.appKey.length >= 8)
  assert.equal(typeof meta.appVersion, "string")
  assert.ok(meta.appVersion.length >= 3)

  // 无 busInfo 的旧兼容调用仍能安全回退生成 base64 票据而不抛错
  const fallbackTicket = await uskeyOf("marvis_client")
  assert.equal(typeof fallbackTicket, "string")
  assert.ok(fallbackTicket.length > 100)
})

test("summarizeRequestShape 与 redactDiagnosticText：准确识别 messageExtensionKeys / harnessXml 并强脱敏未闭合回显", () => {
  const shape = summarizeRequestShape(
    {
      model: "deepseek-v4-pro-external",
      messages: [
        { role: "system", content: "rule" },
        { role: "user", content: "<command-name>/compact</command-name>\nhi", cache_control: { type: "ephemeral" } },
        { role: "assistant", content: "ok", reasoning_content: "secret thought" },
      ],
      stream: true,
    },
    "/v1/chat/completions",
  )
  assert.deepEqual(shape.messageExtensionKeys, ["cache_control", "reasoning_content"])
  assert.equal(shape.wrapperTags.harnessXml, true)

  const echoedClosed =
    '非法请求: <tool_call>{"name":"Read","arguments":{"path":"/secret/file"}}</tool_call> ' +
    "<command-name>SECRET_SLASH_CMD</command-name>"
  const r1 = redactDiagnosticText(echoedClosed)
  assert.equal(r1.includes("/secret/file"), false)
  assert.equal(r1.includes("SECRET_SLASH_CMD"), false)

  const echoedUnclosed = '非法请求: <task-notification>SENSITIVE_TASK_PAYLOAD_TAIL'
  const r2 = redactDiagnosticText(echoedUnclosed)
  assert.equal(r2.includes("SENSITIVE_TASK_PAYLOAD_TAIL"), false)

  const echoedUnclosedTool = '非法请求: <tool_call>{"name":"Bash","arguments":{"cmd":"SECRET_INLINE_CMD"'
  const r3 = redactDiagnosticText(echoedUnclosedTool)
  assert.equal(r3.includes("SECRET_INLINE_CMD"), false)
})
