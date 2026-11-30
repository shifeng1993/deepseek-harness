/** System proxy lookups over the authenticated parent channel. */

import { EventEmitter } from 'node:events'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createDesktopSystemProxyResolver } from '../src/system-proxy.ts'

const PUBLIC_URL = new URL('https://public.example/a?b=c')

function fixture(send = vi.fn(async (_message: object) => {})) {
  const channel = Object.assign(new EventEmitter(), { connected: true })
  const lifetime = new AbortController()
  onTestFinished(() => { lifetime.abort() })
  return { channel, lifetime, send, resolve: createDesktopSystemProxyResolver(channel, send, lifetime.signal) }
}

it('returns only the reply correlated to each lookup', async () => {
  const { channel, resolve, send } = fixture()
  const first = resolve(PUBLIC_URL)
  const second = resolve(new URL('http://internal.example'))
  expect(send.mock.calls).toEqual([
    [{ type: 'system-proxy-request', requestId: 1, url: 'https://public.example/a?b=c' }],
    [{ type: 'system-proxy-request', requestId: 2, url: 'http://internal.example/' }],
  ])
  channel.emit('message', { type: 'quit-inspection', requestId: 1 })
  channel.emit('message', { type: 'system-proxy-result', requestId: 3, directive: 'DIRECT' })
  channel.emit('message', { type: 'system-proxy-result', requestId: 2, directive: 'DIRECT' })
  channel.emit('message', { type: 'system-proxy-result', requestId: 1, directive: 'PROXY proxy.example:8080' })
  await expect(Promise.all([first, second])).resolves.toEqual(['PROXY proxy.example:8080', 'DIRECT'])
})

it.each([
  { type: 'system-proxy-result', requestId: 1, directive: 'DIRECT', failed: true },
  { type: 'system-proxy-result', requestId: 1, directive: '' },
  { type: 'system-proxy-result', requestId: 1, directive: 1 },
  { type: 'system-proxy-result', requestId: 1, directive: 'a'.repeat(65_537) },
  { type: 'system-proxy-result', requestId: 1, directive: 'DIRECT\nPROXY hidden.example:80' },
])('rejects a malformed matching reply', async (message) => {
  const { channel, resolve } = fixture()
  const route = resolve(PUBLIC_URL)
  channel.emit('message', message)
  await expect(route).rejects.toThrow('invalid proxy response')
})

it('rejects without exposing a URL or a native failure', async () => {
  const failedSend = vi.fn(async (_message: object) => { throw new Error(PUBLIC_URL.href) })
  const { resolve } = fixture(failedSend)
  await expect(resolve(PUBLIC_URL)).rejects.toThrow(/^Desktop could not send the system proxy request$/)
})

it.each([
  'https://user:password@example.com/',
  'https://example.com/#',
  'file:///private/file',
  'https://example.com/' + 'a'.repeat(65_537),
])('rejects unsafe URLs without sending them over IPC', async (url) => {
  const { send, resolve } = fixture()
  await expect(resolve(new URL(url))).rejects.toThrow('invalid system proxy URL')
  expect(send).not.toHaveBeenCalled()
})

it('cancels an aborted lookup and ignores its late reply', async () => {
  const { channel, resolve, send } = fixture()
  const abort = new AbortController()
  const first = resolve(PUBLIC_URL, abort.signal)
  const reason = Error('caller stopped')
  abort.abort(reason)
  channel.emit('message', { type: 'system-proxy-result', requestId: 1, directive: 'DIRECT' })
  await expect(first).rejects.toBe(reason)
  expect(send.mock.calls[1]).toEqual([{ type: 'system-proxy-cancel', requestId: 1 }])
  await expect(resolve(PUBLIC_URL, abort.signal)).rejects.toBe(reason)
  expect(send).toHaveBeenCalledTimes(2)
})

it('times out an unanswered lookup and lets a new lookup run', async () => {
  vi.useFakeTimers()
  try {
    const { channel, resolve, send } = fixture()
    const first = expect(resolve(PUBLIC_URL)).rejects.toThrow('system proxy request timed out')
    await vi.advanceTimersByTimeAsync(10_000)
    await first
    const second = resolve(PUBLIC_URL)
    channel.emit('message', { type: 'system-proxy-result', requestId: 1, directive: 'PROXY stale.example:80' })
    channel.emit('message', { type: 'system-proxy-result', requestId: 2, directive: 'DIRECT' })
    await expect(second).resolves.toBe('DIRECT')
    expect(send.mock.calls[1]).toEqual([{ type: 'system-proxy-cancel', requestId: 1 }])
  } finally { vi.useRealTimers() }
})

it('ends all lookups when the authenticated channel ends', async () => {
  const { channel, lifetime, resolve, send } = fixture()
  const first = resolve(PUBLIC_URL)
  const second = resolve(PUBLIC_URL)
  lifetime.abort()
  await Promise.all([
    expect(first).rejects.toThrow('system proxy channel closed'),
    expect(second).rejects.toThrow('system proxy channel closed'),
    expect(resolve(PUBLIC_URL)).rejects.toThrow('system proxy channel closed'),
  ])
  expect(send).toHaveBeenCalledTimes(2)
  expect(channel.listenerCount('message')).toBe(0)
})

it('bounds concurrent lookups and releases a slot when a reply arrives', async () => {
  const { channel, resolve, send } = fixture()
  const pending = Array.from({ length: 32 }, () => resolve(PUBLIC_URL))
  await expect(resolve(PUBLIC_URL)).rejects.toThrow('too many system proxy requests')
  expect(send).toHaveBeenCalledTimes(32)
  pending.forEach((_route, index) => {
    channel.emit('message', { type: 'system-proxy-result', requestId: index + 1, directive: 'DIRECT' })
  })
  await expect(Promise.all(pending)).resolves.toHaveLength(32)
  const next = resolve(PUBLIC_URL)
  channel.emit('message', { type: 'system-proxy-result', requestId: 33, directive: 'DIRECT' })
  await expect(next).resolves.toBe('DIRECT')
})
