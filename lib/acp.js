/**
 * Minimal Agent Client Protocol (ACP) client over stdio.
 *
 * One instance == one CodeBuddy CLI process (`codebuddy --acp`), which hosts
 * one or more ACP sessions. We deliberately keep it small: JSON-RPC in, JSON-RPC
 * out, plus the handful of server→client requests the CLI can send.
 *
 * Protocol notes (verified against CodeBuddy Code 2.188.0):
 *  - initialize { protocolVersion: 1, clientCapabilities, clientInfo }
 *  - session/new { cwd, mcpServers } → { sessionId }
 *  - session/prompt { sessionId, prompt: [{type:'text', text}] } → { stopReason }
 *  - session/cancel { sessionId }  (notification)
 *  - session/load { sessionId, cwd, mcpServers } → resumes a previous session
 *  - server→client: session/update notifications, session/request_permission
 */
import { spawnAgent, killAgent } from './launch.js'

const REQUEST_TIMEOUT_MS = 30_000

class RpcError extends Error {
  constructor(message, code) {
    super(message)
    this.code = code
  }
}

export class AcpClient {
  /**
   * @param {object} options
   * @param {string} options.command - executable to spawn.
   * @param {string[]} options.args - its arguments.
   * @param {string} options.cwd - working directory for the child process.
   * @param {(update: object) => void} [options.onUpdate] - session/update sink.
   * @param {(request: object) => 'allow'|'deny'} [options.onPermission] - approval policy.
   * @param {(target: string, message: string) => void} [options.onLog]
   */
  constructor(options) {
    this.options = options
    this.child = null
    this.buffer = ''
    this.nextId = 1
    this.pending = new Map()
    this.sessionId = null
    this.alive = false
    this.starting = null
    /** True while `session/load` replays history; those updates are not a turn. */
    this.replaying = false
  }

  get running() {
    return this.alive && this.child !== null
  }

  async start() {
    if (this.starting !== null) return this.starting
    this.starting = this.#start().finally(() => { this.starting = null })
    return this.starting
  }

  async #start() {
    const { command, args, cwd } = this.options
    this.child = spawnAgent(command, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], env: process.env })
    this.alive = true
    this.buffer = ''
    this.child.stdout.setEncoding('utf8')
    this.child.stdout.on('data', chunk => this.#onData(chunk))
    this.child.stderr.setEncoding('utf8')
    this.child.stderr.on('data', chunk => {
      const text = String(chunk)
      // Node/Chromium network-stack noise is not interesting; keep real errors.
      if (/NetworkStorageDB|writeDBwithCachedResponse|no SQL cache|NOT valid/.test(text)) return
      this.options.onLog?.('stderr', text.slice(0, 2000))
    })
    this.child.on('exit', (code, signal) => {
      this.alive = false
      const error = new RpcError(`ACP process exited (code=${code}, signal=${signal})`, 'exited')
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer)
        reject(error)
      }
      this.pending.clear()
    })
    this.child.on('error', (error) => {
      this.alive = false
      this.options.onLog?.('spawn-error', String(error?.message ?? error))
    })

    const init = await this.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'dsh-cb-subagents', version: '0.1.0' },
    }, REQUEST_TIMEOUT_MS)
    this.capabilities = init ?? {}
    return init
  }

  async newSession(cwd) {
    const result = await this.request('session/new', { cwd, mcpServers: [] }, REQUEST_TIMEOUT_MS)
    this.sessionId = result.sessionId
    return result
  }

  async loadSession(sessionId, cwd) {
    // ACP resumes a session by replaying its history as session/update
    // notifications. Those chunks are not new output: without this flag they
    // would be folded into the next answer (observed: the previous answer
    // reappears as a prefix after every host restart).
    this.replaying = true
    try {
      const result = await this.request('session/load', { sessionId, cwd, mcpServers: [] }, REQUEST_TIMEOUT_MS)
      this.sessionId = sessionId
      return result
    } finally {
      this.replaying = false
    }
  }

  /**
   * Send one user turn and wait for the agent to finish it.
   * @param {string} text
   * @param {{timeoutMs?: number, signal?: AbortSignal}} [options]
   */
  async prompt(text, options = {}) {
    if (!this.sessionId) throw new RpcError('no ACP session', 'no-session')
    if (this.child === null) throw new RpcError('ACP process is not running', 'exited')
    return this.request('session/prompt', {
      sessionId: this.sessionId,
      prompt: [{ type: 'text', text }],
    }, options.timeoutMs ?? 600_000, options.signal)
  }

  cancel() {
    if (this.child === null || this.sessionId === null) return
    try {
      this.notify('session/cancel', { sessionId: this.sessionId })
    } catch { /* best effort */ }
  }

  kill() {
    this.alive = false
    // Windows batch shims run through cmd.exe, so a plain kill() would orphan
    // the real agent as a grandchild; killAgent() escalates to `taskkill /T`.
    killAgent(this.child, message => this.options.onLog?.('kill', message))
    this.child = null
  }

  notify(method, params) {
    if (this.child === null) return
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n')
  }

  request(method, params, timeoutMs = REQUEST_TIMEOUT_MS, signal) {
    if (this.child === null) return Promise.reject(new RpcError('ACP process is not running', 'exited'))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new RpcError(`${method} timed out after ${timeoutMs}ms`, 'timeout'))
      }, timeoutMs)
      const onAbort = () => {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(new RpcError(`${method} aborted`, 'aborted'))
      }
      if (signal) {
        if (signal.aborted) { onAbort(); return }
        signal.addEventListener('abort', onAbort, { once: true })
      }
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
          resolve(value)
        },
        reject: (error) => {
          clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
          reject(error)
        },
        timer,
      })
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })
  }

  #onData(chunk) {
    this.buffer += chunk
    let index
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).trim()
      this.buffer = this.buffer.slice(index + 1)
      if (line === '') continue
      let message
      try { message = JSON.parse(line) } catch { continue }
      this.#onMessage(message)
    }
  }

  #onMessage(message) {
    if (typeof message.method === 'string') {
      if (message.id !== undefined) { this.#onServerRequest(message); return }
      if (message.method === 'session/update') {
        if (this.replaying) return
        this.options.onUpdate?.(message.params)
      }
      return
    }
    const entry = this.pending.get(message.id)
    if (entry === undefined) return
    this.pending.delete(message.id)
    entry.timer && clearTimeout(entry.timer)
    if (message.error) entry.reject(new RpcError(message.error.message ?? 'ACP error', message.error.code))
    else entry.resolve(message.result)
  }

  #onServerRequest(message) {
    const method = message.method
    if (method === 'session/request_permission') {
      const options = Array.isArray(message.params?.options) ? message.params.options : []
      const policy = this.options.onPermission?.(message.params, options) ?? 'allow'
      const preferred = options.find(option => /allow/i.test(String(option?.kind ?? ''))) ?? options[0]
      if (policy === 'deny' || preferred === undefined) {
        this.#reply(message.id, { outcome: { outcome: 'cancelled' } })
        return
      }
      this.#reply(message.id, { outcome: { outcome: 'selected', optionId: preferred.optionId } })
      return
    }
    // The agent is expected to use its own fs/terminal tools; answer unknown
    // server requests with an explicit error instead of hanging the turn.
    this.#replyError(message.id, -32601, `unsupported client method: ${method}`)
  }

  #reply(id, result) {
    this.child?.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
  }

  #replyError(id, code, message) {
    this.child?.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n')
  }
}
