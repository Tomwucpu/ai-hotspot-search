import { useCallback, useEffect, useRef, useState } from 'react'
import type { ServerMessage } from '../types'

export type ConnState = 'connecting' | 'open' | 'closed'
const LAST_SEEN_KEY = 'ai-hotspot:last-keyword-update-at'

/**
 * WS 连接管理：心跳、指数退避重连。
 *
 * 重连必须退避 —— 服务端重启时若所有客户端立即重连，会形成惊群。
 * 1s → 2s → 4s → … 上限 30s。
 */
export function useWebSocket(onMessage: (m: ServerMessage) => void) {
  const [state, setState] = useState<ConnState>('connecting')
  const wsRef = useRef<WebSocket | null>(null)
  const retryRef = useRef(0)
  const timerRef = useRef<number | null>(null)
  const intentionallyClosedRef = useRef(false)
  // 用 ref 存回调，避免 onMessage 每次渲染变化导致重连
  const handlerRef = useRef(onMessage)
  handlerRef.current = onMessage

  const connect = useCallback(() => {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws'
    const lastSeenAt = readLastSeenAt()
    const query = lastSeenAt > 0 ? `?lastSeenAt=${lastSeenAt}` : ''
    const ws = new WebSocket(`${proto}://${location.host}/ws${query}`)
    wsRef.current = ws
    setState('connecting')

    ws.onopen = () => {
      retryRef.current = 0
      setState('open')
    }

    ws.onmessage = (e) => {
      let msg: ServerMessage
      try {
        msg = JSON.parse(String(e.data)) as ServerMessage
      } catch {
        return
      }
      // 服务端心跳，原样回应，否则会被判定断线
      if (msg.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong', t: msg.t }))
        return
      }
      handlerRef.current(msg)
      if (msg.type === 'keyword:update') persistLastSeenAt(msg.createdAt)
      if (msg.type === 'connection:ready') persistLastSeenAt(msg.lastSeenAt)
    }

    ws.onclose = () => {
      if (wsRef.current !== ws) return
      wsRef.current = null
      setState('closed')
      if (intentionallyClosedRef.current) return
      const delay = Math.min(30_000, 1000 * 2 ** retryRef.current++)
      timerRef.current = window.setTimeout(connect, delay)
    }

    ws.onerror = () => ws.close()
  }, [])

  useEffect(() => {
    intentionallyClosedRef.current = false
    connect()
    return () => {
      intentionallyClosedRef.current = true
      if (timerRef.current) clearTimeout(timerRef.current)
      wsRef.current?.close()
    }
  }, [connect])

  const send = useCallback((data: unknown) => {
    const ws = wsRef.current
    if (ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(data))
      return true
    }
    return false
  }, [])

  return { state, send }
}

function readLastSeenAt(): number {
  try {
    const value = Number(localStorage.getItem(LAST_SEEN_KEY) ?? 0)
    return Number.isFinite(value) && value > 0 ? value : 0
  } catch {
    return 0
  }
}

function persistLastSeenAt(value: number): void {
  if (!Number.isFinite(value) || value <= 0) return
  try {
    const previous = readLastSeenAt()
    if (value > previous) localStorage.setItem(LAST_SEEN_KEY, String(value))
  } catch {
    /* 隐私模式禁用 storage 时仍保持本次连接可用。 */
  }
}
