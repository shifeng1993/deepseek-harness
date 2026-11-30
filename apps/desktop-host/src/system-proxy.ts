/** Resolve outbound routes over the Desktop Host's private parent IPC channel. */

import { addAbortListener } from 'node:events'

const MAX_PENDING_REQUESTS = 32
const MAX_IPC_TEXT_LENGTH = 64 * 1024
const REQUEST_DEADLINE_MS = 10_000

interface ProxyChannel {
  readonly connected: boolean
  on(event: 'message', listener: (message: unknown) => void): unknown
  off(event: 'message', listener: (message: unknown) => void): unknown
}

interface PendingRequest {
  finish(result: { directive: string } | { error: unknown }): void
}

/**
 * Install the Host's reply listener for the lifetime of the authenticated parent channel.
 * @param channel - The owned parent IPC connection.
 * @param send - Sends a message over that connection and settles on delivery or failure.
 * @param lifetime - Ends on authentication failure, shutdown, or disconnection.
 * @returns Resolves one HTTP(S) URL to the parent's Chromium directive, or rejects without a route
 * on cancellation, timeout, IPC failure, or an invalid answer.
 */
export function createDesktopSystemProxyResolver(
  channel: ProxyChannel, send: (message: object) => Promise<void>, lifetime: AbortSignal,
): (url: URL, signal?: AbortSignal) => Promise<string> {
  let nextRequestId = 1
  const pending = new Map<number, PendingRequest>()
  const unavailable = (): Error => new Error('Desktop system proxy channel closed')
  const onMessage = (message: unknown): void => {
    if (typeof message !== 'object' || message === null || !('type' in message) || message.type !== 'system-proxy-result'
      || !('requestId' in message) || typeof message.requestId !== 'number') return
    const request = pending.get(message.requestId)
    if (request === undefined) return
    if (Object.keys(message).length === 3) {
      if ('directive' in message && typeof message.directive === 'string'
        && message.directive.trim() !== '' && message.directive.length <= MAX_IPC_TEXT_LENGTH
        && !/[\r\n]/u.test(message.directive) && !message.directive.includes('\0')) {
        request.finish({ directive: message.directive })
        return
      }
      if ('failed' in message && message.failed === true) {
        request.finish({ error: new Error('Desktop could not resolve the system proxy') })
        return
      }
    }
    request.finish({ error: new Error('Desktop returned an invalid proxy response') })
  }
  if (!lifetime.aborted) {
    channel.on('message', onMessage)
    addAbortListener(lifetime, () => {
      channel.off('message', onMessage)
      for (const request of pending.values()) request.finish({ error: unavailable() })
    })
  }
  const sendMessage = async (message: object): Promise<void> => { await send(message) }
  return async (url, signal) => {
    signal?.throwIfAborted()
    if (!channel.connected || lifetime.aborted) throw unavailable()
    if (pending.size >= MAX_PENDING_REQUESTS) throw new Error('Desktop has too many system proxy requests')
    const href = url.href
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username !== '' || url.password !== ''
      || href.includes('#') || href.length > MAX_IPC_TEXT_LENGTH) {
      throw new Error('Desktop received an invalid system proxy URL')
    }
    const requestId = nextRequestId++
    const { promise, resolve, reject } = Promise.withResolvers<string>()
    const finish: PendingRequest['finish'] = (result) => {
      if (!pending.delete(requestId)) return
      clearTimeout(timer)
      cancellation?.[Symbol.dispose]()
      if ('directive' in result) resolve(result.directive)
      else reject(result.error)
    }
    const cancel = (error: unknown): void => {
      finish({ error })
      if (channel.connected && !lifetime.aborted) {
        // The caller already rejected. The parent drops its lookup when the channel closes.
        void sendMessage({ type: 'system-proxy-cancel', requestId }).catch(() => {})
      }
    }
    const timer = setTimeout(() => { cancel(new Error('Desktop system proxy request timed out')) }, REQUEST_DEADLINE_MS)
    const cancellation = signal === undefined ? undefined : addAbortListener(signal, () => { cancel(signal.reason) })
    pending.set(requestId, { finish })
    void sendMessage({ type: 'system-proxy-request', requestId, url: href }).catch(() => {
      finish({ error: new Error('Desktop could not send the system proxy request') })
    })
    return await promise
  }
}
