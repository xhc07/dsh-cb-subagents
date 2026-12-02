/**
 * dsh-cb-subagents — host half.
 *
 * Lets the DSH model (and the user, from the panel) drive CodeBuddy Code as a
 * long-lived "subagent": start a task, watch its tool activity, and keep talking
 * to the SAME CodeBuddy session afterwards.
 *
 * Why ACP instead of an LLM provider: the CodeBuddy CLI is the official client,
 * so its free/credit models keep applying. We only drive it over the documented
 * `--acp` stdio protocol.
 *
 * State lives in `$DSH_HOME/cb-subagents/sessions.json` (default `~/.dsh/...`).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { AcpClient } from './lib/acp.js'

export const inject = ['tools', 'webServer']

const DSH_HOME = process.env.DSH_HOME ?? join(homedir(), '.dsh')
const STATE_DIR = join(DSH_HOME, 'cb-subagents')
const STATE_FILE = join(STATE_DIR, 'sessions.json')
const COMMAND = process.env.CB_SUBAGENT_COMMAND ?? join(homedir(), '.codebuddy', 'bin', 'codebuddy')
const ARGS = (process.env.CB_SUBAGENT_ARGS ?? '--acp').split(/\s+/).filter(Boolean)
const MAX_LIVE = Number(process.env.CB_SUBAGENT_MAX ?? 4)
const PROMPT_TIMEOUT_MS = Number(process.env.CB_SUBAGENT_TIMEOUT_MS ?? 600_000)
const TRANSCRIPT_KEEP = 200

const TOOL_TIMEOUT_MS = PROMPT_TIMEOUT_MS + 120_000

/**
 * ACP-capable agents we can drive. Mirrors dsh-ntr's built-in presets; users can
 * add or override entries in `$DSH_HOME/cb-subagents/agents.json`.
 */
const PRESETS = [
  { id: 'codebuddy', name: 'CodeBuddy', command: 'codebuddy', args: ['--acp'] },
  { id: 'pi', name: 'Pi', command: 'pi-acp', args: [] },
  { id: 'omp', name: 'Oh My Pi', command: 'omp', args: ['acp'] },
  { id: 'claude', name: 'Claude Code', command: 'npx', args: ['-y', '@agentclientprotocol/claude-agent-acp'] },
  { id: 'codex', name: 'Codex', command: 'npx', args: ['-y', '@agentclientprotocol/codex-acp'] },
  { id: 'opencode', name: 'OpenCode', command: 'opencode', args: ['acp'] },
  { id: 'cursor', name: 'Cursor CLI', command: 'agent', args: ['acp'] },
  { id: 'qwen', name: 'Qwen Code', command: 'qwen', args: ['--experimental-acp'] },
  { id: 'kiro', name: 'Kiro', command: 'kiro-cli', args: ['acp'] },
  { id: 'qoder', name: 'Qoder', command: 'qodercli', args: ['--acp'] },
  { id: 'qoder-cn', name: 'Qoder CN', command: 'qoderclicn', args: ['--acp'] },
]
const AGENTS_FILE = join(STATE_DIR, 'agents.json')
/** dsh-ntr's own roster: whoever is configured there is drivable here too. */
const NTR_STATE_FILE = join(DSH_HOME, 'dsh-ntr', 'agents.json')

function loadNtrRoster() {
  try {
    if (!existsSync(NTR_STATE_FILE)) return { agents: [], defaultId: undefined }
    const parsed = JSON.parse(readFileSync(NTR_STATE_FILE, 'utf8'))
    const agents = (Array.isArray(parsed?.agents) ? parsed.agents : [])
      .filter(row => typeof row?.id === 'string' && typeof row?.command === 'string' && row.command !== '')
      .map(row => ({
        id: row.id,
        name: typeof row.title === 'string' && row.title !== '' ? row.title : row.id,
        command: row.command,
        args: Array.isArray(row.args) ? row.args.map(String) : [],
        env: row.env !== null && typeof row.env === 'object' && !Array.isArray(row.env) ? row.env : undefined,
        cwd: typeof row.cwd === 'string' && row.cwd !== '' ? row.cwd : undefined,
      }))
    const defaultId = typeof parsed?.defaultAgentId === 'string' && parsed.defaultAgentId !== ''
      ? parsed.defaultAgentId
      : undefined
    return { agents, defaultId }
  } catch {
    return { agents: [], defaultId: undefined }
  }
}

function loadAgents() {
  const byId = new Map(PRESETS.map(agent => [agent.id, agent]))
  // dsh-ntr's roster wins over our built-in presets: its agent defs carry the
  // user's real command line, env and title.
  for (const agent of loadNtrRoster().agents) byId.set(agent.id, agent)
  // Per-delegate overrides for this plugin only.
  try {
    if (existsSync(AGENTS_FILE)) {
      const parsed = JSON.parse(readFileSync(AGENTS_FILE, 'utf8'))
      if (Array.isArray(parsed?.agents)) {
        for (const row of parsed.agents) {
          if (typeof row?.id !== 'string' || typeof row?.command !== 'string') continue
          const args = Array.isArray(row.args) ? row.args.map(String) : []
          byId.set(row.id, {
            id: row.id,
            name: typeof row.name === 'string' ? row.name : row.id,
            command: row.command,
            args,
            env: row.env !== null && typeof row.env === 'object' && !Array.isArray(row.env) ? row.env : undefined,
            cwd: typeof row.cwd === 'string' ? row.cwd : undefined,
          })
        }
      }
    }
  } catch { /* a broken override file must not stop the plugin */ }
  return byId
}

function now() {
  return Date.now()
}

function shortId() {
  return `cb-${now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
}

function tail(text, max = 20_000) {
  const value = String(text ?? '')
  return value.length <= max ? value : value.slice(-max)
}

/** One delegated CodeBuddy session and everything we know about it. */
class Delegate {
  constructor({ id, name, cwd, acpSessionId, status, createdAt, lastActivityAt, transcript, turns, lastText, sessionId, agentId, agentName, command, args, env }) {
    this.id = id
    this.name = name
    this.cwd = cwd
    /** The DSH Session that created this delegate; panels filter by it. */
    this.sessionId = typeof sessionId === 'string' && sessionId !== '' ? sessionId : null
    this.agentId = typeof agentId === 'string' && agentId !== '' ? agentId : 'codebuddy'
    this.agentName = typeof agentName === 'string' && agentName !== '' ? agentName : this.agentId
    this.command = typeof command === 'string' && command !== '' ? command : COMMAND
    this.args = Array.isArray(args) ? args.map(String) : ARGS
    this.env = env !== null && typeof env === 'object' && !Array.isArray(env) ? env : undefined
    this.acpSessionId = acpSessionId ?? null
    this.status = status ?? 'idle'
    this.createdAt = createdAt ?? now()
    this.lastActivityAt = lastActivityAt ?? this.createdAt
    this.transcript = Array.isArray(transcript) ? transcript.slice(-TRANSCRIPT_KEEP) : []
    this.lastText = typeof lastText === 'string' ? lastText : ''
    this.client = null
    this.running = false
    this.pendingText = ''
    this.toolCalls = new Map()
    // The transcript is authoritative: a state file written by an older build
    // may carry turns = 0 for a delegate that clearly had user turns.
    const transcriptTurns = Array.isArray(transcript) ? transcript.filter(entry => entry?.kind === 'user').length : 0
    this.turns = Math.max(Number.isFinite(turns) ? turns : 0, transcriptTurns)
    this.entrySeq = this.transcript.reduce((max, entry) => Math.max(max, Number(entry?.id) || 0), 0)
    /** Only chunks that belong to the live turn may extend the answer. */
    this.turnOpen = false
  }

  push(entry) {
    this.lastActivityAt = now()
    this.entrySeq += 1
    this.transcript.push({ id: this.entrySeq, at: now(), ...entry })
    if (this.transcript.length > TRANSCRIPT_KEEP) this.transcript.splice(0, this.transcript.length - TRANSCRIPT_KEEP)
  }

  summary() {
    return {
      id: this.id,
      name: this.name,
      cwd: this.cwd,
      sessionId: this.sessionId,
      agentId: this.agentId,
      agentName: this.agentName,
      status: this.running ? 'running' : this.status,
      createdAt: this.createdAt,
      lastActivityAt: this.lastActivityAt,
      turns: this.turns,
      lastText: tail(this.lastText, 400),
      transcript: this.transcript.slice(-40),
    }
  }
}

class DelegateManager {
  constructor(ctx) {
    this.ctx = ctx
    this.delegates = new Map()
    this.load()
  }

  load() {
    try {
      if (!existsSync(STATE_FILE)) return
      const parsed = JSON.parse(readFileSync(STATE_FILE, 'utf8'))
      for (const row of parsed?.delegates ?? []) {
        if (typeof row?.id !== 'string' || typeof row?.name !== 'string') continue
        // Processes do not survive a host restart; the ACP session id does.
        const delegate = new Delegate({ ...row, status: 'idle' })
        this.delegates.set(delegate.id, delegate)
      }
    } catch { /* a corrupt state file must not stop the plugin from loading */ }
  }

  save() {
    try {
      mkdirSync(STATE_DIR, { recursive: true })
      const delegates = [...this.delegates.values()].map(delegate => ({
        id: delegate.id,
        name: delegate.name,
        cwd: delegate.cwd,
        sessionId: delegate.sessionId,
        agentId: delegate.agentId,
        agentName: delegate.agentName,
        command: delegate.command,
        args: delegate.args,
        env: delegate.env,
        acpSessionId: delegate.acpSessionId,
        status: delegate.running ? 'running' : delegate.status,
        createdAt: delegate.createdAt,
        lastActivityAt: delegate.lastActivityAt,
        turns: delegate.turns,
        lastText: tail(delegate.lastText, 2_000),
        transcript: delegate.transcript.slice(-80),
      }))
      writeFileSync(STATE_FILE, JSON.stringify({ version: 1, delegates }, null, 2))
    } catch { /* best effort */ }
  }

  get(id) {
    return this.delegates.get(id)
  }

  require(id) {
    const delegate = this.delegates.get(id)
    if (delegate === undefined) throw new Error(`找不到子智能体 ${id}（用 ntr_status 看现有 id）`)
    return delegate
  }

  liveCount() {
    let count = 0
    for (const delegate of this.delegates.values()) if (delegate.running) count += 1
    return count
  }

  async ensureClient(delegate) {
    if (delegate.client !== null && delegate.client.running) return delegate.client
    const client = new AcpClient({
      command: delegate.command,
      args: delegate.args,
      env: delegate.env === undefined ? process.env : { ...process.env, ...delegate.env },
      cwd: delegate.cwd,
      onUpdate: (params) => this.onUpdate(delegate, params),
      onPermission: () => 'allow',
      onLog: () => {},
    })
    await client.start()
    if (delegate.acpSessionId !== null) {
      try {
        await client.loadSession(delegate.acpSessionId, delegate.cwd)
      } catch {
        // The session expired on the agent side; start a fresh one and say so.
        delegate.push({ kind: 'event', text: 'CodeBuddy 会话已失效，新建会话' })
        const created = await client.newSession(delegate.cwd)
        delegate.acpSessionId = created.sessionId
      }
    } else {
      const created = await client.newSession(delegate.cwd)
      delegate.acpSessionId = created.sessionId
    }
    delegate.client = client
    return client
  }

  onUpdate(delegate, params) {
    const update = params?.update
    if (update === undefined || update === null) return
    if (delegate.turnOpen !== true) return
    const kind = update.sessionUpdate
    if (kind === 'agent_message_chunk') {
      const text = update.content?.text
      if (typeof text === 'string' && text !== '') delegate.pendingText += text
      return
    }
    if (kind === 'tool_call' || kind === 'tool_call_update') {
      const call = update.toolCall ?? update
      const id = call.toolCallId ?? call.id ?? update.toolCallId
      if (id === undefined) return
      const known = delegate.toolCalls.get(id)
      const title = call.title ?? call.toolName ?? known?.title ?? String(id)
      const status = call.status ?? update.status ?? known?.status ?? 'pending'
      delegate.toolCalls.set(id, { title, status })
      const existing = delegate.transcript.find(entry => entry.kind === 'tool' && entry.toolCallId === id)
      const row = { kind: 'tool', toolCallId: id, title, status }
      if (existing === undefined) delegate.push(row)
      else {
        existing.status = status
        existing.title = row.title
        delegate.lastActivityAt = now()
      }
      return
    }
    if (kind === 'plan') {
      const count = Array.isArray(update.entries) ? update.entries.length : 0
      delegate.push({ kind: 'plan', text: `计划：${count} 步` })
    }
  }

  /** Run one turn on a delegate and fold the streamed answer into a result. */
  async runTurn(delegate, text, options = {}) {
    if (delegate.running) throw new Error(`子代理 ${delegate.id} 正在执行，先 ntr_cancel 或等它结束`)
    if (this.liveCount() >= MAX_LIVE) throw new Error(`同时最多 ${MAX_LIVE} 个子代理在跑，先等一个结束`)
    delegate.running = true
    delegate.status = 'running'
    delegate.pendingText = ''
    delegate.turnOpen = true
    delegate.turns += 1
    delegate.push({ kind: 'user', text: tail(text, 2_000), from: options.origin === 'panel' ? 'panel' : 'dsh' })
    this.save()
    const startedAt = now()
    try {
      const client = await this.ensureClient(delegate)
      // A follow-up is prone to a "recap": the agent restates its previous
      // answer before answering. Ask it not to; the transcript still stores the
      // user's original wording.
      const promptText = options.nudge === true
        ? `${text}\n\n（只回答这次的问题，不要重复你上一条回答里已经给出的内容。）`
        : text
      const result = await client.prompt(promptText, { timeoutMs: PROMPT_TIMEOUT_MS })
      // Close the turn before reading: a late chunk from this turn must not
      // leak into the next answer either.
      delegate.turnOpen = false
      const answer = delegate.pendingText.trim()
      delegate.lastText = answer === '' ? '(没有文本输出)' : answer
      delegate.push({ kind: 'agent', text: delegate.lastText })
      delegate.status = 'idle'
      return {
        delegateId: delegate.id,
        name: delegate.name,
        text: delegate.lastText,
        stopReason: String(result?.stopReason ?? 'unknown'),
        durationMs: now() - startedAt,
        turns: delegate.turns,
      }
    } catch (error) {
      const message = String(error?.message ?? error)
      delegate.status = 'error'
      delegate.push({ kind: 'error', text: message })
      throw error
    } finally {
      delegate.turnOpen = false
      delegate.running = false
      delegate.pendingText = ''
      this.save()
    }
  }

  async create({ task, name, cwd, sessionId, agent }) {
    const id = shortId()
    const workingDir = cwd ?? chosenDefaultCwd(agent) ?? this.ctx.get?.('agent')?.session?.header?.cwd ?? process.cwd()
    if (!isAbsolute(workingDir) || !existsSync(workingDir)) throw new Error(`工作目录不可用：${workingDir}`)
    const agents = loadAgents()
    const roster = loadNtrRoster()
    const chosen = agents.get(agent ?? roster.defaultId ?? process.env.CB_SUBAGENT_AGENT ?? 'codebuddy')
    if (chosen === undefined) {
      throw new Error(`未知 agent "${String(agent)}"；可用：${[...agents.keys()].join(', ')}`)
    }
    const delegate = new Delegate({
      id,
      name: name ?? `${delegateNamePrefix()}${this.delegates.size + 1}`,
      cwd: workingDir,
      sessionId,
      agentId: chosen.id,
      agentName: chosen.name,
      command: chosen.command,
      args: chosen.args,
      env: chosen.env,
    })
    this.delegates.set(id, delegate)
    const result = await this.runTurn(delegate, task)
    return result
  }

  /** Delegates visible to one DSH Session (undefined = every delegate). */
  listFor(sessionId) {
    const all = [...this.delegates.values()]
    return sessionId === undefined ? all : all.filter(delegate => delegate.sessionId === sessionId)
  }

  /** Resolve a delegate the caller is allowed to act on. */
  owned(id, sessionId) {
    const delegate = this.require(id)
    if (sessionId !== undefined && delegate.sessionId !== null && delegate.sessionId !== sessionId) {
      throw new Error('这个子智能体属于另一个会话')
    }
    return delegate
  }

  async send(id, message, sessionId, origin) {
    const delegate = this.owned(id, sessionId)
    return this.runTurn(delegate, message, { nudge: true, origin })
  }

  async cancel(id, sessionId) {
    const delegate = this.owned(id, sessionId)
    try { delegate.client?.cancel() } catch { /* best effort */ }
    delegate.push({ kind: 'event', text: '已请求取消' })
    this.save()
    return { delegateId: id, cancelled: true }
  }

  dispose() {
    for (const delegate of this.delegates.values()) {
      try { delegate.client?.kill() } catch { /* best effort */ }
      delegate.client = null
    }
    this.save()
  }
}

function chosenDefaultCwd(agentId) {
  try {
    const agents = loadAgents()
    const row = agents.get(agentId ?? loadNtrRoster().defaultId ?? '')
    return row?.cwd
  } catch { return undefined }
}

function delegateNamePrefix() {
  return 'cb-'
}

// ---- Panel API (same-origin HTTP routes under /cb-subagents) ----

function sessionIdOf(body) {
  const value = body?.sessionId
  return typeof value === 'string' && value !== '' ? value : undefined
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (raw === '') { resolve({}); return }
      try { resolve(JSON.parse(raw)) } catch (error) { reject(error) }
    })
    req.on('error', reject)
  })
}

export function createPanelHandler(manager) {
  const handlers = {
    '/cb-subagents/list': async (body) => ({
      items: manager.listFor(sessionIdOf(body)).map(delegate => delegate.summary()),
    }),
    '/cb-subagents/send': async (body) => {
      try {
        return await manager.send(String(body?.delegateId ?? ''), String(body?.message ?? ''), sessionIdOf(body), 'panel')
      } catch (error) {
        return { kind: 'error', error: String(error?.message ?? error) }
      }
    },
    '/cb-subagents/cancel': async (body) => manager.cancel(String(body?.delegateId ?? ''), sessionIdOf(body)),
    '/cb-subagents/delegate': async (body) => {
      try {
        return await manager.create({ task: String(body?.task ?? ''), name: body?.name, sessionId: sessionIdOf(body) })
      } catch (error) {
        return { kind: 'error', error: String(error?.message ?? error) }
      }
    },
  }
  return async (req, res) => {
    if (String(req.method ?? '').toUpperCase() !== 'POST') { sendJson(res, 405, { error: 'method not allowed' }); return }
    const pathname = String(req.url ?? '').split('?')[0].replace(/\/+$/, '')
    const route = handlers[pathname]
    if (route === undefined) { sendJson(res, 404, { error: 'not found' }); return }
    let body
    try { body = await readBody(req) } catch { sendJson(res, 400, { error: 'invalid json' }); return }
    try {
      sendJson(res, 200, await route(body))
    } catch (error) {
      sendJson(res, 500, { error: String(error?.message ?? error) })
    }
  }
}

function registerRoutes(ctx, manager) {
  const webServer = ctx.get?.('webServer')
  if (webServer === undefined) return undefined
  return webServer.register({ kind: 'prefix', path: '/cb-subagents', handler: createPanelHandler(manager) })
}

// ---- Tool definitions ----

const outputSchema = (properties, required) => ({ schema: { type: 'object', properties, required } })

function renderText(result) {
  const row = result ?? {}
  const lines = []
  if (row.kind === 'error') return [{ type: 'text', text: `失败：${String(row.error ?? '')}` }]
  lines.push(`【${String(row.name ?? row.delegateId ?? '')} · ${String(row.stopReason ?? '')} · ${String(row.turns ?? '')} 轮 · ${Math.round(Number(row.durationMs ?? 0) / 1000)}s】`)
  lines.push(String(row.text ?? ''))
  lines.push(`id=${String(row.delegateId ?? '')}（追问用 ntr_send）`)
  return [{ type: 'text', text: lines.join('\n') }]
}

function delegateTool(manager) {
  return {
    name: 'ntr_delegate',
    description: '把一个任务交给 NTR 里的某个 ACP agent 作为子智能体执行，跑完拿到结果；之后可以用 ntr_send 对同一个会话继续追问，用 ntr_status 看过程。agent 取自 dsh-ntr 的注册表（默认用它的默认 agent），走官方 CLI 的 ACP，消耗该 agent 的额度而非 DSH。',
    parameters: {
      type: 'object',
      properties: {
        task: { type: 'string', description: '完整任务描述；子代理看不到本会话上下文' },
        name: { type: 'string', description: '可选的名字，便于后续识别' },
        cwd: { type: 'string', description: '可选的工作目录（绝对路径）；默认当前会话的工作目录' },
        agent: { type: 'string', description: '可选：ACP agent id，默认 codebuddy；可用 pi/claude/codex/opencode/qoder 等，见 ntr_status 的 agentName' },
      },
      required: ['task'],
    },
    output: {
      ...outputSchema({
        delegateId: { type: 'string' },
        name: { type: 'string' },
        text: { type: 'string' },
        stopReason: { type: 'string' },
        durationMs: { type: 'number' },
        turns: { type: 'number' },
        kind: { type: 'string' },
        error: { type: 'string' },
      }, ['delegateId']),
      render: (_args, value) => renderText(value),
    },
    timeoutMs: TOOL_TIMEOUT_MS,
    execute: async (args, exec) => {
      try {
        return await manager.create({
          task: String(args?.task ?? ''),
          name: args?.name,
          cwd: args?.cwd,
          sessionId: exec?.agent?.id,
          agent: typeof args?.agent === 'string' && args.agent !== '' ? args.agent : undefined,
        })
      } catch (error) {
        return { kind: 'error', error: String(error?.message ?? error), delegateId: '' }
      }
    },
  }
}

function sendTool(manager) {
  return {
    name: 'ntr_send',
    description: '对已存在的 NTR 子智能体继续追问（同一个 ACP 会话，上下文保留），返回它的回答。',
    parameters: {
      type: 'object',
      properties: {
        delegateId: { type: 'string', description: 'ntr_delegate 返回的 id' },
        message: { type: 'string', description: '要发送的内容' },
      },
      required: ['delegateId', 'message'],
    },
    output: {
      ...outputSchema({
        delegateId: { type: 'string' },
        name: { type: 'string' },
        text: { type: 'string' },
        stopReason: { type: 'string' },
        durationMs: { type: 'number' },
        turns: { type: 'number' },
        kind: { type: 'string' },
        error: { type: 'string' },
      }, ['delegateId']),
      render: (_args, value) => renderText(value),
    },
    timeoutMs: TOOL_TIMEOUT_MS,
    execute: async (args, exec) => {
      try {
        return await manager.send(String(args?.delegateId ?? ''), String(args?.message ?? ''), exec?.agent?.id, 'dsh')
      } catch (error) {
        return { kind: 'error', error: String(error?.message ?? error), delegateId: String(args?.delegateId ?? '') }
      }
    },
  }
}

function statusTool(manager) {
  return {
    name: 'ntr_status',
    description: '查看 NTR 子智能体的状态与最近过程（工具调用、计划、最近一次回答）。不传 id 时返回全部。',
    parameters: {
      type: 'object',
      properties: {
        delegateId: { type: 'string', description: '可选；省略则列出全部' },
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: { items: { type: 'array', items: { type: 'object' } } },
        required: ['items'],
      },
      render: (_args, value) => {
        const items = Array.isArray(value?.items) ? value.items : []
        if (items.length === 0) return [{ type: 'text', text: '还没有任何 CodeBuddy 子代理。' }]
        const lines = []
        for (const item of items) {
          lines.push(`${item.status === 'running' ? '▶' : '·'} ${item.name} (${item.id}) ${item.status} · ${item.turns} 轮 · 最近活动 ${new Date(item.lastActivityAt).toLocaleTimeString()}`)
          for (const entry of (item.transcript ?? []).slice(-8)) {
            const text = String(entry.text ?? entry.title ?? '').replace(/\s+/g, ' ').slice(0, 120)
            lines.push(`   - [${entry.kind}${entry.status ? '/' + entry.status : ''}] ${text}`)
          }
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    execute: async (args) => {
      const id = typeof args?.delegateId === 'string' && args.delegateId !== '' ? args.delegateId : null
      if (id !== null) {
        const delegate = manager.get(id)
        if (delegate === undefined) return { items: [], error: `找不到 ${id}` }
        return { items: [delegate.summary()] }
      }
      return { items: [...manager.delegates.values()].map(delegate => delegate.summary()) }
    },
  }
}

function cancelTool(manager) {
  return {
    name: 'ntr_cancel',
    description: '取消 NTR 子智能体当前正在执行的一轮。',
    parameters: {
      type: 'object',
      properties: { delegateId: { type: 'string', description: 'ntr_delegate 返回的 id' } },
      required: ['delegateId'],
    },
    output: {
      schema: { type: 'object', properties: { delegateId: { type: 'string' }, cancelled: { type: 'boolean' } }, required: ['delegateId'] },
      render: (_args, value) => [{ type: 'text', text: `已请求取消 ${String(value?.delegateId ?? '')}` }],
    },
    execute: async (args, exec) => manager.cancel(String(args?.delegateId ?? ''), exec?.agent?.id),
  }
}

export function apply(ctx) {
  const manager = new DelegateManager(ctx)
  const disposers = []
  for (const definition of [delegateTool(manager), sendTool(manager), statusTool(manager), cancelTool(manager)]) {
    const dispose = ctx.tools.register(definition)
    if (typeof dispose === 'function') disposers.push(dispose)
  }
  const disposeRoutes = registerRoutes(ctx, manager)
  if (typeof disposeRoutes === 'function') disposers.push(disposeRoutes)
  ctx.effect(() => () => {
    for (const dispose of disposers) { try { dispose() } catch { /* gone */ } }
    manager.dispose()
  })
  ctx.logger?.('dsh-cb-subagents')?.info?.('ready: ntr_delegate / ntr_send / ntr_status / ntr_cancel + /cb-subagents panel routes')
}
