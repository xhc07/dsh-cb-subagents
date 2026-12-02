/**
 * Cross-platform launch of an ACP agent process.
 *
 * Why this module exists
 * ----------------------
 * On Windows, npm / pnpm install CLI entry points as `.cmd` shims
 * (`codebuddy.cmd`, `npx.cmd`, `pnpm.cmd`, …). `child_process.spawn()` without
 * `shell: true` cannot execute those: libuv calls CreateProcess, which only
 * loads PE images, so Node throws `EINVAL` and the caller sees `spawn EINVAL`.
 *
 * Since Node 18.20 / 20.12 / 21.7 this is enforced on purpose (CVE-2024-27980:
 * a `.cmd` was silently executed through `cmd.exe`, which made argument
 * injection possible). So the two supported ways to run a `.cmd` are:
 *
 *   1. `shell: true` — but Node joins an args array with spaces without
 *      quoting, which is deprecated and breaks any path containing a space.
 *   2. Wrap it explicitly: `cmd.exe /d /s /c "<quoted command line>"` with
 *      `windowsVerbatimArguments: true`, so Node hands the line to
 *      CreateProcess untouched and every quote is ours.
 *
 * This module implements (2) and leaves everything else alone:
 *
 *   native `.exe` / POSIX binary  → spawn(command, args)   (unchanged)
 *   `.cmd` / `.bat` on win32      → spawn(cmd.exe, ['/d','/s','/c','"…"'])
 *
 * A second problem comes with the wrapper: killing `cmd.exe` does not kill the
 * process it started, so `child.kill()` would leave CodeBuddy running and the
 * ACP stdio pipes dangling. `killAgent()` therefore tells `taskkill /T` to kill
 * the whole tree when the child was launched through a shim.
 *
 * Portability: on POSIX nothing here changes behaviour; `.cmd` is matched only
 * when `process.platform === 'win32'`.
 */

import { spawn } from 'node:child_process'

/** Marker set on children that were launched through cmd.exe. */
const SHIM_MARK = Symbol.for('dsh-cb-subagents.winshim')

/** `true` for a Windows batch shim path (`.cmd` / `.bat`). */
const SHIM_RE = /\.(cmd|bat)$/i

/** Characters that force a token to be quoted inside a cmd.exe command line. */
const CMD_META_RE = /[\s"^&|<>()%!]/

/**
 * Strip one layer of surrounding double quotes.
 *
 * `agents.json` users often paste `"C:\Program Files\…\agent.cmd"` with quotes.
 * Re-quoting that verbatim would produce `""C:\…""`, which cmd.exe reads as two
 * arguments, so unwrap first.
 *
 * @param {string} value raw token
 * @returns {string}
 */
export function unwrapQuotes(value) {
  const text = String(value)
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    return text.slice(1, -1)
  }
  return text
}

/**
 * Quote one token for `cmd.exe /s /c`.
 *
 * Two layers are involved, and they disagree:
 *  - cmd.exe treats the text inside `"…"` as literal, except that a `"` ends the
 *    run when it is the first character after `=`, `;`, `,` or whitespace.
 *  - the child's CRT then applies MSVCRT rules to a quoted argument: `\"` is a
 *    literal quote, and an even number of backslashes before the closing quote
 *    becomes literal backslashes.
 *
 * The transformation below is the standard compromise: double the backslashes
 * that precede a quote, escape the quote, double trailing backslashes, then wrap
 * the whole token. Tokens without cmd metacharacters are returned untouched, so
 * ordinary paths and flags stay readable in logs.
 *
 * @param {unknown} value token
 * @returns {string} quoted token
 */
export function quoteForCmd(value) {
  const text = unwrapQuotes(value)
  if (text === '') return '""'
  if (!CMD_META_RE.test(text)) return text
  const escaped = text
    .replace(/(\\*)"/g, '$1$1\\"') // backslashes before an inner quote
    .replace(/(\\+)$/, '$1$1') // trailing backslashes before the closing quote
  return `"${escaped}"`
}

/**
 * Build the spawn triple for one agent launch.
 *
 * @param {string} command configured command (native binary or `.cmd` shim)
 * @param {string[]} [args] configured arguments
 * @param {{platform?: NodeJS.Platform, comspec?: string}} [opts] test seams
 * @returns {{file: string, args: string[], options: object, shimmed: boolean, commandLine: string}}
 */
export function planLaunch(command, args = [], opts = {}) {
  const platform = opts.platform ?? process.platform
  const raw = unwrapQuotes(String(command ?? ''))
  const list = Array.isArray(args) ? args.map(value => String(value)) : []

  if (platform !== 'win32' || !SHIM_RE.test(raw)) {
    return {
      file: raw,
      args: list,
      options: {},
      shimmed: false,
      commandLine: [raw, ...list].join(' '),
    }
  }

  // cmd.exe strips the outer pair only when /s is present, so the whole line is
  // wrapped once more:  /c ""C:\a b\agent.cmd" --acp"
  const commandLine = [raw, ...list].map(quoteForCmd).join(' ')
  const comspec = opts.comspec ?? process.env.ComSpec ?? process.env.COMSPEC ?? 'cmd.exe'
  return {
    file: comspec,
    args: ['/d', '/s', '/c', `"${commandLine}"`],
    // Hand the line to CreateProcess verbatim: without this Node re-quotes the
    // single /c argument and cmd.exe receives the quotes as literal text.
    options: { windowsVerbatimArguments: true },
    shimmed: true,
    commandLine,
  }
}

/**
 * `spawn()` an agent, transparently wrapping Windows batch shims.
 *
 * @param {string} command configured command
 * @param {string[]} [args] configured arguments
 * @param {object} [options] ordinary `spawn` options (`cwd`, `env`, `stdio`, …)
 * @returns {import('node:child_process').ChildProcess}
 */
export function spawnAgent(command, args = [], options = {}) {
  const plan = planLaunch(command, args)
  const child = spawn(plan.file, plan.args, {
    windowsHide: true,
    ...options,
    ...plan.options,
  })
  if (plan.shimmed) child[SHIM_MARK] = true
  return child
}

/**
 * Terminate an agent started by {@link spawnAgent}.
 *
 * A shimmed child is a `cmd.exe` whose real agent is a grandchild; `child.kill()`
 * would orphan it (and leave the ACP stdio pipe open). `taskkill /T /F` walks the
 * tree instead. Native children keep the usual SIGTERM → SIGKILL escalation.
 *
 * @param {import('node:child_process').ChildProcess | null} child
 * @param {(message: string) => void} [onLog]
 */
export function killAgent(child, onLog) {
  if (child === null || child === undefined) return
  if (child.exitCode !== null || child.signalCode !== null) return

  if (child[SHIM_MARK]) {
    try {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], {
        stdio: 'ignore',
        windowsHide: true,
      })
      killer.on('error', error => onLog?.(`taskkill failed: ${error?.message ?? error}`))
    } catch (error) {
      onLog?.(`taskkill threw: ${error?.message ?? error}`)
      try { child.kill() } catch { /* already gone */ }
    }
    return
  }

  try { child.kill('SIGTERM') } catch { /* already gone */ }
  setTimeout(() => {
    try {
      if (child.exitCode === null) child.kill('SIGKILL')
    } catch { /* gone */ }
  }, 2_000).unref?.()
}
