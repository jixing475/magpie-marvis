// `/v1/messages` 轻量/压缩模型专用通道（零 L0..L5c 文本桥接与折叠改写）
//
// 实测（2027-01-02）验证：
//   · POST https://yybadaccess.3g.qq.com/v1/messages 返回 OpenAI `chat.completion` JSON
//     （不是 Anthropic Messages 格式），原生支持 `tools` 与 `role:"tool"`；
//   · 诚实暴露两个真实可用模型：`observation-compress-model`（server:289004，含 reasoning_content）
//     与 `qwen-memory-compression-int8`（server:291489，无 reasoning）；
//   · 上游请求体上限约 200KB（3000101），本地在 150,000 字节处 fail-closed 明确报错，
//     绝不静默截断系统指令或 tool_result；
//   · 遇到 403/4100406、500/5104002、400/4130001、3000101 一律 fail-fast 分类返回，
//     不走 L0..L5c、不无限重试。

import {
  DISPLAY_BY_SLOT,
  V1_MESSAGES_TRIM_LIMIT_BYTES,
  v1MessagesModelMeta,
} from "../context.mjs"
import { MESSAGES_URL, v1MessagesHeaders } from "../marvis/protocol.mjs"
import { redactDiagnosticText } from "./forbidden-evidence.mjs"

const V1MSG_AUTH_EXPIRED = /4100403|登录态过期|未登录/
const V1MSG_RISK_BLOCK = /4100404|风控拦截/
const V1MSG_SIZE_TEXT = /payload too large|request body too large|too large|too long|body size|max.*(?:len|size|token)|请求体过[大长]/i
const V1MSG_INVALID_PARAM_CODE = /3000101/
const V1MSG_INVALID_MODEL = /4130001|无效模型\s*id|model.*not (found|exist|allowed|available)|no such model/i
const V1MSG_SLOT_DOWN = /5104002/
const V1MSG_FLAGGED = /4100406|非法请求|permission_error/i

/** 仅允许安全 ASCII 模型标识写入响应体与 HTTP 响应头，防 CR/LF/NUL/非 ASCII 触发 Headers.set TypeError */
const SAFE_MODEL_ID_RE = /^[A-Za-z0-9._:/-]{1,128}$/

/** 已知 `/v1/chat/completions` 大模型前缀与 TABLE 全量槽位/显示名 —— 严禁在轻量通道冒充回显 */
const FORBIDDEN_SPOOF_RE = /^(?:claude-|deepseek-|gpt-)/i
const FORBIDDEN_SPOOF_IDS = new Set(
  Object.entries(DISPLAY_BY_SLOT)
    .flatMap(([slot, display]) => [slot, display])
    .map((id) => String(id).trim().toLowerCase())
    .filter(Boolean),
)

/** 在消费完 `.text()` 后重建响应头并移除已失效的 `content-length` / `content-encoding` */
function headersWithoutDecodedBodyMeta(sourceHeaders) {
  const outHeaders = new Headers(sourceHeaders)
  outHeaders.delete("content-length")
  outHeaders.delete("content-encoding")
  return outHeaders
}

function jsonError(status, code, message, headers = {}) {
  return new Response(JSON.stringify({ error: { type: "upstream_error", code, message } }), {
    status,
    headers: { "content-type": "application/json", ...headers },
  })
}

/** 构造剥离调用方第三方客户端头后的 `/v1/messages` 出站请求头 */
function mergeV1MessagesHeaders(incoming, ours, thirdPartyRe, bodyChanged) {
  const oursLower = new Set(Object.keys(ours).map((k) => k.toLowerCase()))
  const keep = (key) => {
    const lower = String(key).toLowerCase()
    return !oursLower.has(lower) && !thirdPartyRe.test(lower)
  }
  const merged = {}
  if (incoming && typeof incoming.forEach === "function" && !Array.isArray(incoming)) {
    incoming.forEach((value, key) => {
      if (keep(key)) merged[key] = value
    })
  } else if (Array.isArray(incoming)) {
    for (const [key, value] of incoming) {
      if (keep(key)) merged[key] = value
    }
  } else {
    for (const [key, value] of Object.entries(incoming ?? {})) {
      if (keep(key)) merged[key] = value
    }
  }
  Object.assign(merged, ours)
  if (bodyChanged) {
    for (const key of Object.keys(merged)) {
      if (/^content-(?:length|encoding)$/i.test(key)) delete merged[key]
    }
  }
  return merged
}

/** 提取文本内容（供合并非前导 system/developer 消息使用） */
function systemTextOf(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .map((block) => {
      if (typeof block === "string") return block
      if (block && typeof block === "object" && typeof block.text === "string") return block.text
      return ""
    })
    .filter(Boolean)
    .join("\n")
}

/**
 * `/v1/messages` 拒绝非前导 `role:"system"|"developer"`（实测 Claude Code 2.1.358 会发
 * `[system, user, system]`，触发上游 `3000101 invalid parameter`）。
 *   · 若不存在多条或非前导 `system`/`developer`：返回原对象与 `changed: false`（100% 字节级透传）；
 *   · 若存在：仅将多条 `system`/`developer` 合并为单条前导 `messages[0]`（`role:"system"`），
 *     不折叠进 `user`，且原样保留全部 `tools`、`tool_calls` 与 `role:"tool"`。
 *
 * @param {Record<string, any>} parsedJson
 * @returns {{ json: Record<string, any>, changed: boolean }}
 */
export function hoistNonLeadingSystemMessages(parsedJson) {
  if (!parsedJson || typeof parsedJson !== "object" || !Array.isArray(parsedJson.messages)) {
    return { json: parsedJson, changed: false }
  }
  const msgs = parsedJson.messages
  let sysCount = 0
  let needsRewrite = false
  for (let i = 0; i < msgs.length; i += 1) {
    const role = msgs[i]?.role
    if (role === "system" || role === "developer") {
      sysCount += 1
      if (i > 0 || role === "developer") needsRewrite = true
    }
  }
  if (!needsRewrite && sysCount <= 1) {
    return { json: parsedJson, changed: false }
  }
  const sysParts = []
  const rest = []
  for (const msg of msgs) {
    if (msg && typeof msg === "object" && (msg.role === "system" || msg.role === "developer")) {
      const text = systemTextOf(msg.content)
      if (text.trim()) sysParts.push(text)
    } else {
      rest.push(msg)
    }
  }
  const nextMessages = sysParts.length > 0
    ? [{ role: "system", content: sysParts.join("\n\n") }, ...rest]
    : rest
  return { json: { ...parsedJson, messages: nextMessages }, changed: true }
}

/**
 * 仅对显式声明了 `minMaxTokens` 的推理轻量模型（`observation-compress-model`）抬高极小预算（如 `< 256`）。
 * 权衡说明：极小探测值（如 `max_tokens: 1`）会被抬升到 `256`，避免内部推理 token 耗尽预算导致正文为空；
 * `undefined` 与 `>= 256` 的大预算原样保持不变；若已显式传入 `max_tokens` 则不改动 `max_completion_tokens`，
 * 若仅传入 `max_completion_tokens` 且 `>= 256` 则原样保留。
 *
 * @param {string} originalBody
 * @param {Record<string, any>} parsedJson
 * @param {ReturnType<typeof v1MessagesModelMeta>} meta
 * @returns {{ body: string, changed: boolean }}
 */
export function applyV1MessagesMaxTokensFloor(originalBody, parsedJson, meta) {
  const floor = meta?.minMaxTokens
  if (!floor || !parsedJson || typeof parsedJson !== "object") {
    return { body: originalBody, changed: false }
  }
  const hasMaxTokens = typeof parsedJson.max_tokens === "number" && Number.isFinite(parsedJson.max_tokens)
  if (hasMaxTokens && parsedJson.max_tokens > 0 && parsedJson.max_tokens < floor) {
    return {
      body: JSON.stringify({ ...parsedJson, max_tokens: floor }),
      changed: true,
    }
  }
  const hasMaxCompletion =
    typeof parsedJson.max_completion_tokens === "number" && Number.isFinite(parsedJson.max_completion_tokens)
  if (!hasMaxTokens && hasMaxCompletion && parsedJson.max_completion_tokens > 0 && parsedJson.max_completion_tokens < floor) {
    return {
      body: JSON.stringify({ ...parsedJson, max_completion_tokens: floor }),
      changed: true,
    }
  }
  return { body: originalBody, changed: false }
}

/** 选出诚实且头安全的模型名：拒绝 CR/LF/NUL/非 ASCII，且屏蔽全部旗舰前缀与 TABLE 槽位/显示名 */
function resolveTruthfulModel(dataModel, headerModel, requestedSlot) {
  for (const candidate of [dataModel, headerModel]) {
    if (typeof candidate !== "string") continue
    if (/[\r\n\0]/.test(candidate)) continue
    const trimmed = candidate.trim()
    if (!trimmed || trimmed === "default") continue
    if (!SAFE_MODEL_ID_RE.test(trimmed)) continue
    if (FORBIDDEN_SPOOF_RE.test(trimmed) || FORBIDDEN_SPOOF_IDS.has(trimmed.toLowerCase())) continue
    return trimmed
  }
  return requestedSlot
}

/**
 * 清理非流式 OpenAI `chat.completion` JSON 响应：
 *   · 诚实回显真实模型名（绝不标成 claude-4-6-sonnet / deepseek-v4.1-flash-external）；
 *   · 剥离 `observation-compress-model` 等带推理槽位在正文前多吐的纯换行 `"\n\n"`；
 *   · 原样保留 `reasoning_content` 与 `tool_calls`。
 */
export function normalizeV1MessagesJsonPayload(data, requestedSlot, headerModel = "") {
  if (!data || typeof data !== "object" || Array.isArray(data)) return data
  const out = { ...data }
  out.model = resolveTruthfulModel(out.model, headerModel, requestedSlot)
  if (Array.isArray(out.choices)) {
    out.choices = out.choices.map((choice) => {
      if (!choice || typeof choice !== "object") return choice
      const msg = choice.message
      if (!msg || typeof msg !== "object") return choice
      if (typeof msg.content !== "string") return choice
      const hasLeadingNewline = /^(?:\r?\n)+/.test(msg.content)
      if (!hasLeadingNewline) return choice
      const cleaned = msg.content.replace(/^(?:\r?\n)+/, "")
      return {
        ...choice,
        message: { ...msg, content: cleaned },
      }
    })
  }
  return out
}

/** 对 `/v1/messages` 非 2xx 或业务错误体做 fail-fast 错误分类与强脱敏（不重试、不走 L0..L5c） */
export function classifyV1MessagesError(status, rawText, requestedSlot) {
  const text = typeof rawText === "string" ? rawText : ""
  const safeSnippet = redactDiagnosticText(text, 240)
  if (status === 401 || V1MSG_AUTH_EXPIRED.test(text)) {
    return jsonError(401, "sign_in_expired", "Marvis 登录态已过期，请重新登录。", {
      "X-Magpie-Sign-In": "expired",
    })
  }
  if (V1MSG_RISK_BLOCK.test(text)) {
    return jsonError(
      503,
      "risk_blocked",
      `上游 /v1/messages 风控拦截（4100404，请确认 macOS 原生 Beacon SDK 现签 uskey 可用）：${safeSnippet}`,
    )
  }
  if (status === 413 || V1MSG_SIZE_TEXT.test(text)) {
    return jsonError(
      413,
      "payload_too_large",
      `上游 /v1/messages 拒绝过大请求体（3000101，上限约 150KB–200KB），未重试：${safeSnippet}`,
    )
  }
  if (V1MSG_INVALID_PARAM_CODE.test(text)) {
    return jsonError(
      400,
      "invalid_parameter",
      `上游 /v1/messages 拒绝无效参数（3000101，常见原因：非前导 role:"system" 或工具 schema 不兼容；轻量通道未重试）：${safeSnippet}`,
    )
  }
  if (V1MSG_INVALID_MODEL.test(text) || status === 404) {
    return jsonError(
      404,
      "model_unavailable",
      `模型「${requestedSlot}」在 /v1/messages 通道无效或不可用（4130001），已快速失败且未重试：${safeSnippet}`,
    )
  }
  if (status === 403 && V1MSG_FLAGGED.test(text)) {
    return jsonError(
      403,
      "account_flagged",
      `上游 /v1/messages 返回 403/4100406（账号被风控标记或请求被拒），轻量通道不执行 L0..L5c 文本桥接或重试：${safeSnippet}`,
    )
  }
  if (V1MSG_SLOT_DOWN.test(text)) {
    return jsonError(
      500,
      "upstream_slot_down",
      `上游 /v1/messages 槽位「${requestedSlot}」暂时不可用（500/5104002），未重试：${safeSnippet}`,
    )
  }
  return null
}

/**
 * 处理显式 `/v1/messages` 轻量模型请求（原样透传 native `tools` 与 `role:"tool"`）。
 *
 * @param {{ creds: any, originalBody: string, parsedJson: Record<string, any>, model: string, init: any, thirdPartyHeaderRe: RegExp }} params
 * @returns {Promise<Response>}
 */
export async function handleV1MessagesLightweight({ creds, originalBody, parsedJson, model, init, thirdPartyHeaderRe }) {
  const meta = v1MessagesModelMeta(model)
  const effectiveModel = meta?.slot ?? String(model ?? "").trim()
  const hoisted = hoistNonLeadingSystemMessages(parsedJson)
  const modelNormalized =
    Boolean(hoisted.json && typeof hoisted.json === "object" && hoisted.json.model !== effectiveModel)
  const baseJson = modelNormalized ? { ...hoisted.json, model: effectiveModel } : hoisted.json
  const baseBody = hoisted.changed || modelNormalized ? JSON.stringify(baseJson) : originalBody
  const floored = applyV1MessagesMaxTokensFloor(baseBody, baseJson, meta)
  const body = floored.body
  const changed = hoisted.changed || modelNormalized || floored.changed
  const byteLength = Buffer.byteLength(body, "utf8")
  if (byteLength > V1_MESSAGES_TRIM_LIMIT_BYTES) {
    return jsonError(
      413,
      "payload_too_large",
      `轻量 /v1/messages 通道请求体超过 ${V1_MESSAGES_TRIM_LIMIT_BYTES} 字节上限（当前 ${byteLength} 字节），已拒绝发送以避免触发上游 3000101 错误或静默截断系统指令/tool_result。请缩小上下文或切换到其他通道。`,
    )
  }

  let headers
  try {
    headers = await v1MessagesHeaders(creds, { model: effectiveModel })
  } catch (err) {
    return jsonError(503, "header_unavailable", `请求头构造失败：${err?.message ?? err}`)
  }

  const merged = mergeV1MessagesHeaders(init?.headers, headers, thirdPartyHeaderRe, changed)
  let response
  try {
    response = await fetch(MESSAGES_URL, { ...init, body, headers: merged })
  } catch (err) {
    return jsonError(503, "upstream_unreachable", `连不上 Marvis 网关：${err?.message ?? err}`)
  }

  if (!response.ok) {
    let text = ""
    try {
      text = await response.text()
    } catch {
      /* 按状态码兜底 */
    }
    const classified = classifyV1MessagesError(response.status, text, effectiveModel)
    if (classified) return classified
    return new Response(text || null, {
      status: response.status,
      headers: headersWithoutDecodedBodyMeta(response.headers),
    })
  }

  const ct = response.headers.get("content-type") ?? ""
  const headerModel =
    response.headers.get("marvis-actual-model") ||
    response.headers.get("x-marvis-model") ||
    response.headers.get("x-actual-model") ||
    response.headers.get("x-model") ||
    ""

  // 流式 SSE 原样透出，绝不在 fetch 里读干流（AGENTS 坑 8）；同步校正路由头与防冒充 marvis-actual-model
  if (/event-stream/i.test(ct)) {
    const routed = resolveTruthfulModel("", headerModel, effectiveModel)
    const outHeaders = new Headers(response.headers)
    outHeaders.set("x-marvis-channel", "v1/messages-lightweight")
    outHeaders.set("x-marvis-routed-model", routed)
    if (outHeaders.has("marvis-actual-model")) outHeaders.set("marvis-actual-model", routed)
    return new Response(response.body, { status: response.status, headers: outHeaders })
  }
  if (/text\/plain/i.test(ct) && parsedJson?.stream === true && response.body) {
    const routed = resolveTruthfulModel("", headerModel, effectiveModel)
    const outHeaders = new Headers(response.headers)
    outHeaders.set("content-type", "text/event-stream; charset=utf-8")
    outHeaders.set("x-marvis-channel", "v1/messages-lightweight")
    outHeaders.set("x-marvis-routed-model", routed)
    if (outHeaders.has("marvis-actual-model")) outHeaders.set("marvis-actual-model", routed)
    return new Response(response.body, { status: response.status, headers: outHeaders })
  }

  // 非流式 OpenAI chat.completion JSON（实测上游 /v1/messages 返回 text/plain; charset=utf-8）：
  // 规范化 leading "\n\n" + 诚实 model 字段 + marvis-actual-model 路由头。
  if (parsedJson?.stream !== true || /application\/json/i.test(ct)) {
    const raw = await response.text()
    let data = null
    try {
      data = JSON.parse(raw)
    } catch {
      return new Response(raw, {
        status: response.status,
        headers: headersWithoutDecodedBodyMeta(response.headers),
      })
    }
    if (
      data &&
      typeof data === "object" &&
      !Array.isArray(data) &&
      data.code != null &&
      data.code !== 0 &&
      !Array.isArray(data.choices)
    ) {
      const classified = classifyV1MessagesError(response.status, raw, effectiveModel)
      if (classified) return classified
      return jsonError(
        502,
        "upstream_error",
        `上游 /v1/messages 返回异常业务码（code=${redactDiagnosticText(String(data.code), 32)}）：${redactDiagnosticText(raw, 240)}`,
      )
    }
    const normalized = normalizeV1MessagesJsonPayload(data, effectiveModel, headerModel)
    const outHeaders = headersWithoutDecodedBodyMeta(response.headers)
    outHeaders.set("content-type", "application/json")
    outHeaders.set("x-marvis-channel", "v1/messages-lightweight")
    if (normalized && typeof normalized.model === "string") {
      outHeaders.set("x-marvis-routed-model", normalized.model)
    }
    return new Response(JSON.stringify(normalized), { status: response.status, headers: outHeaders })
  }

  return response
}