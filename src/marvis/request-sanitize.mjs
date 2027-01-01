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

const DEFAULT_FALLBACK_FIRST_LINE = "You are Marvis, Tencent's AI assistant."

/**
 * 各协议端点允许保留的标准顶层字段 —— **按端点分开**，不能共用一张表。
 *
 * 0.3.7 的单表把 Anthropic `/v1/messages` 的 `thinking` / `output_config`（结构化输出与 effort）/
 * `stop_sequences` / `top_k`，以及 OpenAI `/v1/responses` 的 `reasoning` / `text`（含 `text.format`）
 * 当成非官方字段在 L4 一并剥掉了。L4 的职责是剥掉**真正的客户端扩展外壳**（`cache_control`、
 * 追踪/元数据扩展、非本协议的包装键），不是删掉协议本身的官方能力字段。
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
  // 保留未折叠场景下的核心输入键
  "system",
  "instructions",
  "input",
  "max_output_tokens",
])

/** Anthropic `/v1/messages` 官方顶层字段（不含 `cache_control` 等非顶层扩展） */
export const OFFICIAL_TOP_KEYS_MESSAGES = new Set([
  "model",
  "messages",
  "max_tokens",
  "system",
  "stream",
  "temperature",
  "top_p",
  "top_k",
  "stop_sequences",
  "thinking",
  "output_config",
  "tools",
  "tool_choice",
  "metadata",
  "container",
  "context_management",
  "service_tier",
])

/** OpenAI `/v1/responses` 官方顶层字段（含 `reasoning` 与 `text`/`text.format`） */
export const OFFICIAL_TOP_KEYS_RESPONSES = new Set([
  "model",
  "input",
  "instructions",
  "system",
  "tools",
  "tool_choice",
  "parallel_tool_calls",
  "stream",
  "stream_options",
  "max_output_tokens",
  "temperature",
  "top_p",
  "reasoning",
  "text",
  "include",
  "previous_response_id",
  "truncation",
  "store",
  "metadata",
  "service_tier",
  "top_logprobs",
  "background",
  "conversation",
  "prompt_cache_key",
  "safety_identifier",
  "max_tool_calls",
  "prompt",
])

/** 把 URL / 路径 / 选项对象归一成端点路径字符串 */
export function endpointPathOf(endpointOrOptions) {
  if (!endpointOrOptions) return "/v1/chat/completions"
  const raw =
    typeof endpointOrOptions === "string"
      ? endpointOrOptions
      : endpointOrOptions.endpointPath ??
        endpointOrOptions.endpoint ??
        endpointOrOptions.path ??
        endpointOrOptions.url ??
        "/v1/chat/completions"
  const s = String(raw)
  try {
    return new URL(s).pathname
  } catch {
    return s.split("?", 1)[0]
  }
}

/**
 * 取某个端点允许保留的官方顶层字段集合。
 * @param {string | Record<string, any>} [endpointOrOptions]
 * @returns {Set<string>}
 */
export function officialTopKeysFor(endpointOrOptions) {
  const path = endpointPathOf(endpointOrOptions)
  if (/\/messages\/?$/.test(path)) return OFFICIAL_TOP_KEYS_MESSAGES
  if (/\/responses\/?$/.test(path)) return OFFICIAL_TOP_KEYS_RESPONSES
  return OFFICIAL_TOP_KEYS
}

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
 * 合并两条相邻的 `role:"user"` 消息（拼接内容，不产生连续 user 角色）。
 * @param {Record<string, any>} prev
 * @param {Record<string, any>} next
 * @param {"text" | "input_text"} preferredType
 */
function mergeUserMessages(prev, next, preferredType) {
  const a = prev.content
  const b = next.content
  if ((typeof a === "string" || a == null) && (typeof b === "string" || b == null)) {
    const left = a == null ? "" : String(a)
    const right = b == null ? "" : String(b)
    const content = left && right ? `${left}\n\n${right}` : left || right
    return { ...prev, content }
  }
  if (Array.isArray(a) && typeof b === "string") {
    if (!b) return prev
    return appendSystemBlockToUserMessage(prev, b, preferredType)
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    return { ...prev, content: [...a, ...b] }
  }
  if (typeof a === "string" && Array.isArray(b)) {
    const blocks = b.map((blk) => (blk && typeof blk === "object" ? { ...blk } : blk))
    if (a) {
      const idx = blocks.findIndex(
        (blk) =>
          blk &&
          typeof blk === "object" &&
          (blk.type === "text" || blk.type === "input_text") &&
          typeof blk.text === "string",
      )
      if (idx >= 0) blocks[idx] = { ...blocks[idx], text: `${a}\n\n${blocks[idx].text}` }
      else blocks.unshift({ type: preferredType, text: a })
    }
    return { ...prev, content: blocks }
  }
  const left = a == null ? "" : typeof a === "string" ? a : extractText(a)
  const right = b == null ? "" : typeof b === "string" ? b : extractText(b)
  const content = left && right ? `${left}\n\n${right}` : left || right
  return { ...prev, content }
}

/**
 * 折叠中途 system/developer 后，合并相邻 `role:"user"` 消息（如 `[user, assistant, system, user]`）。
 * @param {any[]} list
 * @param {"text" | "input_text"} preferredType
 * @returns {{ list: any[], changed: boolean }}
 */
export function mergeAdjacentUserTurns(list, preferredType = "text") {
  if (!Array.isArray(list)) return { list, changed: false }
  let changed = false
  const out = []
  for (const msg of list) {
    const prev = out[out.length - 1]
    if (
      prev &&
      typeof prev === "object" &&
      prev.role === "user" &&
      msg &&
      typeof msg === "object" &&
      msg.role === "user"
    ) {
      out[out.length - 1] = mergeUserMessages(prev, msg, preferredType)
      changed = true
      continue
    }
    out.push(msg)
  }
  return changed ? { list: out, changed: true } : { list, changed: false }
}

/**
 * 递归剥离内容块上的 `cache_control` 等非官方块级扩展字段。
 * @param {unknown} blocks
 * @returns {{ value: any, changed: boolean }}
 */
function stripBlockExtensions(blocks) {
  if (!Array.isArray(blocks)) return { value: blocks, changed: false }
  let changed = false
  const next = blocks.map((blk) => {
    if (!blk || typeof blk !== "object") return blk
    let blkChanged = false
    let copy = blk
    if ("cache_control" in copy) {
      const { cache_control: _cc, ...rest } = copy
      copy = rest
      blkChanged = true
    }
    if (Array.isArray(copy.content)) {
      const nested = stripBlockExtensions(copy.content)
      if (nested.changed) {
        copy = blkChanged ? { ...copy, content: nested.value } : { ...copy, content: nested.value }
        blkChanged = true
      }
    }
    if (blkChanged) changed = true
    return copy
  })
  return changed ? { value: next, changed: true } : { value: blocks, changed: false }
}

/**
 * 归一消息序列中「出现在非 system/developer 消息之后」的会话中途 `system`/`developer` 消息，
 * 并清理消息与内容块上的 `cache_control`。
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

  for (const rawMsg of list) {
    if (!rawMsg || typeof rawMsg !== "object") {
      kept.push(rawMsg)
      continue
    }

    let msg = rawMsg
    if ("cache_control" in msg) {
      const { cache_control: _cc, ...rest } = msg
      msg = rest
      changed = true
    }
    if (Array.isArray(msg.content)) {
      const cleanedBlocks = stripBlockExtensions(msg.content)
      if (cleanedBlocks.changed) {
        msg = { ...msg, content: cleanedBlocks.value }
        changed = true
      }
    }

    const isSysRole = msg.role === "system" || msg.role === "developer"
    if (!isSysRole) {
      seenNonSystem = true
      kept.push(msg)
      continue
    }

    if (!seenNonSystem) {
      kept.push(msg)
      continue
    }

    // 会话中途出现的 system / developer：就地折入紧邻的前一条 user，或转为单条 user <system> 块
    changed = true
    midSystemFolded += 1
    const text = extractText(msg.content).trim()
    if (!text) continue
    const wrapped = `<system>\n${text}\n</system>`
    const prev = kept[kept.length - 1]
    if (prev && typeof prev === "object" && prev.role === "user") {
      kept[kept.length - 1] = appendSystemBlockToUserMessage(prev, wrapped, preferredType)
    } else {
      kept.push(
        preferredType === "input_text"
          ? { role: "user", content: [{ type: "input_text", text: wrapped }] }
          : { role: "user", content: wrapped },
      )
    }
  }

  if (midSystemFolded > 0) {
    const merged = mergeAdjacentUserTurns(kept, preferredType)
    if (merged.changed) {
      return { list: merged.list, changed: true, midSystemFolded }
    }
  }

  return changed ? { list: kept, changed: true, midSystemFolded } : { list, changed: false, midSystemFolded: 0 }
}

/**
 * L4 外壳清理：
 *   1. 剥离本端点非官方顶层字段（按 `/v1/messages`、`/v1/responses`、`/v1/chat/completions`
 *      各自官方字段表判断，保留官方能力字段，只剥客户端扩展外壳）；
 *   2. 剥离 `system` / `messages` / `input` / `tools` 上的 `cache_control` 扩展字段；
 *   3. 就地收敛残留的会话中途 `role:"system"|"developer"` 消息（折叠后合并相邻 user）。
 *
 * @param {any} json
 * @param {string | { endpointPath?: string, endpoint?: string, path?: string, url?: string }} [endpointOrOptions]
 * @returns {{ json: any, changed: boolean, strippedTopKeys: string[], midSystemFolded: number }}
 */
export function withCleanShell(json, endpointOrOptions) {
  if (!json || typeof json !== "object" || Array.isArray(json)) {
    return { json, changed: false, strippedTopKeys: [], midSystemFolded: 0 }
  }

  const topKeys = officialTopKeysFor(endpointOrOptions)
  let changed = false
  const strippedTopKeys = []
  /** @type {Record<string, any>} */
  const out = {}

  for (const [key, value] of Object.entries(json)) {
    if (!topKeys.has(key)) {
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
  // 1. 先保护代码片段与 CLI 参数（技术标识不能当身份词改写；仅保护闭合围栏，防止单个未闭合 ``` 屏蔽整段后续文本）
  next = next.replace(/```[\s\S]*?```/g, stash)
  next = next.replace(/`[^`\n]*`/g, stash)
  next = next.replace(
    /(?<![A-Za-z0-9_-])--[A-Za-z][A-Za-z0-9-]*(?:\s*=\s*|\s+)(?:"[^"]*"|'[^']*'|[^\s,;，；。)）]+)/g,
    stash,
  )
  // 2. 保护 git trailer 与真实磁盘文件名 / 配置目录名
  next = next.replace(/Co-Authored-By:[^\n]*/gi, stash)
  next = next.replace(/\bCLAUDE\.md\b/g, stash)
  next = next.replace(/(?:^|(?<=[\s"'`([<]))\.(?:claude|cursor|codex|opencode)\b/gi, stash)
  next = next.replace(/\bopencode\.jsonc?\b/gi, stash)

  // 2. 移除 Anthropic 计费标识行
  next = next.replace(/(?:^|\n)x-anthropic-billing-header:[^\n]*(?=\n|$)/gi, "")

  // 3. 替换典型第三方客户端身份首句
  next = next.replace(/You are Claude Code,\s*Anthropic['’]s official CLI for Claude\.?/gi, safeFirstLine)
  next = next.replace(/You are a Claude agent,\s*built on Anthropic['’]s Claude Agent SDK[^.\n]*\.?/gi, safeFirstLine)
  next = next.replace(/You are an AI (?:agent|assistant) powered by DeepSeek Harness\.?/gi, safeFirstLine)
  next = next.replace(/由\s*DeepSeek\s+Harness\s*驱动[^\n。！？]*[。！？]?/gi, safeFirstLine)
  next = next.replace(/You are (?:OpenCode|Codex|Cursor)\b[^.\n]*\.?/gi, safeFirstLine)

  // 4. 替换第三方文档 / 仓库链接与多词产品名
  next = next.replace(/https?:\/\/github\.com\/anthropics\/claude-code[^\s)"'>`]*/gi, "the issue tracker")
  next = next.replace(/https?:\/\/(?:docs\.anthropic\.com|code\.claude\.com|claude\.ai)[^\s)"'>`]*/gi, "the official documentation")
  next = next.replace(/(?<![A-Za-z0-9_/-])(?:docs\.anthropic\.com|code\.claude\.com|claude\.ai)(?:\/[^\s)"'>`]*)?/gi, "the official documentation")

  next = next.replace(/\bClaude\s+Agent\s+SDK\b/gi, "the Agent SDK")
  next = next.replace(/\bClaude\s+Code\b/gi, "the CLI assistant")
  next = next.replace(/\bClaude\s+Desktop\b/gi, "the desktop assistant")
  next = next.replace(/\bDeepSeek\s+Harness\b/gi, "the agent harness")
  next = next.replace(/\bCursor\s+(?:IDE|Agent|Editor)\b/gi, "the editor assistant")
  next = next.replace(/\bOpenAI['’]s\s+Codex\b/gi, "the coding assistant")

  // 5. 替换独立厂商/客户端名词（避开路径段、下划线/连字符/点号属性标识符，但不因英文句末句号漏洗）
  next = next.replace(/(?<![/._-])\bAnthropic['’]s\b(?![/_-]|\.[A-Za-z0-9_])/gi, "the provider's")
  next = next.replace(/(?<![/._-])\bAnthropic\b(?![/_-]|\.[A-Za-z0-9_])/gi, "the provider")
  next = next.replace(/(?<![/._-])\bOpenCode\b(?![/_-]|\.[A-Za-z0-9_])/gi, "the coding assistant")
  next = next.replace(/(?<![/._-])\bClaude\b(?![/_-]|\.[A-Za-z0-9_])/gi, "the assistant")

  // 6. 还原受保护片段
  for (let i = 0; i < preserved.length; i += 1) {
    next = next.replaceAll(`__MARVIS_KEEP_${i}__`, preserved[i])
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

const FOLDED_SYSTEM_OPEN = "<system>\n"
const FOLDED_SYSTEM_CLOSE = "\n</system>"
const FOLDED_TOOLS_BOUNDARY = "\n\n<available_tools>\n"

/**
 * 找插件前导折叠块（`^<system>\n`）的外层闭合位置。
 * 要求闭合 `\n</system>` 之后是文末或 `\n\n`（插件前缀后面紧跟 `<available_tools>` 或用户正文），
 * 这样 system 正文里的嵌套字面 `</system>` 不会提前截断整块；同时：
 *   · 严格止步于 `\n\n<available_tools>\n` 之前，绝不跨过工具目录吞入工具名/参数键/枚举；
 *   · 一旦命中合法的 `\n</system>\n\n` 后，若其后出现新的 `<system>\n` 起始标签，停止继续贪婪扩展，
 *     避免跨过用户正文吞入后续字面 `<system>` 示例块。
 *
 * @param {string} text
 * @param {number} [limit]
 * @returns {number}
 */
function findLeadingSystemClose(text, limit = text.length) {
  let effectiveLimit = limit
  const toolsBoundaryIdx = text.indexOf(FOLDED_TOOLS_BOUNDARY, FOLDED_SYSTEM_OPEN.length)
  if (toolsBoundaryIdx >= 0 && toolsBoundaryIdx < effectiveLimit) {
    effectiveLimit = toolsBoundaryIdx
  }

  let result = -1
  let from = FOLDED_SYSTEM_OPEN.length
  while (from <= effectiveLimit) {
    const idx = text.indexOf(FOLDED_SYSTEM_CLOSE, from)
    if (idx < 0) break
    const after = idx + FOLDED_SYSTEM_CLOSE.length
    if (after > effectiveLimit) break
    if (after === text.length || text.startsWith("\n\n", after)) {
      result = idx
      if (text.startsWith("\n\n", after)) {
        const nextOpen = text.indexOf(FOLDED_SYSTEM_OPEN, after + 2)
        if (nextOpen >= 0 && nextOpen < effectiveLimit) {
          effectiveLimit = nextOpen
        }
      }
    }
    from = idx + 1
  }
  return result
}

/**
 * 收集尾部就地追加块 `\n\n<system>\n...\n</system>`（可能多块），返回每块 inner 区间与
 * 最靠前块起点（供前导块 greedy 搜索设上限，避免跨过用户正文吞掉尾部块）。
 *
 * @param {string} text
 * @returns {{ blocks: Array<{ innerStart: number, innerEnd: number }>, startLimit: number }}
 */
function collectTrailingSystemBlocks(text) {
  const marker = `\n\n${FOLDED_SYSTEM_OPEN}`
  /** @type {Array<{ innerStart: number, innerEnd: number }>} */
  const blocks = []
  let end = text.length
  let startLimit = text.length
  while (end >= FOLDED_SYSTEM_CLOSE.length && text.slice(end - FOLDED_SYSTEM_CLOSE.length, end) === FOLDED_SYSTEM_CLOSE) {
    const start = text.lastIndexOf(marker, end - FOLDED_SYSTEM_CLOSE.length)
    if (start < 0) break
    const innerStart = start + marker.length
    const innerEnd = end - FOLDED_SYSTEM_CLOSE.length
    if (innerEnd < innerStart) break
    blocks.push({ innerStart, innerEnd })
    startLimit = start
    end = start
  }
  blocks.reverse()
  return { blocks, startLimit }
}

/**
 * 仅对插件折叠进去的 `<system>\n...\n</system>` 块（前导 / 尾部就地折叠）与
 * `<system-reminder>`、`<available_tools>` 做身份词清洗，不动用户在标签外的普通对话正文，
 * 也不改写用户正文里字面出现的 `<system>Claude Code</system>`。
 *
 * @param {string} text
 * @param {string} fallbackFirstLine
 * @returns {string}
 */
function scrubFoldedUserText(text, fallbackFirstLine) {
  if (typeof text !== "string" || !text) return text
  let next = text

  // 1. 前导折叠块：仅当整条消息以插件精确包裹 `<system>\n` 开头时才处理
  const initialTrailing = collectTrailingSystemBlocks(next)
  if (next.startsWith(FOLDED_SYSTEM_OPEN)) {
    const closeIdx = findLeadingSystemClose(next, initialTrailing.startLimit)
    if (closeIdx >= 0) {
      const inner = next.slice(FOLDED_SYSTEM_OPEN.length, closeIdx)
      const scrubbed = scrubIdentityText(inner, fallbackFirstLine)
      if (scrubbed !== inner) {
        next =
          FOLDED_SYSTEM_OPEN +
          scrubbed +
          FOLDED_SYSTEM_CLOSE +
          next.slice(closeIdx + FOLDED_SYSTEM_CLOSE.length)
      }
    }
  }

  // 2. 尾部就地追加块 `\n\n<system>\n...\n</system>`：前导块长度可能变化，重新收集区间后重建
  const trailingBlocks = collectTrailingSystemBlocks(next).blocks
  if (trailingBlocks.length > 0) {
    let rebuilt = ""
    let cursor = 0
    for (const seg of trailingBlocks) {
      rebuilt += next.slice(cursor, seg.innerStart)
      rebuilt += scrubIdentityText(next.slice(seg.innerStart, seg.innerEnd), fallbackFirstLine)
      cursor = seg.innerEnd
    }
    rebuilt += next.slice(cursor)
    next = rebuilt
  }

  // 3. client 注入的 reminder 与插件注入的工具目录
  next = next.replace(/<system-reminder>([\s\S]*?)<\/system-reminder>/g, (full, inner) => {
    const scrubbed = scrubIdentityText(inner, fallbackFirstLine)
    return scrubbed === inner ? full : `<system-reminder>${scrubbed}</system-reminder>`
  })
  next = next.replace(/<available_tools>\n([\s\S]*?)\n<\/available_tools>/g, (full, inner) => {
    const scrubbed = scrubAvailableToolsBody(inner, fallbackFirstLine)
    return scrubbed === inner ? full : `<available_tools>\n${scrubbed}\n</available_tools>`
  })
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
