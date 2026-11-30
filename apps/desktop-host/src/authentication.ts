/** Receive the Desktop startup credential over the private parent IPC channel. */

import type { DesktopHostProxyPreferences, DesktopHostProxyTrustPreference } from './types.ts'

function validProxy(value: unknown): value is DesktopHostProxyPreferences {
  if (typeof value !== 'object' || value === null || !('address' in value) || typeof value.address !== 'string'
    || !('useSystemProxy' in value) || typeof value.useSystemProxy !== 'boolean' || !('noProxy' in value)
    || typeof value.noProxy !== 'string' || value.noProxy.length > 8192 || /[@/?#\\\p{Cc}]/u.test(value.noProxy)) return false
  const url = URL.parse(value.address)
  return value.address === '' || (url !== null && (url.protocol === 'http:' || url.protocol === 'https:') && url.origin === value.address)
}

function validProxyTrust(value: unknown): value is DesktopHostProxyTrustPreference {
  return typeof value === 'object' && value !== null && Object.keys(value).length === 1
    && 'mode' in value && (value.mode === 'system' || value.mode === 'node' || value.mode === 'insecure')
}

interface AuthenticationChannel {
  readonly connected: boolean
  on(event: 'message', listener: (message: unknown) => void): unknown
  on(event: 'disconnect', listener: () => void): unknown
  off(event: 'message', listener: (message: unknown) => void): unknown
  off(event: 'disconnect', listener: () => void): unknown
}

/** Normal parent termination before or after private credential delivery. */
export class DesktopAuthenticationEnd extends Error {
  constructor(readonly kind: 'shutdown' | 'disconnected') {
    super(kind === 'shutdown' ? 'Desktop authentication cancelled by shutdown' : 'Desktop authentication channel disconnected')
    this.name = 'DesktopAuthenticationEnd'
  }
}

/** One private credential receipt and the lifetime of its parent channel. */
export interface DesktopSecretReceipt {
  readonly secret: Promise<string>
  /** Available after credential receipt. Defaults to system certificates when the shell omits the preference. */
  readonly proxyCertificateMode: DesktopHostProxyTrustPreference['mode']
  /** Available after credential receipt; absent on launches without local routing settings. */
  readonly proxy: DesktopHostProxyPreferences | undefined
  readonly signal: AbortSignal
  /** Remove private IPC listeners and end any pending receipt. */
  dispose(): void
}

/**
 * Install credential receipt before publishing the Host's starting message.
 * @param channel - owned parent IPC connection.
 * @returns one credential and a signal ended by disconnect, shutdown, invalid input, or duplicate delivery.
 * Pending receipt rejects with DesktopAuthenticationEnd for normal parent termination; malformed or repeated credentials remain failures.
 */
export function receiveDesktopSecret(channel: AuthenticationChannel): DesktopSecretReceipt {
  const delivered = Promise.withResolvers<string>()
  const lifetime = new AbortController()
  let received = false
  let proxyTrust: DesktopHostProxyTrustPreference | undefined
  let proxy: DesktopHostProxyPreferences | undefined
  const detach = (): void => {
    channel.off('message', onMessage)
    channel.off('disconnect', onDisconnect)
  }
  const end = (error: Error): void => {
    if (lifetime.signal.aborted) return
    detach()
    lifetime.abort(error)
    delivered.reject(error)
  }
  const onDisconnect = (): void => { end(new DesktopAuthenticationEnd('disconnected')) }
  const onMessage = (message: unknown): void => {
    if (typeof message !== 'object' || message === null || !('type' in message)) return
    if (message.type === 'shutdown') { end(new DesktopAuthenticationEnd('shutdown')); return }
    if (message.type !== 'desktop-auth') return
    if (received) { end(new Error('Desktop authentication credential already received')); return }
    const preferences = 'proxy' in message ? message.proxy : undefined
    const trust = 'proxyTrust' in message ? message.proxyTrust : undefined
    if (Array.isArray(message) || Object.keys(message).some(key => !['type', 'secret', 'proxyTrust', 'proxy'].includes(key))
      || (trust !== undefined && !validProxyTrust(trust))
      || (preferences !== undefined && !validProxy(preferences)) || !('secret' in message) || typeof message.secret !== 'string'
      || !/^[A-Za-z0-9_-]{43}$/u.test(message.secret)
      || Buffer.from(message.secret, 'base64url').toString('base64url') !== message.secret) {
      end(new Error('Desktop authentication message is invalid'))
      return
    }
    proxyTrust = trust
    proxy = preferences
    received = true
    delivered.resolve(message.secret)
  }
  channel.on('message', onMessage)
  channel.on('disconnect', onDisconnect)
  if (!channel.connected) onDisconnect()
  return {
    secret: delivered.promise,
    get proxyCertificateMode() { return proxyTrust?.mode ?? 'system' },
    get proxy() { return proxy },
    signal: lifetime.signal,
    dispose() { end(new Error('Desktop authentication receiver disposed')) },
  }
}
