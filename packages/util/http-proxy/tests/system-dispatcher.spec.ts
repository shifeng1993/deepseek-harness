import { PassThrough } from 'node:stream'
import { Dispatcher, type buildConnector } from 'undici'
import { describe, expect, it, vi } from 'vitest'
import { SystemProxyDispatcher, type SystemProxyResolver } from '../src/system-proxy.ts'

const origin = 'http://first.invalid'
const options = { origin, path: '/path', method: 'GET' }
const proxyCandidate = 'PROXY first.invalid:80'

/** A controlled destination for low-level handler events that real sockets report asynchronously. */
function routed(resolve: SystemProxyResolver['resolve'], target: Dispatcher = new Dispatcher()): SystemProxyDispatcher {
  return new SystemProxyDispatcher({ resolver: { resolve }, noProxy: '' }, () => target, {})
}

function responseEvents() {
  const started = Promise.withResolvers<Dispatcher.DispatchController>()
  const completed = Promise.withResolvers<undefined>()
  const handler: Dispatcher.DispatchHandler = {
    onRequestStart: started.resolve,
    onResponseEnd: () => { completed.resolve(undefined) },
    onResponseError: (_controller, error) => { completed.reject(error) },
  }
  return { started: started.promise, completed: completed.promise, handler }
}

function transport(dispatch: Dispatcher['dispatch']): Dispatcher {
  return Object.assign(new Dispatcher(), {
    dispatch,
    close: async () => undefined,
    destroy: async () => undefined,
  })
}

describe('system dispatcher request targets', () => {
  it('includes query options in the lookup and treats origin-form paths as local', async () => {
    const resolver = vi.fn(async (_url: URL) => proxyCandidate)
    const dispatcher = new SystemProxyDispatcher({ resolver: { resolve: resolver }, noProxy: '' }, () => {
      throw new Error('Proxy transport intentionally unavailable for these targets')
    }, {})
    try {
      await expect(dispatcher.request({ ...options, path: '//other.invalid/embedded', query: { page: '2', tag: 'x y' } })).rejects.toThrow('intentionally unavailable')
      await expect(dispatcher.request({ ...options, path: `${origin}/absolute`, query: { page: 3 } })).rejects.toThrow('intentionally unavailable')
      await expect(dispatcher.request({ ...options, path: '*' })).rejects.toThrow('intentionally unavailable')
      await expect(dispatcher.connect({ origin, path: 'first.invalid:443' })).rejects.toThrow('intentionally unavailable')
      expect(resolver.mock.calls.map(([url]) => url.href)).toEqual([
        `${origin}//other.invalid/embedded?page=2&tag=x%20y`,
        `${origin}/absolute?page=3`, `${origin}/`, `${origin}/`,
      ])
    } finally {
      await dispatcher.close()
    }
  })

  it('rejects invalid dispatch targets before the system lookup', async () => {
    const resolver = vi.fn(async () => 'DIRECT')
    const dispatcher = routed(resolver)
    try {
      await expect(dispatcher.routeFor(new URL('file:///tmp/'))).rejects.toThrow('HTTP(S)')
      const wrongOrigin = { ...options, path: 'http://other.invalid/path' }
      const duplicateQuery = { ...options, path: '/path?q=x', query: { q: 'y' } }
      const missingOrigin = { path: '/path', method: 'GET' }
      for (const invalid of [wrongOrigin, duplicateQuery, missingOrigin]) {
        const events = responseEvents()
        expect(dispatcher.dispatch(invalid, events.handler)).toBe(false)
        await expect(events.completed).rejects.toThrow()
      }
      expect(() => dispatcher.dispatch(wrongOrigin, {})).toThrow('does not match its origin')
      expect(resolver).not.toHaveBeenCalled()
    } finally {
      await dispatcher.close()
    }
  })
})

describe('system dispatcher connection failures', () => {
  const dnsError = Object.assign(new Error('Proxy lookup failed'), { code: 'ENOTFOUND', syscall: 'getaddrinfo' })
  const tcpError = Object.assign(new Error('Proxy socket refused'), { code: 'ECONNREFUSED', syscall: 'connect' })
  const tlsError = Object.assign(new Error('Certificate invalid'), { code: 'CERT_UNTRUSTED' })

  it.each([
    { error: dnsError, advance: true },
    { error: Object.assign(new Error('Connector deadline'), { code: 'UND_ERR_CONNECT_TIMEOUT' }), advance: true },
    { error: Object.assign(new Error('TLS connector deadline'), { code: 'UND_ERR_CONNECT_TIMEOUT' }), advance: false, secure: true },
    { error: Object.assign(new Error('Unclassified lookup error'), { code: 'EAI_FAIL', syscall: 'getaddrinfo' }), advance: false },
    { error: Object.assign(new Error('TCP route unreachable'), { code: 'ENETUNREACH', syscall: 'connect' }), advance: true },
    { error: Object.assign(new Error('TCP host unreachable'), { code: 'EHOSTUNREACH', syscall: 'connect' }), advance: true },
    { error: Object.assign(new Error('TCP connection timeout'), { code: 'ETIMEDOUT', syscall: 'connect' }), advance: true },
    { error: Object.assign(new Error('Unclassified TCP error'), { code: 'ECHILD', syscall: 'connect' }), advance: false },
    { error: Object.assign(new Error('Temporary lookup failure'), { code: 'EAI_AGAIN', syscall: 'getaddrinfo' }), advance: true },
    { error: new AggregateError([dnsError, tcpError]), advance: true },
    { error: new AggregateError([tcpError, tlsError]), advance: false },
    { error: new AggregateError([]), advance: false },
    { error: new AggregateError(['unknown']), advance: false },
  ])('classifies individual and combined first-hop errors ($error.message)', async ({ error, advance, secure }) => {
    const prepare = vi.fn((proxy: string, params: Parameters<ConstructorParameters<typeof SystemProxyDispatcher>[1]>[1]) => {
      const connect: buildConnector.connector = (_target, callback) => { callback(error, null) }
      return params.factory!(proxy, { connect })
    })
    const dispatcher = new SystemProxyDispatcher({
      resolver: { resolve: async () => secure ? 'HTTPS first.invalid:443; PROXY second.invalid:80' : `${proxyCandidate}; PROXY second.invalid:80` },
      noProxy: '',
    }, prepare, {})
    try {
      await expect(dispatcher.request(options)).rejects.toThrow()
      expect(prepare).toHaveBeenCalledTimes(advance ? 2 : 1)
    } finally {
      await dispatcher.close()
    }
  })
})

describe('system dispatcher lifecycle', () => {
  it('adapts callbacks when a borrowed route is passed to a legacy Undici fetch', async () => {
    const delegated = Promise.withResolvers<undefined>()
    const target = transport((_opts, handler) => {
      const controller = { paused: false, aborted: false, reason: null, abort: vi.fn(), pause: vi.fn(), resume: vi.fn() }
      handler.onRequestStart?.(controller, null)
      handler.onResponseEnd?.(controller, {})
      delegated.resolve(undefined)
      return true
    })
    const dispatcher = routed(async () => proxyCandidate, target)
    const handler = { onConnect: vi.fn(), onComplete: vi.fn(), onRequestSent: vi.fn() }
    try {
      const route = await dispatcher.routeFor(new URL(options.path, options.origin))
      route.dispatcher.dispatch(options, handler)
      await delegated.promise
      expect(handler.onConnect).toHaveBeenCalledTimes(1)
      expect(handler.onComplete).toHaveBeenCalledTimes(1)
    } finally {
      await dispatcher.close()
    }
  })

  it('exposes an abort controller before lookup to a caller that cancels synchronously', async () => {
    const resolver = vi.fn(async () => 'DIRECT')
    const dispatcher = routed(resolver)
    const stopped = new Error('cancel before lookup')
    const events = responseEvents()
    dispatcher.dispatch(options, {
      ...events.handler,
      onRequestStart: (controller) => { controller.abort(stopped) },
    })
    try {
      await expect(events.completed).rejects.toBe(stopped)
      expect(resolver).not.toHaveBeenCalled()
    } finally {
      await dispatcher.close()
    }
  })

  it('treats a bound route as cancelled when its send is aborted before selecting a pool', async () => {
    const dispatched = vi.fn(() => true)
    const dispatcher = routed(async () => proxyCandidate, transport(dispatched))
    const route = await dispatcher.routeFor(new URL('/path', origin))
    const events = responseEvents()
    const failure = new Error('cancel bound route')
    try {
      let controller: Dispatcher.DispatchController | undefined
      route.dispatcher.dispatch(options, { ...events.handler, onRequestStart: (next) => { controller = next } })
      controller?.abort(failure)
      await expect(events.completed).rejects.toBe(failure)
      expect(dispatched).not.toHaveBeenCalled()
    } finally {
      await dispatcher.close()
    }
  })

  it('forwards pause, resume, outgoing body and upgrade events to the active transport', async () => {
    const observed = Promise.withResolvers<Dispatcher.DispatchHandler>()
    const target = transport((_opts, handler) => { observed.resolve(handler); return false })
    const dispatcher = routed(async () => proxyCandidate, target)
    const onBodySent = vi.fn()
    const onUpgrade = vi.fn()
    const events = responseEvents()
    dispatcher.dispatch(options, { ...events.handler, onBodySent, onRequestUpgrade: onUpgrade })
    const synthetic = await events.started
    synthetic.pause()
    expect(synthetic.paused).toBe(true)
    expect(synthetic.reason).toBeNull()
    const handler = await observed.promise
    const actual = { ...synthetic, paused: false, aborted: false, reason: null, abort: vi.fn(), pause: vi.fn(), resume: vi.fn() }
    handler.onRequestStart?.(actual, null)
    synthetic.resume()
    const chunk = Buffer.from('a')
    const socket = new PassThrough()
    try {
      handler.onBodySent?.(chunk)
      handler.onRequestUpgrade?.(actual, 101, {}, socket)
      expect(actual.pause).toHaveBeenCalledTimes(1)
      expect(actual.resume).toHaveBeenCalledTimes(1)
      expect(onBodySent).toHaveBeenCalledExactlyOnceWith(chunk)
      expect(onUpgrade).toHaveBeenCalledExactlyOnceWith(actual, 101, {}, socket)
    } finally {
      socket.destroy()
      await dispatcher.close()
    }
  })

  it('closes an upgraded socket when the caller has no socket handler', async () => {
    const observed = Promise.withResolvers<Dispatcher.DispatchHandler>()
    const dispatcher = routed(async () => proxyCandidate, transport((_opts, handler) => { observed.resolve(handler); return true }))
    const socket = new PassThrough()
    const events = responseEvents()
    dispatcher.dispatch(options, events.handler)
    try {
      const handler = await observed.promise
      const controller = await events.started
      handler.onRequestUpgrade?.(controller, 101, {}, socket)
      expect(socket.destroyed).toBe(true)
    } finally {
      socket.destroy()
      await dispatcher.close()
    }
  })

  it('blocks an automatic transport replay before the second send', async () => {
    const observed = Promise.withResolvers<Dispatcher.DispatchHandler>()
    const dispatcher = routed(async () => proxyCandidate, transport((_opts, handler) => { observed.resolve(handler); return true }))
    const events = responseEvents()
    dispatcher.dispatch(options, events.handler)
    const handler = await observed.promise
    const actual = { paused: false, aborted: false, reason: null, abort: vi.fn(), pause: vi.fn(), resume: vi.fn() }
    const retried = {
      ...actual,
      abort: vi.fn((error: Error) => {
        retried.aborted = true
        handler.onResponseError?.(retried, error)
      }),
    }
    try {
      handler.onRequestStart?.(actual, null)
      handler.onRequestStart?.(retried, null)
      if (retried.abort.mock.calls.length === 0) handler.onResponseEnd?.(actual, {})
      await expect(events.completed).rejects.toMatchObject({ code: 'HTTP_PROXY_REPLAY_BLOCKED' })
      expect(retried.abort).toHaveBeenCalledTimes(1)
    } finally {
      await dispatcher.close()
    }
  })

  it('settles an aborted request once even when the transport starts or emits afterwards', async () => {
    const observed = Promise.withResolvers<Dispatcher.DispatchHandler>()
    const dispatcher = routed(async () => proxyCandidate, transport((_opts, handler) => { observed.resolve(handler); return true }))
    const events = responseEvents()
    const observer = vi.fn()
    const error = new Error('released')
    dispatcher.dispatch(options, { ...events.handler, onResponseStarted: observer })
    const synthetic = await events.started
    const handler = await observed.promise
    try {
      synthetic.abort(error)
      const actual = { paused: false, aborted: false, reason: null, abort: vi.fn(), pause: vi.fn(), resume: vi.fn() }
      handler.onRequestStart?.(actual, null)
      handler.onResponseStarted?.()
      handler.onResponseError?.(actual, new Error('late response'))
      handler.onResponseEnd?.(actual, {})
      const lateSocket = new PassThrough()
      handler.onRequestUpgrade?.(actual, 101, {}, lateSocket)
      expect(lateSocket.destroyed).toBe(true)
      expect(actual.abort).toHaveBeenCalledExactlyOnceWith(error)
      expect(observer).not.toHaveBeenCalled()
      await expect(events.completed).rejects.toBe(error)
    } finally {
      await dispatcher.close()
    }
  })

  it.each(['release', 'close'] as const)('signals busy and handles %s when the admission slots fill', async (action) => {
    const selected = Promise.withResolvers<string>()
    const target = transport((_opts, handler) => {
      const actual = { paused: false, aborted: false, reason: null, abort: vi.fn(), pause: vi.fn(), resume: vi.fn() }
      handler.onRequestStart?.(actual, null)
      handler.onResponseEnd?.(actual, {})
      return true
    })
    const dispatcher = routed(() => selected.promise, target)
    const drained = Promise.withResolvers<URL>()
    dispatcher.once('drain', drained.resolve)
    const done: Promise<void>[] = []
    try {
      for (;;) {
        const events = responseEvents()
        done.push(events.completed)
        if (!dispatcher.dispatch(options, events.handler)) break
        expect(done.length).toBeLessThan(1000)
      }
      const overflow = responseEvents()
      expect(dispatcher.dispatch(options, overflow.handler)).toBe(false)
      await expect(overflow.completed).rejects.toMatchObject({ code: 'HTTP_PROXY_ROUTER_BUSY' })
      if (action === 'release') {
        selected.resolve(proxyCandidate)
        expect((await drained.promise).origin).toBe(origin)
        await Promise.all(done)
      } else {
        const outcomes = Promise.allSettled(done)
        await dispatcher.close()
        expect((await outcomes).every(result => result.status === 'rejected')).toBe(true)
        expect(dispatcher.listenerCount('drain')).toBe(1)
      }
    } finally {
      selected.resolve(proxyCandidate)
      await dispatcher.close()
    }
  })

  it('stops admission and settles pending delegation on destroy during close', async () => {
    const observed = Promise.withResolvers<undefined>()
    const target = transport(() => { observed.resolve(undefined); return true })
    const dispatcher = routed(async () => proxyCandidate, target)
    const events = responseEvents()
    dispatcher.dispatch(options, events.handler)
    await observed.promise
    const failed = expect(events.completed).rejects.toThrow('shutdown')
    const close = dispatcher.close()
    const reason = new Error('shutdown')
    await new Promise<void>((resolve, reject) => {
      dispatcher.destroy(reason, (error) => { if (error) reject(error); else resolve() })
    })
    await failed
    await close
    const rejected = responseEvents()
    expect(dispatcher.dispatch(options, rejected.handler)).toBe(false)
    await expect(rejected.completed).rejects.toMatchObject({ code: 'HTTP_PROXY_ROUTER_CLOSED' })
  })

  it('calls the shutdown callback when a transport close rejects', async () => {
    const reached = Promise.withResolvers<Dispatcher.DispatchHandler>()
    const target = transport((_opts, handler) => { reached.resolve(handler); return true })
    target.close = async () => { throw 'non-Error transport close failure' }
    const dispatcher = routed(async () => proxyCandidate, target)
    const events = responseEvents()
    dispatcher.dispatch(options, events.handler)
    const handler = await reached.promise
    const controller = await events.started
    handler.onResponseEnd?.(controller, {})
    await new Promise<void>((resolve) => {
      dispatcher.close((error) => {
        expect(error).toMatchObject({ cause: 'non-Error transport close failure' })
        resolve()
      })
    })
    await new Promise<void>((resolve) => { dispatcher.destroy(() => { resolve() }) })
  })
})
