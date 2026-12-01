/**
 * dsh-cb-subagents — client half.
 *
 * Header chip ("⚡ CodeBuddy 子智能体") between the agent-preset chip and
 * "移动到工作区", opening a popover with one block per DSH Session's delegates.
 *
 * Transcript rendering: conversation bubbles (user right, agent left) with tool
 * activity as compact status rows between them, grouped by turn — not a flat
 * log dump.
 *
 * Hardening carried over from review: alive guards after every await, in-flight
 * aborts on unmount, interval polling with an in-flight flag, Set-based busy,
 * synchronous double-submit guard, IME-safe Enter, real buttons, stable keys,
 * opt-in auto-scroll.
 */
window.__ModuleLoader__.load({
  id: 'dsh-cb-subagents',
  factory(require) {
    const React = require('react')
    const ReactDOM = require('react-dom')
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState } = React

    const API = '/cb-subagents'
    const POLL_MS = 3_000
    const LIST_TIMEOUT_MS = 15_000
    const SEND_TIMEOUT_MS = 12 * 60_000
    const BUBBLE_CLAMP = 1200
    const TRANSCRIPT_WINDOW = 60
    const PANEL_WIDTH = 440

    const T = {
      surface: 'var(--dsw-alias-bg-overlay, var(--dsw-alias-bg-layer-1, #fff))',
      border: 'var(--dsw-alias-border-l1, rgba(128,128,128,.25))',
      borderStrong: 'var(--dsw-alias-border-l2, rgba(128,128,128,.4))',
      text: 'var(--dsw-alias-label-primary, inherit)',
      muted: 'var(--dsw-alias-label-secondary, rgba(128,128,128,.8))',
      brand: 'var(--dsw-alias-brand-primary, #247bbf)',
      ok: 'var(--dsw-alias-state-success-primary, #3bb98a)',
      busy: 'var(--dsw-alias-brand-primary, #3b9dff)',
      danger: 'var(--dsw-alias-state-error-primary, #e05555)',
      idle: 'var(--dsw-alias-state-idle-primary, #999)',
      layer2: 'var(--dsw-alias-bg-layer-2, rgba(128,128,128,.06))',
    }

    const STATUS_COLOR = { running: T.busy, idle: T.ok, error: T.danger }
    const STATUS_TEXT = { running: '运行中', idle: '空闲', error: '出错' }

    function timeOf(at) {
      try { return new Date(at).toLocaleTimeString() } catch { return '' }
    }

    async function call(path, body, timeoutMs, signal) {
      const controller = new AbortController()
      let timedOut = false
      const timer = setTimeout(() => { timedOut = true; controller.abort() }, timeoutMs)
      const forward = () => controller.abort()
      if (signal !== undefined) {
        if (signal.aborted) controller.abort()
        else signal.addEventListener('abort', forward, { once: true })
      }
      try {
        const response = await fetch(API + path, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body ?? {}),
          signal: controller.signal,
        })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        return await response.json()
      } catch (error) {
        if (timedOut) throw new Error(`请求超时（${Math.round(timeoutMs / 1000)}s）`)
        throw error
      } finally {
        clearTimeout(timer)
        signal?.removeEventListener?.('abort', forward)
      }
    }

    /** Split a flat transcript into turns, each starting at a user row. */
    function turnsOf(transcript) {
      const turns = []
      let current = null
      for (const entry of transcript) {
        if (entry.kind === 'user' || current === null) {
          current = { user: entry.kind === 'user' ? entry : null, items: [] }
          turns.push(current)
          if (entry.kind === 'user') continue
        }
        current.items.push(entry)
      }
      return turns
    }

    function Expand({ text, limit }) {
      const [open, setOpen] = useState(false)
      if (text.length <= limit) return h(React.Fragment, null, text)
      return h(React.Fragment, null,
        open ? text : text.slice(0, limit) + '…',
        h('button', {
          type: 'button',
          onClick: () => setOpen(value => !value),
          style: {
            display: 'block', marginTop: 4, padding: 0, fontSize: 11, cursor: 'pointer',
            background: 'none', border: 'none', color: T.muted, textDecoration: 'underline',
          },
        }, open ? '收起' : `展开全文（${text.length} 字）`),
      )
    }

    function Bubble({ role, entry, label }) {
      const text = String(entry.text ?? '').trim()
      const isUser = role === 'user'
      const isError = role === 'error'
      return h('div', {
        style: {
          display: 'flex', flexDirection: 'column', gap: 2,
          alignSelf: isUser ? 'flex-end' : 'flex-start',
          alignItems: isUser ? 'flex-end' : 'flex-start',
          maxWidth: isUser ? '82%' : '94%',
        },
      },
      label !== undefined && h('div', {
        style: { fontSize: 10, lineHeight: 1.2, color: T.muted, padding: '0 4px' },
      }, label),
      h('div', {
        style: {
          background: isError ? 'rgba(224,85,85,.10)' : T.layer2,
          border: `1px solid ${isError ? T.danger : T.border}`,
          borderRadius: isUser ? '12px 12px 3px 12px' : '12px 12px 12px 3px',
          padding: '6px 10px',
          fontSize: 12,
          lineHeight: 1.55,
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-word',
          color: isError ? T.danger : T.text,
        },
      }, h(Expand, { text, limit: BUBBLE_CLAMP })),
      )
    }

    function ToolRow({ entry }) {
      const status = String(entry.status ?? '')
      const color = status === 'completed' ? T.ok
        : status === 'failed' || status === 'error' ? T.danger
          : status === 'pending' ? T.muted : T.busy
      const title = String(entry.title ?? 'tool').replace(/\s+/g, ' ')
      return h('div', {
        style: { display: 'flex', alignItems: 'flex-start', gap: 6, fontSize: 11, color: T.muted, padding: '1px 0' },
      },
      h('span', { style: { color, fontSize: 10, lineHeight: '16px' } }, '●'),
      h('span', { style: { wordBreak: 'break-word' } }, `🛠 ${title.length > 140 ? title.slice(0, 140) + '…' : title}${status ? ` · ${status}` : ''}`),
      )
    }

    function NoteRow({ entry }) {
      const text = String(entry.text ?? entry.title ?? '').replace(/\s+/g, ' ')
      if (text === '') return null
      return h('div', {
        style: { fontSize: 11, color: T.muted, padding: '1px 0', whiteSpace: 'pre-wrap', wordBreak: 'break-word' },
      }, entry.kind === 'error' ? `✖ ${text}` : entry.kind === 'plan' ? `📋 ${text}` : text)
    }

    function Transcript({ transcript, agentName }) {
      const turns = turnsOf(transcript.slice(-TRANSCRIPT_WINDOW))
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
        turns.map((turn, index) => h('div', {
          key: turn.user?.id ?? `turn-${index}`,
          style: { display: 'flex', flexDirection: 'column', gap: 5 },
        },
        turn.user && h(Bubble, {
          role: 'user',
          entry: turn.user,
          // Who asked: the main DSH conversation, or the human via the panel.
          label: turn.user.from === 'panel' ? '你' : 'DSH',
        }),
        turn.items.map((entry, itemIndex) => {
          if (entry.kind === 'agent') {
            return h(Bubble, {
              key: entry.id ?? itemIndex,
              role: 'agent',
              entry,
              label: agentName ?? 'CodeBuddy',
            })
          }
          if (entry.kind === 'error') return h(Bubble, { key: entry.id ?? itemIndex, role: 'error', entry, label: agentName ?? 'CodeBuddy' })
          if (entry.kind === 'tool') return h(ToolRow, { key: entry.id ?? entry.toolCallId ?? itemIndex, entry })
          return h(NoteRow, { key: entry.id ?? itemIndex, entry })
        }),
        )),
      )
    }

    function DelegateRow({ item, open, onToggle, onSend, busy }) {
      const [draft, setDraft] = useState('')
      const logRef = useRef(null)
      const transcript = item.transcript ?? []

      useEffect(() => {
        const node = logRef.current
        if (node === null) return
        if (node.dataset.atBottom !== 'no') node.scrollTop = node.scrollHeight
      }, [open, transcript[transcript.length - 1]?.id])

      const submit = () => {
        const value = draft.trim()
        if (value === '' || busy) return
        setDraft('')
        onSend(value)
      }

      return h('div', { style: { borderTop: `1px solid ${T.border}` } },
        h('button', {
          type: 'button',
          onClick: onToggle,
          'aria-expanded': open,
          style: {
            display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer',
            padding: '7px 2px', fontSize: 12, width: '100%', textAlign: 'left',
            background: 'none', border: 'none', color: T.text, fontFamily: 'inherit',
          },
        },
        h('span', { style: { width: 8, height: 8, borderRadius: 4, background: STATUS_COLOR[item.status] ?? T.idle, flex: '0 0 auto' } }),
        h('span', { style: { fontWeight: 600 } }, item.name),
        h('span', {
          style: {
            fontSize: 10, lineHeight: '15px', padding: '0 5px', borderRadius: 4,
            border: `1px solid ${T.border}`, color: T.muted, flex: '0 0 auto',
          },
        }, item.agentName ?? 'CodeBuddy'),
        h('span', { style: { color: T.muted } }, `${STATUS_TEXT[item.status] ?? item.status} · ${item.turns} 轮 · ${timeOf(item.lastActivityAt)}`),
        h('span', { style: { color: T.muted, marginLeft: 'auto' } }, open ? '▾' : '▸'),
        ),
        !open && item.lastText && h('div', {
          style: { fontSize: 11, color: T.muted, padding: '0 2px 5px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
        }, String(item.lastText).replace(/\s+/g, ' ').slice(0, 90)),
        open && h('div', { style: { padding: '2px 2px 10px' } },
          h('div', {
            ref: logRef,
            onScroll: (event) => {
              const node = event.currentTarget
              node.dataset.atBottom = node.scrollHeight - node.scrollTop - node.clientHeight < 24 ? 'yes' : 'no'
            },
            style: { maxHeight: 300, overflowY: 'auto', padding: '8px 8px 4px', background: T.layer2, borderRadius: 8 },
          }, h(Transcript, { transcript, agentName: item.agentName })),
          h('div', { style: { display: 'flex', gap: 6, marginTop: 8 } },
            h('input', {
              value: draft,
              placeholder: '继续追问这个子智能体…',
              onChange: (event) => setDraft(event.target.value),
              onKeyDown: (event) => {
                if (event.nativeEvent?.isComposing || event.isComposing || event.keyCode === 229) return
                if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); submit() }
              },
              style: {
                flex: 1, fontSize: 12, padding: '5px 8px', borderRadius: 6,
                border: `1px solid ${T.border}`, background: 'transparent', color: T.text, fontFamily: 'inherit',
              },
            }),
            h('button', {
              type: 'button',
              onClick: submit,
              disabled: busy,
              style: {
                fontSize: 12, padding: '5px 10px', borderRadius: 6, cursor: busy ? 'default' : 'pointer',
                border: `1px solid ${T.border}`, background: T.layer2, color: T.text,
                opacity: busy ? 0.5 : 1,
              },
            }, busy ? '…' : '发送'),
          ),
        ),
      )
    }

    function ChipAndPanel({ sessionId }) {
      const [items, setItems] = useState([])
      const [open, setOpen] = useState(false)
      const [openId, setOpenId] = useState(null)
      const [busyIds, setBusyIds] = useState(() => new Set())
      const [error, setError] = useState(null)
      const [anchor, setAnchor] = useState(null)
      const chipRef = useRef(null)
      const panelRef = useRef(null)
      const alive = useRef(true)
      const inflight = useRef(new Set())
      const sending = useRef(new Set())

      const refresh = useCallback(async () => {
        if (inflight.current.has('list')) return
        inflight.current.add('list')
        try {
          const controller = new AbortController()
          inflight.current.add(controller)
          const data = await call('/list', { sessionId }, LIST_TIMEOUT_MS, controller.signal)
          if (!alive.current) return
          setItems(Array.isArray(data?.items) ? data.items : [])
          setError(null)
        } catch (cause) {
          if (alive.current && cause?.name !== 'AbortError') setError(String(cause?.message ?? cause))
        } finally {
          inflight.current.delete('list')
        }
      }, [sessionId])

      useEffect(() => {
        setItems([])
        setOpenId(null)
        setOpen(false)
        setError(null)
      }, [sessionId])

      useEffect(() => {
        alive.current = true
        refresh()
        const timer = setInterval(refresh, POLL_MS)
        return () => {
          alive.current = false
          clearInterval(timer)
          for (const entry of inflight.current) {
            if (entry instanceof AbortController) { try { entry.abort() } catch { /* already aborted */ } }
          }
          inflight.current.clear()
        }
      }, [refresh])

      useEffect(() => {
        if (!open) return
        const place = () => {
          const node = chipRef.current
          if (node === null) return
          const rect = node.getBoundingClientRect()
          const left = Math.min(Math.max(8, rect.left), window.innerWidth - PANEL_WIDTH - 8)
          setAnchor({ left, top: Math.min(rect.bottom + 8, window.innerHeight - 160) })
        }
        place()
        window.addEventListener('resize', place)
        window.addEventListener('scroll', place, true)
        const onPointer = (event) => {
          if (panelRef.current?.contains(event.target)) return
          if (chipRef.current?.contains(event.target)) return
          setOpen(false)
        }
        const onKey = (event) => { if (event.key === 'Escape') setOpen(false) }
        document.addEventListener('mousedown', onPointer)
        document.addEventListener('keydown', onKey)
        return () => {
          window.removeEventListener('resize', place)
          window.removeEventListener('scroll', place, true)
          document.removeEventListener('mousedown', onPointer)
          document.removeEventListener('keydown', onKey)
        }
      }, [open])

      const send = async (id, message) => {
        if (sending.current.has(id)) return
        sending.current.add(id)
        const controller = new AbortController()
        inflight.current.add(controller)
        setBusyIds(current => { const next = new Set(current); next.add(id); return next })
        try {
          const result = await call('/send', { delegateId: id, message, sessionId }, SEND_TIMEOUT_MS, controller.signal)
          if (!alive.current) return
          if (result?.kind === 'error') setError(String(result.error ?? '子智能体执行失败'))
        } catch (cause) {
          if (alive.current && cause?.name !== 'AbortError') setError(String(cause?.message ?? cause))
        } finally {
          sending.current.delete(id)
          inflight.current.delete(controller)
          if (alive.current) {
            setBusyIds(current => { const next = new Set(current); next.delete(id); return next })
            refresh()
          }
        }
      }

      const running = items.filter(item => item.status === 'running').length

      const chip = h('button', {
        type: 'button',
        ref: chipRef,
        onClick: () => setOpen(value => !value),
        title: 'CodeBuddy 子智能体',
        'aria-expanded': open,
        style: {
          display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 1, minWidth: 0,
          padding: '3px 9px', borderRadius: 6, cursor: 'pointer',
          fontSize: 12, lineHeight: 1.4, whiteSpace: 'nowrap', fontFamily: 'inherit',
          border: `1px solid ${open ? T.borderStrong : T.border}`,
          background: open ? T.layer2 : 'transparent', color: T.text,
          opacity: items.length === 0 ? 0.8 : 1,
        },
      },
      h('span', { 'aria-hidden': true }, '⚡'),
      h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: 150 } }, 'CodeBuddy 子智能体'),
      h('span', {
        style: {
          minWidth: 16, height: 16, padding: '0 5px', borderRadius: 8, fontSize: 11,
          lineHeight: '16px', display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
          background: T.layer2, color: T.muted, fontVariantNumeric: 'tabular-nums',
        },
      }, String(items.length)),
      running > 0 && h('span', { style: { width: 6, height: 6, borderRadius: 3, background: T.busy } }),
      )

      const panel = open && anchor !== null && ReactDOM.createPortal(
        h('div', {
          ref: panelRef,
          role: 'dialog',
          'aria-label': 'CodeBuddy 子智能体',
          style: {
            position: 'fixed', left: anchor.left, top: anchor.top, width: PANEL_WIDTH,
            maxHeight: '64vh', overflowY: 'auto', zIndex: 2147483000,
            background: T.surface, color: T.text, border: `1px solid ${T.borderStrong}`,
            borderRadius: 10, boxShadow: '0 12px 32px rgba(0,0,0,.24)', padding: '8px 12px 10px',
            fontSize: 12,
          },
        },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, padding: '2px 0 6px' } },
          h('span', { style: { fontWeight: 600 } }, '⚡ CodeBuddy 子智能体'),
          h('span', { style: { color: T.muted } }, `本会话 ${items.length} 个${running > 0 ? ` · ${running} 运行中` : ''}`),
          h('button', {
            type: 'button',
            onClick: () => setOpen(false),
            style: { marginLeft: 'auto', background: 'none', border: 'none', color: T.muted, cursor: 'pointer', fontSize: 12 },
          }, '关闭'),
        ),
        error !== null && h('div', { style: { color: T.danger, fontSize: 11, padding: '2px 0' } }, error),
        items.length === 0
          ? h('div', { style: { color: T.muted, fontSize: 12, padding: '10px 0' } }, '本会话还没有子智能体。让我用 cb_delegate 派一个。')
          : items.map(item => h(DelegateRow, {
            key: item.id,
            item,
            open: openId === item.id,
            busy: busyIds.has(item.id),
            onToggle: () => setOpenId(current => (current === item.id ? null : item.id)),
            onSend: (message) => send(item.id, message),
          })),
        ),
        document.body,
      )

      return h(React.Fragment, null, chip, panel)
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
          name: 'conversation.session.header.actions',
          id: 'cb-subagents',
          order: 5,
        }, ChipAndPanel))
      },
    }
  },
})
