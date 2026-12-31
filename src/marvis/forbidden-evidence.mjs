// forbidden-evidence.mjs —— 最终 403 脱敏观测落盘（解决 usage 只剩统一提示文案的盲区）
//
// 只在所有已启用且在预算内的兜底级别耗尽、最终仍向宿主返回 403 时落盘一份结构化诊断：
//   · 上游原始 HTTP status、业务错误码（如 4100406）、脱敏后的错误消息与响应片段；
//   · 本次请求的纯结构特征（顶层键名、非官方顶层键名、消息条数、system 角色下标、工具数）；
//   · 本次触发的各级兜底（L0..L5）执行或跳过结果，以及跨账号重试预算消耗；
//
// 红线：绝不写入任何 token / openid / guid / uskey / 手机号 / 邮箱 / user_id 或任何会话正文。

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { OFFICIAL_TOP_KEYS } from "./request-sanitize.mjs"

export const DEFAULT_EVIDENCE_FILENAME = "marvis-403-evidence.json"
const MAX_EVIDENCE_HISTORY = 50
const MAX_MSG_CHARS = 160
const MAX_SNIPPET_CHARS = 240

/**
 * 强脱敏一段上游错误文本：剥除一切疑似凭据、长 hex/base64、联系方式、user_id 与可能被回显的提示词片段。
 *
 * @param {unknown} raw
 * @param {number} [maxChars]
 * @returns {string}
 */
export function redactDiagnosticText(raw, maxChars = MAX_SNIPPET_CHARS) {
  if (raw == null) return ""
  let s = String(raw)
  if (!s) return ""

  // 若上游错误体意外回显了折叠标签或对话块（含被截断的未闭合块），先整段抹掉
  s = s.replace(/<system>[\s\S]*?(?:<\/system>|$)/gi, "[REDACTED_PROMPT]")
  s = s.replace(/<system-reminder>[\s\S]*?(?:<\/system-reminder>|$)/gi, "[REDACTED_PROMPT]")
  s = s.replace(/<available_tools>[\s\S]*?(?:<\/available_tools>|$)/gi, "[REDACTED_TOOLS]")
  s = s.replace(/\[System Instructions\][\s\S]*?(?:\[\/System Instructions\]|$)/gi, "[REDACTED_PROMPT]")
  s = s.replace(/\[Context Note\][\s\S]*?(?:\[\/Context Note\]|$)/gi, "[REDACTED_PROMPT]")
  s = s.replace(/\[Tool Definitions\][\s\S]*?(?:\[\/Tool Definitions\]|$)/gi, "[REDACTED_TOOLS]")

  // 显式凭据前缀与 Bearer / JWT
  s = s.replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [REDACTED_TOKEN]")
  s = s.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)?/g, "[REDACTED_JWT]")
  s = s.replace(/\b(?:mv|sk|rk|pk|ak)[_-][A-Za-z0-9_-]{8,}\b/gi, "[REDACTED_TOKEN]")

  // 敏感键值（JSON 或 query/header 形态）
  s = s.replace(
    /("?(?:access_?token|refresh_?token|token|api_?key|authorization|ual-access-[a-z-]+|uskey|openid|originopenid|uin|guid|qimei\d*|cookie|secret|password|user_id|session_id|account_uuid|device_id)"?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,&}]+)/gi,
    '$1"[REDACTED]"',
  )

  // 邮箱、手机号、长十六进制 ID（>=24 位）、长 base64/不透明 token（>=32 位无空格字母数字串）
  s = s.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[REDACTED_EMAIL]")
  s = s.replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g, "[REDACTED_PHONE]")
  s = s.replace(/\b[0-9a-fA-F]{24,}\b/g, "[REDACTED_HEX]")
  s = s.replace(/[A-Za-z0-9+/=_-]{32,}/g, "[REDACTED_BLOB]")

  s = s.replace(/\s+/g, " ").trim()
  return s.length > maxChars ? `${s.slice(0, maxChars)}...` : s
}

/**
 * 解析上游错误响应，只提取安全诊断字段（status / code / type / msg / traceId）并生成脱敏片段。
 * 绝不把上游可能回显的 `input` / `messages` / `prompt` / `detail` 等原样写入证据。
 *
 * @param {number | string} status
 * @param {string} rawText
 */
export function parseAndSanitizeUpstreamError(status, rawText) {
  const safeText = typeof rawText === "string" ? rawText : ""
  let parsed = null
  if (safeText.trim().startsWith("{")) {
    try {
      parsed = JSON.parse(safeText)
    } catch {
      parsed = null
    }
  }

  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const errObj = parsed.error && typeof parsed.error === "object" ? parsed.error : null
    const rawCode = parsed.code ?? errObj?.code ?? null
    const upstreamCode =
      typeof rawCode === "number" || typeof rawCode === "string"
        ? redactDiagnosticText(rawCode, 64)
        : null
    const NumericOrStrCode =
      typeof rawCode === "number" && Number.isFinite(rawCode) ? rawCode : upstreamCode

    const rawType = parsed.type ?? errObj?.type ?? null
    const upstreamType = typeof rawType === "string" ? redactDiagnosticText(rawType, 64) : null

    const rawMsg = parsed.msg ?? parsed.message ?? errObj?.message ?? errObj?.msg ?? null
    const upstreamMsg = typeof rawMsg === "string" ? redactDiagnosticText(rawMsg, MAX_MSG_CHARS) : null

    const rawTrace = parsed.request_id ?? parsed.requestId ?? parsed.trace_id ?? parsed.traceId ?? null
    const traceId = typeof rawTrace === "string" ? redactDiagnosticText(rawTrace, 64) : null

    // 用白名单安全字段重建 bodySnippet，彻底阻断未知字段夹带回显正文
    const safeEnvelope = {}
    if (NumericOrStrCode !== null) safeEnvelope.code = NumericOrStrCode
    if (upstreamType) safeEnvelope.type = upstreamType
    if (upstreamMsg) safeEnvelope.msg = upstreamMsg
    if (traceId) safeEnvelope.trace_id = traceId

    const snippet =
      Object.keys(safeEnvelope).length > 0
        ? JSON.stringify(safeEnvelope).slice(0, MAX_SNIPPET_CHARS)
        : `{keys:${Object.keys(parsed).slice(0, 8).map((k) => redactDiagnosticText(k, 24)).join(",")}}`

    return {
      status,
      upstreamCode: NumericOrStrCode,
      upstreamType,
      upstreamMsg,
      bodySnippet: snippet,
    }
  }

  const redacted = redactDiagnosticText(safeText, MAX_SNIPPET_CHARS)
  return {
    status,
    upstreamCode: null,
    upstreamType: null,
    upstreamMsg: redacted ? redacted.slice(0, MAX_MSG_CHARS) : null,
    bodySnippet: redacted,
  }
}

/**
 * 提取请求体的纯结构画像（零正文、零用户标识）。
 * @param {unknown} json
 */
export function summarizeRequestShape(json) {
  if (!json || typeof json !== "object" || Array.isArray(json)) {
    return {
      topKeys: [],
      unofficialTopKeys: [],
      hasTopSystem: false,
      hasTopInstructions: false,
      messageCount: 0,
      arrayContentMessageCount: 0,
      systemRoleIndices: [],
      midConversationSystemCount: 0,
      toolCount: 0,
      stream: false,
      wrapperTags: {
        foldedSystemXml: false,
        systemReminderXml: false,
        availableToolsXml: false,
        neutralEnvelope: false,
      },
    }
  }
  const obj = /** @type {Record<string, any>} */ (json)
  const topKeys = Object.keys(obj).sort()
  const unofficialTopKeys = topKeys.filter((k) => !OFFICIAL_TOP_KEYS.has(k))
  const msgs = Array.isArray(obj.messages) ? obj.messages : Array.isArray(obj.input) ? obj.input : []
  const systemRoleIndices = []
  let seenNonSystem = false
  let midConversationSystemCount = 0
  let arrayContentMessageCount = 0
  let foldedSystemXml = false
  let systemReminderXml = false
  let availableToolsXml = false
  let neutralEnvelope = false

  const scanTextTags = (s) => {
    if (typeof s !== "string" || !s) return
    if (s.includes("<system>")) foldedSystemXml = true
    if (s.includes("<system-reminder>")) systemReminderXml = true
    if (s.includes("<available_tools>")) availableToolsXml = true
    if (
      s.includes("[System Instructions]") ||
      s.includes("[Context Note]") ||
      s.includes("[Tool Definitions]")
    ) {
      neutralEnvelope = true
    }
  }

  for (let i = 0; i < msgs.length; i += 1) {
    const m = msgs[i]
    const isSys = Boolean(m && typeof m === "object" && (m.role === "system" || m.role === "developer"))
    if (isSys) {
      systemRoleIndices.push(i)
      if (seenNonSystem) midConversationSystemCount += 1
    } else if (m && typeof m === "object") {
      seenNonSystem = true
    }
    if (m && typeof m === "object") {
      if (Array.isArray(m.content)) {
        arrayContentMessageCount += 1
        for (const blk of m.content) {
          if (blk && typeof blk === "object" && typeof blk.text === "string") {
            scanTextTags(blk.text)
          }
        }
      } else if (typeof m.content === "string") {
        scanTextTags(m.content)
      }
    }
  }
  if (typeof obj.input === "string") scanTextTags(obj.input)

  return {
    topKeys,
    unofficialTopKeys,
    hasTopSystem: obj.system !== undefined,
    hasTopInstructions: typeof obj.instructions === "string" && obj.instructions.length > 0,
    messageCount: msgs.length,
    arrayContentMessageCount,
    systemRoleIndices: systemRoleIndices.slice(0, 32),
    midConversationSystemCount,
    toolCount: Array.isArray(obj.tools) ? obj.tools.length : 0,
    stream: Boolean(obj.stream),
    wrapperTags: {
      foldedSystemXml,
      systemReminderXml,
      availableToolsXml,
      neutralEnvelope,
    },
  }
}

/**
 * 解析本地 403 证据文件路径：
 *   1. `options.forbiddenEvidencePath` / `options.evidencePath` 显式传入时优先（传 `false` / `null` 显式关闭）；
 *   2. 环境变量 `MARVIS_403_EVIDENCE_PATH` 次之；
 *   3. `node --test` 运行期内未显式传路径则默认不落盘，避免离线单测污染本机 `~/.cache/magpie`；
 *   4. 真实运行态落入 `~/.cache/magpie/marvis-403-evidence.json`。
 *
 * @param {any} [options]
 * @returns {string}
 */
export function resolveEvidencePath(options) {
  const explicit = options?.forbiddenEvidencePath ?? options?.evidencePath
  if (explicit === false || explicit === null) return ""
  if (typeof explicit === "string" && explicit.trim()) return explicit.trim()
  if (typeof process.env.MARVIS_403_EVIDENCE_PATH === "string" && process.env.MARVIS_403_EVIDENCE_PATH.trim()) {
    return process.env.MARVIS_403_EVIDENCE_PATH.trim()
  }
  if (process.env.NODE_TEST_CONTEXT) return ""
  return join(homedir(), ".cache", "magpie", DEFAULT_EVIDENCE_FILENAME)
}

/**
 * 将一次最终 403 的脱敏观测证据原子写入本地缓存文件（失败静默，绝不影响主请求返回）。
 *
 * @param {Record<string, any>} entry
 * @param {any} [options]
 * @returns {string} 实际写入路径；未写入时返回 `""`
 */
export function recordForbiddenEvidence(entry, options) {
  const filePath = resolveEvidencePath(options)
  if (!filePath) return ""
  try {
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
    let history = []
    try {
      const prev = JSON.parse(readFileSync(filePath, "utf8"))
      if (Array.isArray(prev?.history)) history = prev.history
    } catch {
      /* 首次写入或旧文件损坏时重建 */
    }
    const { shortCircuited, ...cleanEntry } = entry ?? {}
    const head = history[0]
    const isSameFailoverShortCircuit =
      Boolean(shortCircuited) &&
      head &&
      typeof head === "object" &&
      cleanEntry?.budget?.callerHash &&
      cleanEntry.budget.callerHash !== "unhashed" &&
      head?.budget?.callerHash === cleanEntry.budget.callerHash

    let latest = cleanEntry
    let nextHistory
    if (isSameFailoverShortCircuit) {
      latest = {
        ...head,
        lastShortCircuitAt: cleanEntry.at,
        budget: {
          ...head.budget,
          ...cleanEntry.budget,
        },
      }
      nextHistory = [latest, ...history.slice(1)].slice(0, MAX_EVIDENCE_HISTORY)
    } else {
      nextHistory = [cleanEntry, ...history].slice(0, MAX_EVIDENCE_HISTORY)
    }

    const payload = {
      updatedAt: cleanEntry.at,
      latest,
      history: nextHistory,
    }
    const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`
    writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 })
    renameSync(tmpPath, filePath)
    return filePath
  } catch {
    return ""
  }
}
