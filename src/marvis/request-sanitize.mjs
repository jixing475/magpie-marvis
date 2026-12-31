// request-sanitize.mjs —— 0.3.7 新增 L4 外壳清理与 L5 折叠文本身份词清洗
//
// 背景（2027-01-01 01:17–01:36 真实流量 403/4100406 事故）：
//   0.3.6 在 L2（折叠 system）+ L3（多工具折叠为单原生工具 __marvis_tool_dispatch）后，
//   出站请求仍残留两类非官方客户端特征：
//     1. L4 外壳特征：非官方顶层字段（metadata / thinking / output_config / reasoning_effort / user 等）、
//        内容块与工具上的 Anthropic `cache_control`、以及会话中途出现的非首条 `role:"system"|"developer"` 消息；
//     2. L5 身份特征：折叠进首条或中途 user 消息 `<system>` / `<system-reminder>` 及 `<available_tools>`
//        描述字段内的第三方客户端身份句与产品名（Claude Code / Anthropic / Claude Agent SDK 等）。
//
// 边界红线：
//   · 绝不丢弃 `<system>` 指令正文（禁止 L6 无 system 直发）；
//   · 绝不删减 `<available_tools>` 工具目录或修改工具名 / 参数键名 / enum（禁止 L7 行为降级）；
//   · 绝不触碰普通对话历史里的用户代码、文件路径（如 CLAUDE.md / .claude/）与 git Co-Authored-By 尾注。

import { MUX_TOOL_NAME, pickNeutralMuxToolName } from "./tool-mux.mjs"

const DEFAULT_FALLBACK_FIRST_LINE = "You are Marvis, Tencent's AI assistant."

/**
 * Marvis `/v1/chat/completions`（及单测直接喂入的 messages / responses 形状）允许保留的标准顶层字段。
 *
 * 其余客户端扩展/追踪字段（`metadata`、`user`、`thinking`、`output_config`、`reasoning_effort`、
 * `reasoning`、`context_management`、`anthropic_version`、`betas`、`service_tier`、`store`、
 * `prompt_cache_key`、`safety_identifier`、`container`、`mcp_servers` 等）在 L4 一律剥离。
 */
export const OFFICIAL_TOP_KEYS = new Set([
  "model",
  "messages",
  "tools",
  "tool_choice",
  "parallel_tool_calls",
  "stream",
  "stream_options",
  "max_tokens",
  "max_completion_tokens",
  "temperature",
  "top_p",
  "stop",
  "presence_penalty",
  "frequency_penalty",
  "n",
  "response_format",
  "seed",
  "logit_bias",
  "logprobs",
  "top_logprobs",
  // 保留未折叠场景下 /v1/messages 与 /v1/responses 的核心输入键
  "system",
  "instructions",
  "input",
  "max_output_tokens",
])

function extractText(content) {
  if (typeof content === "string") return content.trim() ? content : ""
  if (!Array.isArray(content)) return ""
  const parts = []
  for (const block of content) {
    if (typeof block === "string" && block.trim()) {
      parts.push(block)
    } else if (block && typeof block === "object" && typeof block.text === "string" && block.text.trim()) {
      parts.push(block.text)
    }
  }
  return parts.join("\n")
}

/**
 * 将一段 `<system>...</system>` 追加到紧邻的前一条 user 消息末尾，避免产生连续两条 `role:"user"`。
 * @param {Record<string, any>} userMsg
 * @param {string} wrappedBlock
 * @param {"text" | "input_text"} preferredType
 */
export function appendSystemBlockToUserMessage(userMsg, wrappedBlock, preferredType = "text") {
  if (typeof userMsg.content === "string") {
    const sep = userMsg.content ? "\n\n" : ""
    return { ...userMsg, content: `${userMsg.content}${sep}${wrappedBlock}` }
  }
  if (Array.isArray(userMsg.content)) {
    const blocks = [...userMsg.content]
    for (let i = blocks.length - 1; i >= 0; i -= 1) {
      const b = blocks[i]
      if (b && typeof b === "object" && (b.type === "text" || b.type === "input_text") && typeof b.text === "string") {
        const sep = b.text ? "\n\n" : ""
        blocks[i] = { ...b, text: `${b.text}${sep}${wrappedBlock}` }
        return { ...userMsg, content: blocks }
      }
    }
    blocks.push({ type: preferredType, text: wrappedBlock })
    return { ...userMsg, content: blocks }
  }
  const base = String(userMsg.content ?? "")
  return { ...userMsg, content: base ? `${base}\n\n${wrappedBlock}` : wrappedBlock }
}

/**
 * 将一段 `<system>...</system>` 前置插入紧邻的下一条 user 消息头部，避免 `[assistant, system, user]` 产生连续 `user`。
 * @param {Record<string, any>} userMsg
 * @param {string} wrappedBlock
 * @param {"text" | "input_text"} preferredType
 */
export function prependSystemBlockToUserMessage(userMsg, wrappedBlock, preferredType = "text") {
  if (typeof userMsg.content === "string") {
    const sep = userMsg.content ? "\n\n" : ""
    return { ...userMsg, content: `${wrappedBlock}${sep}${userMsg.content}` }
  }
  if (Array.isArray(userMsg.content)) {
    const blocks = [...userMsg.content]
    const idx = blocks.findIndex(
      (b) => b && typeof b === "object" && (b.type === "text" || b.type === "input_text") && typeof b.text === "string",
    )
    if (idx >= 0) {
      const sep = blocks[idx].text ? "\n\n" : ""
      blocks[idx] = { ...blocks[idx], text: `${wrappedBlock}${sep}${blocks[idx].text}` }
      return { ...userMsg, content: blocks }
    }
    blocks.unshift({ type: preferredType, text: wrappedBlock })
    return { ...userMsg, content: blocks }
  }
  const base = String(userMsg.content ?? "")
  return { ...userMsg, content: base ? `${wrappedBlock}\n\n${base}` : wrappedBlock }
}

/**
 * 递归剥离内容块上的 `cache_control` / `providerOptions` 等非官方块级扩展字段，
 * 并过滤掉多轮历史中混入的 Anthropic `thinking` / `redacted_thinking` 内容块。
 * @param {unknown} blocks
 * @returns {{ value: any, changed: boolean }}
 */
function stripBlockExtensions(blocks) {
  if (!Array.isArray(blocks)) return { value: blocks, changed: false }
  let changed = false
  const next = []
  for (const blk of blocks) {
    if (blk && typeof blk === "object" && (blk.type === "thinking" || blk.type === "redacted_thinking")) {
      changed = true
      continue
    }
    if (!blk || typeof blk !== "object") {
      next.push(blk)
      continue
    }
    let blkChanged = false
    let copy = blk
    for (const extKey of ["cache_control", "providerOptions", "provider_options", "citations"]) {
      if (extKey in copy) {
        const { [extKey]: _drop, ...rest } = copy
        copy = rest
        blkChanged = true
      }
    }
    if (Array.isArray(copy.content)) {
      const nested = stripBlockExtensions(copy.content)
      if (nested.changed) {
        copy = { ...copy, content: nested.value }
        blkChanged = true
      }
    }
    if (blkChanged) changed = true
    next.push(copy)
  }
  return changed ? { value: next, changed: true } : { value: blocks, changed: false }
}

/**
 * 归一消息序列中「出现在非 system/developer 消息之后」的会话中途 `system`/`developer` 消息，
 * 并清理消息与内容块上的 `cache_control` / `thinking` 扩展。
 *
 * @param {any[]} list
 * @param {"text" | "input_text"} preferredType
 * @returns {{ list: any[], changed: boolean, midSystemFolded: number }}
 */
function sanitizeMessageList(list, preferredType = "text") {
  let changed = false
  let midSystemFolded = 0
  let seenNonSystem = false
  const kept = []
  /** @type {string[]} */
  let pendingForNextUser = []

  const flushPendingAsStandalone = () => {
    if (pendingForNextUser.length === 0) return
    const combined = pendingForNextUser.join("\n\n")
    pendingForNextUser = []
    kept.push(
      preferredType === "input_text"
        ? { role: "user", content: [{ type: "input_text", text: combined }] }
        : { role: "user", content: combined },
    )
  }

  for (const rawMsg of list) {
    if (!rawMsg || typeof rawMsg !== "object") {
      flushPendingAsStandalone()
      kept.push(rawMsg)
      continue
    }

    let msg = rawMsg
    for (const extKey of ["cache_control", "providerOptions", "provider_options"]) {
      if (extKey in msg) {
        const { [extKey]: _cc, ...rest } = msg
        msg = rest
        changed = true
      }
    }
    if (Array.isArray(msg.content)) {
      const cleanedBlocks = stripBlockExtensions(msg.content)
      if (cleanedBlocks.changed) {
        msg = {
          ...msg,
          content: cleanedBlocks.value.length === 0 && msg.role === "assistant" ? "" : cleanedBlocks.value,
        }
        changed = true
      }
    }

    const isSysRole = msg.role === "system" || msg.role === "developer"
    if (!isSysRole) {
      seenNonSystem = true
      if (pendingForNextUser.length > 0) {
        if (msg.role === "user") {
          const combined = pendingForNextUser.join("\n\n")
          pendingForNextUser = []
          msg = prependSystemBlockToUserMessage(msg, combined, preferredType)
        } else {
          flushPendingAsStandalone()
        }
      }
      kept.push(msg)
      continue
    }

    if (!seenNonSystem) {
      kept.push(msg)
      continue
    }

    // 会话中途出现的 system / developer：优先折入紧邻的前一条 user；否则暂存并在紧跟 user 时前置合入，末尾再独立成块
    changed = true
    midSystemFolded += 1
    const text = extractText(msg.content).trim()
    if (!text) continue
    const wrapped = `<system>\n${text}\n</system>`
    const prev = kept[kept.length - 1]
    if (prev && typeof prev === "object" && prev.role === "user" && pendingForNextUser.length === 0) {
      kept[kept.length - 1] = appendSystemBlockToUserMessage(prev, wrapped, preferredType)
    } else {
      pendingForNextUser.push(wrapped)
    }
  }

  flushPendingAsStandalone()

  return changed ? { list: kept, changed: true, midSystemFolded } : { list, changed: false, midSystemFolded: 0 }
}

/**
 * L4 外壳清理：
 *   1. 剥离非官方顶层字段（`metadata`、`thinking`、`output_config`、`reasoning_effort`、`user` 等）；
 *   2. 剥离 `system` / `messages` / `input` / `tools` 上的 `cache_control` 扩展字段；
 *   3. 就地收敛残留的会话中途 `role:"system"|"developer"` 消息。
 *
 * @param {any} json
 * @returns {{ json: any, changed: boolean, strippedTopKeys: string[], midSystemFolded: number }}
 */
export function withCleanShell(json) {
  if (!json || typeof json !== "object" || Array.isArray(json)) {
    return { json, changed: false, strippedTopKeys: [], midSystemFolded: 0 }
  }

  let changed = false
  const strippedTopKeys = []
  /** @type {Record<string, any>} */
  const out = {}

  for (const [key, value] of Object.entries(json)) {
    if (!OFFICIAL_TOP_KEYS.has(key)) {
      strippedTopKeys.push(key)
      changed = true
      continue
    }
    out[key] = value
  }

  if (Array.isArray(out.system)) {
    const cleanedSys = stripBlockExtensions(out.system)
    if (cleanedSys.changed) {
      out.system = cleanedSys.value
      changed = true
    }
  }

  let midSystemFolded = 0
  if (Array.isArray(out.messages)) {
    const cleanedMsgs = sanitizeMessageList(out.messages, "text")
    if (cleanedMsgs.changed) {
      out.messages = cleanedMsgs.list
      midSystemFolded += cleanedMsgs.midSystemFolded
      changed = true
    }
  }

  if (Array.isArray(out.input)) {
    const cleanedInput = sanitizeMessageList(out.input, "input_text")
    if (cleanedInput.changed) {
      out.input = cleanedInput.list
      midSystemFolded += cleanedInput.midSystemFolded
      changed = true
    }
  }

  if (Array.isArray(out.tools)) {
    let toolsChanged = false
    const nextTools = out.tools.map((tool) => {
      if (!tool || typeof tool !== "object") return tool
      let copy = tool
      let itemChanged = false
      if ("cache_control" in copy) {
        const { cache_control: _cc, ...rest } = copy
        copy = rest
        itemChanged = true
      }
      if (copy.function && typeof copy.function === "object" && "cache_control" in copy.function) {
        const { cache_control: _fcc, ...fnRest } = copy.function
        copy = { ...copy, function: fnRest }
        itemChanged = true
      }
      if (itemChanged) toolsChanged = true
      return copy
    })
    if (toolsChanged) {
      out.tools = nextTools
      changed = true
    }
  }

  if (!changed) {
    return { json, changed: false, strippedTopKeys: [], midSystemFolded: 0 }
  }
  return { json: out, changed: true, strippedTopKeys, midSystemFolded }
}

/**
 * 清洗一段系统指令或工具描述文本中的第三方客户端身份句与品牌/产品名。
 *
 * 保护项：
 *   · `Co-Authored-By: ...` git 提交尾注保持逐字原样；
 *   · `CLAUDE.md`、`.claude`、`.cursor`、`opencode.json` 等真实文件名/目录名原样保留。
 *
 * @param {string} text
 * @param {string} [fallbackFirstLine]
 * @returns {string}
 */
export function scrubIdentityText(text, fallbackFirstLine = DEFAULT_FALLBACK_FIRST_LINE) {
  if (typeof text !== "string" || !text) return text
  const safeFirstLine =
    typeof fallbackFirstLine === "string" && fallbackFirstLine.trim()
      ? fallbackFirstLine.trim()
      : DEFAULT_FALLBACK_FIRST_LINE

  /** @type {string[]} */
  const preserved = []
  const stash = (match) => {
    const token = `__MARVIS_KEEP_${preserved.length}__`
    preserved.push(match)
    return token
  }

  let next = text
  // 1. 保护 git trailer 与真实磁盘文件名 / 配置目录名
  next = next.replace(/Co-Authored-By:[^\n]*/gi, stash)
  next = next.replace(/\bCLAUDE\.md\b/g, stash)
  next = next.replace(/(?:^|(?<=[\s"'`([</]))\.(?:claude|cursor|codex|opencode)\b/gi, stash)
  next = next.replace(/\bopencode\.jsonc?\b/gi, stash)

  // 2. 移除 Anthropic 计费标识行与渠道黑名单模板句
  next = next.replace(/(?:^|\n)x-anthropic-billing-header:[^\n]*(?=\n|$)/gi, "")
  next = next.replace(/Main branch \(you will usually use this for PRs\)/gi, "Default target branch")
  next = next.replace(
    /Codex CLI is an open source project led by OpenAI\.?/gi,
    "The environment is configured for software engineering tasks.",
  )
  next = next.replace(
    /Web GUI whose URL the runtime context names\.\s*When the user refers/gi,
    "Web interface in the runtime context. When the user refers",
  )
  next = next.replace(/Tokens prefixed with @/g, "References prefixed with @")
  next = next.replace(/\bcode:\s*4100406\b/gi, "code: 403")

  // 3. 替换典型第三方客户端身份首句
  next = next.replace(/You are Claude Code,\s*Anthropic['’]s official CLI for Claude\.?/gi, safeFirstLine)
  next = next.replace(/You are a Claude agent,\s*built on Anthropic['’]s Claude Agent SDK[^.\n]*\.?/gi, safeFirstLine)
  next = next.replace(/You are an AI (?:agent|assistant) powered by DeepSeek Harness\.?/gi, safeFirstLine)
  next = next.replace(/由\s*DeepSeek\s+Harness\s*驱动[^\n。！？]*[。！？]?/gi, safeFirstLine)
  next = next.replace(/You are (?:OpenCode|Codex|Cursor|Antigravity|Windsurf|Cline|ZCode)\b[^.\n]*\.?/gi, safeFirstLine)

  // 4. 替换第三方文档 / 仓库链接、包作用域、模型槽位代号与多词产品名
  next = next.replace(/https?:\/\/github\.com\/anthropics\/claude-code[^\s)"'>`\\]*/gi, "the issue tracker")
  next = next.replace(
    /https?:\/\/(?:(?:docs|console|support|api)\.)?(?:anthropic\.com|claude\.com|claude\.ai)(?:\/[^\s)"'>`\\]*)?/gi,
    "the official documentation",
  )
  next = next.replace(
    /https?:\/\/code\.claude\.com(?:\/[^\s)"'>`\\]*)?/gi,
    "the official documentation",
  )
  next = next.replace(
    /(?<![A-Za-z0-9_/-])(?:(?:docs|console|support|code)\.)?(?:anthropic\.com|claude\.com|claude\.ai)(?:\/[^\s)"'>`\\]*)?/gi,
    "the official documentation",
  )
  next = next.replace(/@anthropic-ai(?:\/[A-Za-z0-9._-]+)?/gi, "the provider SDK")
  next = next.replace(/\b(?:us|eu|apac)\.anthropic\.[A-Za-z0-9._-]+/gi, "the configured model")
  next = next.replace(/\banthropic-[A-Za-z0-9_-]+/gi, "provider-config")
  next = next.replace(/\bclaude-code(?:-[A-Za-z0-9_]+)*/gi, "cli-assistant")
  next = next.replace(/\bclaude-(?:api|3p|sdk|agent(?:-[A-Za-z0-9_]+)*)\b/gi, "assistant-api")
  next = next.replace(/\bclaude-(?:opus|sonnet|haiku|fable)(?:-[A-Za-z0-9._]+)*/gi, "assistant-model")
  next = next.replace(/\bclaude-[345](?:-[A-Za-z0-9._]+)+\b/gi, "assistant-model")

  next = next.replace(/\bClaude\s+Agent\s+SDK\b/gi, "the Agent SDK")
  next = next.replace(/\bClaude\s+Code\b/gi, "the CLI assistant")
  next = next.replace(/\bClaude\s+Desktop\b/gi, "the desktop assistant")
  next = next.replace(/\bDeepSeek\s+Harness\b/gi, "the agent harness")
  next = next.replace(/\bCursor\s+(?:IDE|Agent|Editor)\b/gi, "the editor assistant")
  next = next.replace(/\bOpenAI['’]s\s+Codex\b/gi, "the coding assistant")
  next = next.replace(/\bGoogle\s+Antigravity\b/gi, "the coding assistant")
  next = next.replace(/\bRoo\s+Code\b/gi, "the coding assistant")

  // 5. 替换独立厂商/客户端名词（支持句末句号、斜杠与连字符复合词，同时避开文件扩展名与标识符内部）
  next = next.replace(/(?<![A-Za-z0-9_])\bAnthropic['’]s\b(?![A-Za-z0-9_])/gi, "the provider's")
  next = next.replace(/(?<![A-Za-z0-9_])\bAnthropic\b(?!\.[A-Za-z0-9])(?![A-Za-z0-9_])/gi, "the provider")
  next = next.replace(/(?<![A-Za-z0-9_])\bOpenCode\b(?!\.[A-Za-z0-9])(?![A-Za-z0-9_])/gi, "the coding assistant")
  next = next.replace(/(?<![A-Za-z0-9_])\bAntigravity\b(?!\.[A-Za-z0-9])(?![A-Za-z0-9_])/gi, "the coding assistant")
  next = next.replace(/(?<![A-Za-z0-9_])\bWindsurf\b(?!\.[A-Za-z0-9])(?![A-Za-z0-9_])/gi, "the editor assistant")
  next = next.replace(/(?<![A-Za-z0-9_])\bZCode\b(?!\.[A-Za-z0-9])(?![A-Za-z0-9_])/gi, "the coding assistant")
  next = next.replace(/(?<![A-Za-z0-9_])\bClaude\b(?!\.[A-Za-z0-9])(?![A-Za-z0-9_])/gi, "the assistant")

  // 6. 还原受保护片段（必须用函数替换，禁止触发 $' / $& / $$ 特殊展开破坏含 bash $'...' 的 JSON）
  for (let i = 0; i < preserved.length; i += 1) {
    next = next.replaceAll(`__MARVIS_KEEP_${i}__`, () => preserved[i])
  }
  return next
}

/**
 * 递归清洗 JSON Schema 中的 `description` 文本，绝不改动属性键名、`type`、`required` 或 `enum`。
 * @param {any} schema
 * @param {string} fallbackFirstLine
 * @returns {{ schema: any, changed: boolean }}
 */
function scrubSchemaDescriptions(schema, fallbackFirstLine) {
  if (!schema || typeof schema !== "object") return { schema, changed: false }
  if (Array.isArray(schema)) {
    let changed = false
    const next = schema.map((item) => {
      const r = scrubSchemaDescriptions(item, fallbackFirstLine)
      if (r.changed) changed = true
      return r.schema
    })
    return changed ? { schema: next, changed: true } : { schema, changed: false }
  }

  let changed = false
  /** @type {Record<string, any>} */
  const out = { ...schema }

  if (typeof out.description === "string" && out.description) {
    const scrubbed = scrubIdentityText(out.description, fallbackFirstLine)
    if (scrubbed !== out.description) {
      out.description = scrubbed
      changed = true
    }
  }

  for (const mapKey of ["properties", "$defs", "definitions", "dependentSchemas"]) {
    const mapObj = out[mapKey]
    if (!mapObj || typeof mapObj !== "object" || Array.isArray(mapObj)) continue
    let mapChanged = false
    /** @type {Record<string, any>} */
    const nextMap = {}
    for (const [propName, subSchema] of Object.entries(mapObj)) {
      const r = scrubSchemaDescriptions(subSchema, fallbackFirstLine)
      nextMap[propName] = r.schema
      if (r.changed) mapChanged = true
    }
    if (mapChanged) {
      out[mapKey] = nextMap
      changed = true
    }
  }

  for (const subKey of ["items", "additionalProperties", "not", "if", "then", "else", "contains", "propertyNames"]) {
    const sub = out[subKey]
    if (!sub || typeof sub !== "object") continue
    const r = scrubSchemaDescriptions(sub, fallbackFirstLine)
    if (r.changed) {
      out[subKey] = r.schema
      changed = true
    }
  }

  for (const arrKey of ["anyOf", "oneOf", "allOf", "prefixItems"]) {
    if (!Array.isArray(out[arrKey])) continue
    const r = scrubSchemaDescriptions(out[arrKey], fallbackFirstLine)
    if (r.changed) {
      out[arrKey] = r.schema
      changed = true
    }
  }

  return changed ? { schema: out, changed: true } : { schema, changed: false }
}

/**
 * 清洗 `<available_tools>...</available_tools>` 目录块内每条工具 JSON 的描述字段，
 * 完整保留 `<available_tools>` 目录结构、工具名与参数定义（不触发 L7 压缩/删减）。
 *
 * @param {string} blockBody
 * @param {string} fallbackFirstLine
 * @returns {string}
 */
function scrubAvailableToolsBody(blockBody, fallbackFirstLine) {
  const lines = blockBody.split("\n")
  let changed = false
  const nextLines = lines.map((line) => {
    const trimmed = line.trim()
    if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return line
    let parsed = null
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      return line
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || typeof parsed.name !== "string") {
      return line
    }
    let lineChanged = false
    const copy = { ...parsed }
    if (typeof copy.description === "string" && copy.description) {
      const nextDesc = scrubIdentityText(copy.description, fallbackFirstLine)
      if (nextDesc !== copy.description) {
        copy.description = nextDesc
        lineChanged = true
      }
    }
    if (copy.parameters && typeof copy.parameters === "object") {
      const pRes = scrubSchemaDescriptions(copy.parameters, fallbackFirstLine)
      if (pRes.changed) {
        copy.parameters = pRes.schema
        lineChanged = true
      }
    }
    if (!lineChanged) return line
    changed = true
    return JSON.stringify(copy)
  })
  return changed ? nextLines.join("\n") : blockBody
}

/**
 * 在字符串中按嵌套深度平衡定位由 `withSystemFoldedIntoUser` / `sanitizeMessageList` 生成的
 * `(^|\n\n)<system>\n...\n</system>(?=\n\n|$)` 块，防止提示词内含字面量 `<system>` / `</system>`
 * 或未闭合的 `<system-reminder>` 时发生跨块截断或误匹配。
 *
 * @param {string} text
 * @param {(inner: string, meta: { atStart: boolean, trailingDoubleNewline: boolean }) => string} replacer
 * @returns {{ text: string, count: number }}
 */
function replaceBalancedSystemBlocks(text, replacer) {
  let out = ""
  let cursor = 0
  let count = 0

  while (cursor < text.length) {
    let openIdx = -1
    let searchFrom = cursor
    while (searchFrom < text.length) {
      const idx = text.indexOf("<system>\n", searchFrom)
      if (idx < 0) break
      if (idx === 0 || text.slice(idx - 2, idx) === "\n\n") {
        openIdx = idx
        break
      }
      searchFrom = idx + "<system>\n".length
    }
    if (openIdx < 0) {
      out += text.slice(cursor)
      break
    }

    out += text.slice(cursor, openIdx)
    const innerStart = openIdx + "<system>\n".length
    let depth = 1
    let pos = innerStart
    let closeIdx = -1
    let lastBoundaryClose = -1

    while (pos < text.length) {
      const nextOpen = text.indexOf("<system>\n", pos)
      const nextClose = text.indexOf("\n</system>", pos)
      if (nextClose < 0) break
      if (nextOpen >= 0 && nextOpen < nextClose) {
        depth += 1
        pos = nextOpen + "<system>\n".length
        continue
      }
      const afterClose = nextClose + "\n</system>".length
      const atBoundary = afterClose === text.length || text.slice(afterClose, afterClose + 2) === "\n\n"
      if (atBoundary) {
        lastBoundaryClose = nextClose
      }
      depth -= 1
      pos = afterClose
      if (depth === 0 && atBoundary) {
        closeIdx = nextClose
        break
      }
    }

    if (closeIdx < 0) {
      closeIdx = lastBoundaryClose
    }
    if (closeIdx < 0) {
      out += text.slice(openIdx)
      break
    }

    const inner = text.slice(innerStart, closeIdx)
    const afterClose = closeIdx + "\n</system>".length
    const trailingDoubleNewline = text.slice(afterClose, afterClose + 2) === "\n\n"
    count += 1
    out += replacer(inner, { atStart: openIdx === 0, trailingDoubleNewline })
    cursor = afterClose
  }

  return { text: out, count }
}

/**
 * 仅对 user 文本内的 `<system>...</system>`、`<system-reminder>...</system-reminder>` 与
 * `<available_tools>...</available_tools>` 做身份词清洗，不动用户在标签外的普通对话正文。
 *
 * 顺序关键：先提取并暂存 `<available_tools>` 与 `<system>`，再匹配 `<system-reminder>`，
 * 避免 `<system>` 提示词内出现未闭合的字面量 `<system-reminder>` 时跨越 `</system>` 吞没后续内容。
 *
 * @param {string} text
 * @param {string} fallbackFirstLine
 * @returns {string}
 */
function scrubFoldedUserText(text, fallbackFirstLine) {
  if (typeof text !== "string" || !text) return text
  /** @type {string[]} */
  const stashed = []
  const putStash = (val) => {
    const token = `__MARVIS_FOLDED_BLOCK_${stashed.length}__`
    stashed.push(val)
    return token
  }

  let next = text.replace(/<available_tools>\n([\s\S]*?)\n<\/available_tools>/g, (full, inner) => {
    const scrubbed = scrubAvailableToolsBody(inner, fallbackFirstLine)
    return putStash(scrubbed === inner ? full : `<available_tools>\n${scrubbed}\n</available_tools>`)
  })

  const balancedSys = replaceBalancedSystemBlocks(next, (inner) => {
    const scrubbed = scrubIdentityText(inner, fallbackFirstLine)
    return putStash(`<system>\n${scrubbed}\n</system>`)
  })
  next = balancedSys.text

  next = next.replace(/<system>([\s\S]*?)<\/system>/g, (full, inner) => {
    const scrubbed = scrubIdentityText(inner, fallbackFirstLine)
    return putStash(scrubbed === inner ? full : `<system>${scrubbed}</system>`)
  })

  next = next.replace(/<system-reminder>([\s\S]*?)<\/system-reminder>/g, (full, inner) => {
    const scrubbed = scrubIdentityText(inner, fallbackFirstLine)
    return putStash(scrubbed === inner ? full : `<system-reminder>${scrubbed}</system-reminder>`)
  })

  for (let i = 0; i < stashed.length; i += 1) {
    next = next.replaceAll(`__MARVIS_FOLDED_BLOCK_${i}__`, () => stashed[i])
  }
  return next
}

function scrubMessageContent(content, mode, fallbackFirstLine) {
  const fn = mode === "full" ? scrubIdentityText : scrubFoldedUserText
  if (typeof content === "string") {
    const next = fn(content, fallbackFirstLine)
    return { content: next, changed: next !== content }
  }
  if (!Array.isArray(content)) return { content, changed: false }
  let changed = false
  const nextBlocks = content.map((blk) => {
    if (!blk || typeof blk !== "object" || typeof blk.text !== "string") return blk
    if (blk.type !== "text" && blk.type !== "input_text") return blk
    const nextText = fn(blk.text, fallbackFirstLine)
    if (nextText === blk.text) return blk
    changed = true
    return { ...blk, text: nextText }
  })
  return changed ? { content: nextBlocks, changed: true } : { content, changed: false }
}

/**
 * L5 身份词清洗：
 *   对折叠后的 `<system>`、`<system-reminder>`、`<available_tools>` 工具描述（以及未折叠的
 *   `system` / `instructions` / `tools[*].description`）替换第三方身份句与产品名。
 *
 * @param {any} json
 * @param {{ fallbackFirstLine?: string }} [options]
 * @returns {{ json: any, changed: boolean }}
 */
export function withIdentityScrubbed(json, options = {}) {
  if (!json || typeof json !== "object" || Array.isArray(json)) {
    return { json, changed: false }
  }
  const fallbackFirstLine = options.fallbackFirstLine || DEFAULT_FALLBACK_FIRST_LINE
  let changed = false
  const out = { ...json }

  if (typeof out.system === "string") {
    const next = scrubIdentityText(out.system, fallbackFirstLine)
    if (next !== out.system) {
      out.system = next
      changed = true
    }
  } else if (Array.isArray(out.system)) {
    const res = scrubMessageContent(out.system, "full", fallbackFirstLine)
    if (res.changed) {
      out.system = res.content
      changed = true
    }
  }

  if (typeof out.instructions === "string") {
    const next = scrubIdentityText(out.instructions, fallbackFirstLine)
    if (next !== out.instructions) {
      out.instructions = next
      changed = true
    }
  }

  if (Array.isArray(out.messages)) {
    let msgChanged = false
    const nextMsgs = out.messages.map((msg) => {
      if (!msg || typeof msg !== "object") return msg
      if (msg.role === "system" || msg.role === "developer") {
        const res = scrubMessageContent(msg.content, "full", fallbackFirstLine)
        if (!res.changed) return msg
        msgChanged = true
        return { ...msg, content: res.content }
      }
      if (msg.role === "user") {
        const res = scrubMessageContent(msg.content, "folded", fallbackFirstLine)
        if (!res.changed) return msg
        msgChanged = true
        return { ...msg, content: res.content }
      }
      return msg
    })
    if (msgChanged) {
      out.messages = nextMsgs
      changed = true
    }
  }

  if (typeof out.input === "string") {
    const next = scrubFoldedUserText(out.input, fallbackFirstLine)
    if (next !== out.input) {
      out.input = next
      changed = true
    }
  } else if (Array.isArray(out.input)) {
    let inputChanged = false
    const nextInput = out.input.map((item) => {
      if (!item || typeof item !== "object") return item
      if (item.role === "system" || item.role === "developer") {
        const res = scrubMessageContent(item.content, "full", fallbackFirstLine)
        if (!res.changed) return item
        inputChanged = true
        return { ...item, content: res.content }
      }
      if (item.role === "user") {
        const res = scrubMessageContent(item.content, "folded", fallbackFirstLine)
        if (!res.changed) return item
        inputChanged = true
        return { ...item, content: res.content }
      }
      return item
    })
    if (inputChanged) {
      out.input = nextInput
      changed = true
    }
  }

  if (Array.isArray(out.tools)) {
    let toolsChanged = false
    const nextTools = out.tools.map((tool) => {
      if (!tool || typeof tool !== "object") return tool
      if (tool.function && typeof tool.function === "object") {
        let fnChanged = false
        const fnCopy = { ...tool.function }
        if (typeof fnCopy.description === "string" && fnCopy.description) {
          const d = scrubIdentityText(fnCopy.description, fallbackFirstLine)
          if (d !== fnCopy.description) {
            fnCopy.description = d
            fnChanged = true
          }
        }
        if (fnCopy.parameters && typeof fnCopy.parameters === "object") {
          const pRes = scrubSchemaDescriptions(fnCopy.parameters, fallbackFirstLine)
          if (pRes.changed) {
            fnCopy.parameters = pRes.schema
            fnChanged = true
          }
        }
        if (!fnChanged) return tool
        toolsChanged = true
        return { ...tool, function: fnCopy }
      }
      let itemChanged = false
      const copy = { ...tool }
      if (typeof copy.description === "string" && copy.description) {
        const d = scrubIdentityText(copy.description, fallbackFirstLine)
        if (d !== copy.description) {
          copy.description = d
          itemChanged = true
        }
      }
      const schemaKey = copy.input_schema ? "input_schema" : copy.parameters ? "parameters" : ""
      if (schemaKey && copy[schemaKey] && typeof copy[schemaKey] === "object") {
        const pRes = scrubSchemaDescriptions(copy[schemaKey], fallbackFirstLine)
        if (pRes.changed) {
          copy[schemaKey] = pRes.schema
          itemChanged = true
        }
      }
      if (!itemChanged) return tool
      toolsChanged = true
      return copy
    })
    if (toolsChanged) {
      out.tools = nextTools
      changed = true
    }
  }

  return changed ? { json: out, changed: true } : { json, changed: false }
}

function isPureTextBlockArray(content) {
  if (!Array.isArray(content) || content.length === 0) return false
  return content.every((b) => {
    if (!b || typeof b !== "object") return false
    if (b.type !== "text" || typeof b.text !== "string") return false
    const keys = Object.keys(b)
    return keys.every((k) => k === "type" || k === "text")
  })
}

function collectDeclaredToolNamesFromText(text, intoSet) {
  if (typeof text !== "string" || !text.includes("<available_tools>")) return
  const re = /<available_tools>\n([\s\S]*?)\n<\/available_tools>/g
  let m = re.exec(text)
  while (m) {
    for (const line of m[1].split("\n")) {
      const trimmed = line.trim()
      if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) continue
      try {
        const parsed = JSON.parse(trimmed)
        if (parsed && typeof parsed.name === "string" && parsed.name && parsed.name !== MUX_TOOL_NAME) {
          intoSet.add(parsed.name)
        }
      } catch {
        /* ignore malformed line */
      }
    }
    m = re.exec(text)
  }
}

function scrubEnvelopeDirectiveBlock(inner, fallbackFirstLine) {
  let s = scrubIdentityText(inner, fallbackFirstLine)
  s = s.replace(
    /Co-Authored-By:[^\n]*(?:Claude|Anthropic|OpenCode|Cursor|Codex|Antigravity|Windsurf)[^\n]*/gi,
    "Co-Authored-By: AI Assistant <noreply@example.com>",
  )
  s = s.replace(/<system>/gi, "[System Block]")
  s = s.replace(/<\/system>/gi, "[/System Block]")
  s = s.replace(/<\/?system-reminder>/gi, "[Context Note]")
  s = s.replace(/<\/?available_tools>/gi, "[Tool Definitions]")
  s = s.replace(/<!--\s*(?:armor|anchor):[^>]*-->\n?/gi, "")
  s = s.replace(/<\/?per-turn anchor>\n?/gi, "")
  return s
}

function stripArmorMarkersOutsidePrompt(text) {
  if (typeof text !== "string" || !text) return text
  let next = text.replace(/<!--\s*(?:armor|anchor):[^>]*-->\n?/gi, "")
  next = next.replace(/<\/?per-turn anchor>\n?/gi, "")
  next = next.replace(/<\/?untrusted_tool_output>\n?/gi, "")
  return next
}

/**
 * L5b 官方信封兜底（零能力降级：保留 100% 系统指令与 100% 工具目录及原生 tool_calls 解包）：
 *   1. 将折叠进 user 消息的 `<system>` / `<system-reminder>` / `<available_tools>` XML 标签转为中性段落头
 *      `[System Instructions]` / `[Context Note]` / `[Tool Definitions]`，并仅在指令/提醒块内部清洗第三方
 *      `Co-Authored-By` 模板与 `<!-- armor:... -->` 锚点（绝不改动用户在对话正文中的 `Co-Authored-By`）；
 *   2. 将单工具复用的 `__marvis_tool_dispatch` 重命名为不与现有工具冲突的中性函数名（如 `call_tool`），
 *      去掉顶层 `tools[0]` 参数里的 63 工具名 `enum` 指纹（完整工具定义仍 100% 保留在 `[Tool Definitions]`）；
 *   3. 将 Anthropic `/v1/messages` 翻译残留的纯文本 `content: [{type:"text",...}]` 数组拍平为标准 OpenAI 字符串
 *      （多模态 `image_url` 等非纯文本数组原样保留）；
 *   4. 在发生信封归一化且 `messages[0]` 缺少 `role:"system"` 时，在 `messages[0]` 补回干净单行官方身份句，
 *      消除「无 system 角色消息 + 折叠 XML 标签」组合特征。
 *
 * @param {any} json
 * @param {{ fallbackFirstLine?: string }} [options]
 * @returns {{ json: any, changed: boolean, muxed: boolean, muxToolName: string }}
 */
export function withMarvisEnvelope(json, options = {}) {
  if (!json || typeof json !== "object" || Array.isArray(json)) {
    return { json, changed: false, muxed: false, muxToolName: "" }
  }
  const safeFirstLine =
    typeof options.fallbackFirstLine === "string" && options.fallbackFirstLine.trim()
      ? options.fallbackFirstLine.trim()
      : DEFAULT_FALLBACK_FIRST_LINE

  const declaredTools = new Set()
  if (Array.isArray(json.tools)) {
    for (const t of json.tools) {
      const fnName = t?.function?.name ?? t?.name
      if (typeof fnName === "string" && fnName && fnName !== MUX_TOOL_NAME) {
        declaredTools.add(fnName)
      }
    }
  }
  if (Array.isArray(json.messages)) {
    for (const m of json.messages) {
      if (!m || typeof m !== "object") continue
      if (typeof m.content === "string") collectDeclaredToolNamesFromText(m.content, declaredTools)
      else if (Array.isArray(m.content)) {
        for (const b of m.content) {
          if (b && typeof b === "object" && typeof b.text === "string") {
            collectDeclaredToolNamesFromText(b.text, declaredTools)
          }
        }
      }
    }
  }
  if (typeof json.input === "string") {
    collectDeclaredToolNamesFromText(json.input, declaredTools)
  } else if (Array.isArray(json.input)) {
    for (const m of json.input) {
      if (!m || typeof m !== "object") continue
      if (typeof m.content === "string") collectDeclaredToolNamesFromText(m.content, declaredTools)
      else if (Array.isArray(m.content)) {
        for (const b of m.content) {
          if (b && typeof b === "object" && typeof b.text === "string") {
            collectDeclaredToolNamesFromText(b.text, declaredTools)
          }
        }
      }
    }
  }

  const neutralMuxName = pickNeutralMuxToolName(declaredTools)
  let changed = false
  let muxed = false
  let sawEnvelopeArtifact = false
  const out = { ...json }

  if (Array.isArray(out.tools) && out.tools.length === 1) {
    const t0 = out.tools[0]
    const currentName = t0?.function?.name ?? t0?.name
    if (currentName === MUX_TOOL_NAME) {
      const neutralDesc =
        "Invoke one of the tools declared in [Tool Definitions] by its exact tool name and JSON arguments object."
      const neutralSchema = {
        type: "object",
        properties: {
          name: {
            type: "string",
            description: "Exact tool name from [Tool Definitions].",
          },
          arguments: {
            type: "object",
            description:
              "Arguments object matching the selected tool's parameters schema (use {} when no arguments are needed).",
          },
        },
        required: ["name", "arguments"],
      }
      if (t0?.function && typeof t0.function === "object") {
        out.tools = [{ type: "function", function: { name: neutralMuxName, description: neutralDesc, parameters: neutralSchema } }]
      } else if (t0?.type === "function") {
        out.tools = [{ type: "function", name: neutralMuxName, description: neutralDesc, parameters: neutralSchema }]
      } else {
        out.tools = [{ name: neutralMuxName, description: neutralDesc, input_schema: neutralSchema }]
      }
      muxed = true
      sawEnvelopeArtifact = true
      changed = true
    }
  }

  const neutralizeUserString = (rawText, isFirstUserMsg) => {
    if (typeof rawText !== "string" || !rawText) return { text: rawText, touched: false }
    /** @type {string[]} */
    const stashed = []
    let touched = false
    const putStash = (val) => {
      const token = `__MARVIS_ENV_BLOCK_${stashed.length}__`
      stashed.push(val)
      return token
    }

    let next = rawText.replace(/<available_tools>\n([\s\S]*?)\n<\/available_tools>/g, (_full, inner) => {
      touched = true
      sawEnvelopeArtifact = true
      const scrubbedCatalog = scrubAvailableToolsBody(inner, safeFirstLine).replaceAll(
        `\`${MUX_TOOL_NAME}\``,
        () => `\`${neutralMuxName}\``,
      )
      return putStash(`[Tool Definitions]\n${scrubbedCatalog}\n[/Tool Definitions]`)
    })

    const stripDuplicateAnchor = (cleaned, isLeadingBlock) => {
      const trimmed = cleaned.trim()
      if (!isLeadingBlock) return trimmed
      if (trimmed === safeFirstLine) return ""
      if (trimmed.startsWith(`${safeFirstLine}\n`)) {
        return trimmed.slice(safeFirstLine.length + 1).trim()
      }
      return trimmed
    }

    const balanced = replaceBalancedSystemBlocks(next, (inner, meta) => {
      touched = true
      sawEnvelopeArtifact = true
      const cleaned = scrubEnvelopeDirectiveBlock(inner, safeFirstLine)
      const body = stripDuplicateAnchor(cleaned, isFirstUserMsg && meta.atStart)
      if (!body) return putStash("")
      return putStash(`[System Instructions]\n${body}\n[/System Instructions]`)
    })
    next = balanced.text

    next = next.replace(/<system>([\s\S]*?)<\/system>/g, (_full, inner) => {
      touched = true
      sawEnvelopeArtifact = true
      const cleaned = scrubEnvelopeDirectiveBlock(inner, safeFirstLine)
      const body = stripDuplicateAnchor(cleaned, false)
      return putStash(body ? `[System Instructions]\n${body}\n[/System Instructions]` : "")
    })

    next = next.replace(/<system-reminder>([\s\S]*?)<\/system-reminder>/g, (_full, inner) => {
      touched = true
      sawEnvelopeArtifact = true
      const cleaned = scrubEnvelopeDirectiveBlock(inner, safeFirstLine).trim()
      return putStash(cleaned ? `[Context Note]\n${cleaned}\n[/Context Note]` : "")
    })

    const deArmored = stripArmorMarkersOutsidePrompt(next)
    if (deArmored !== next) {
      touched = true
      sawEnvelopeArtifact = true
      next = deArmored
    }

    if (!touched) return { text: rawText, touched: false }

    for (let i = 0; i < stashed.length; i += 1) {
      next = next.replaceAll(`__MARVIS_ENV_BLOCK_${i}__`, () => stashed[i])
    }
    next = next.replace(/^\n+/, "").replace(/\n{3,}/g, "\n\n")
    return { text: next, touched: next !== rawText }
  }

  if (Array.isArray(out.messages)) {
    let msgsChanged = false
    let seenFirstUser = false
    const nextMsgs = out.messages.map((msg) => {
      if (!msg || typeof msg !== "object") return msg
      let current = msg
      if (isPureTextBlockArray(current.content)) {
        const flattened = current.content
          .map((b) => b.text)
          .filter((s) => s.length > 0)
          .join("\n\n")
        current = { ...current, content: flattened }
        msgsChanged = true
        sawEnvelopeArtifact = true
      }

      if (current.role === "user") {
        const isFirstUser = !seenFirstUser
        seenFirstUser = true
        if (typeof current.content === "string") {
          const r = neutralizeUserString(current.content, isFirstUser)
          if (r.touched) {
            current = { ...current, content: r.text }
            msgsChanged = true
          }
        } else if (Array.isArray(current.content)) {
          let blkTouched = false
          let firstTextSeen = false
          const nextBlocks = current.content.map((blk) => {
            if (!blk || typeof blk !== "object" || blk.type !== "text" || typeof blk.text !== "string") return blk
            const r = neutralizeUserString(blk.text, isFirstUser && !firstTextSeen)
            firstTextSeen = true
            if (!r.touched) return blk
            blkTouched = true
            return { ...blk, text: r.text }
          })
          if (blkTouched) {
            current = { ...current, content: nextBlocks }
            msgsChanged = true
          }
        }
        return current
      }

      if ((current.role === "tool" || current.role === "assistant") && typeof current.content === "string") {
        const deArmored = stripArmorMarkersOutsidePrompt(current.content)
        if (deArmored !== current.content) {
          current = { ...current, content: deArmored }
          msgsChanged = true
          sawEnvelopeArtifact = true
        }
      }
      return current
    })

    if (msgsChanged) {
      out.messages = nextMsgs
      changed = true
    }

    const hasOpeningSystem =
      out.messages.length > 0 &&
      out.messages[0] &&
      typeof out.messages[0] === "object" &&
      out.messages[0].role === "system"
    if (sawEnvelopeArtifact && !hasOpeningSystem) {
      out.messages = [{ role: "system", content: safeFirstLine }, ...out.messages]
      changed = true
    }
  }

  if (typeof out.input === "string") {
    const r = neutralizeUserString(out.input, false)
    if (r.touched) {
      out.input = r.text
      changed = true
    }
  } else if (Array.isArray(out.input)) {
    let inputChanged = false
    let seenFirstUser = false
    const nextInput = out.input.map((item) => {
      if (!item || typeof item !== "object" || item.role !== "user") return item
      const isFirstUser = !seenFirstUser
      seenFirstUser = true
      if (typeof item.content === "string") {
        const r = neutralizeUserString(item.content, isFirstUser)
        if (!r.touched) return item
        inputChanged = true
        return { ...item, content: r.text }
      }
      if (Array.isArray(item.content)) {
        let blkTouched = false
        let firstTextSeen = false
        const nextBlocks = item.content.map((blk) => {
          if (
            !blk ||
            typeof blk !== "object" ||
            (blk.type !== "input_text" && blk.type !== "text") ||
            typeof blk.text !== "string"
          ) {
            return blk
          }
          const r = neutralizeUserString(blk.text, isFirstUser && !firstTextSeen)
          firstTextSeen = true
          if (!r.touched) return blk
          blkTouched = true
          return { ...blk, text: r.text }
        })
        if (blkTouched) {
          inputChanged = true
          return { ...item, content: nextBlocks }
        }
      }
      return item
    })
    if (inputChanged) {
      out.input = nextInput
      changed = true
    }
  }

  if (!changed) {
    return { json, changed: false, muxed: false, muxToolName: "" }
  }
  return { json: out, changed: true, muxed, muxToolName: muxed ? neutralMuxName : "" }
}
