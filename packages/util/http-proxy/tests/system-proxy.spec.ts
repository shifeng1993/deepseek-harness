import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer, type RequestListener, type Server } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getCACertificates, setDefaultCACertificates } from 'node:tls'
import { fetch as undiciFetch, getGlobalDispatcher } from 'undici'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { materializeTlsFixture } from '../../../host/webserver/tests/tls-fixture.ts'
import { createRouteDispatcher, installProxyFromEnvironment, proxyEnvironmentForChild, proxyRouteFor, resolveProxyRouteFor } from '../src/index.ts'

const target = 'http://origin.invalid'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
})

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  cleanup.push(() => new Promise<void>((resolve, reject) => {
    server.closeAllConnections()
    server.close((error) => { if (error) reject(error); else resolve() })
  }))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('Expected a TCP listener')
  return `127.0.0.1:${address.port}`
}

async function proxy(handler: RequestListener): Promise<string> {
  return await listen(createServer(handler))
}

const env = (values: Readonly<Record<string, string>> = {}) => ({
  get(name: string) { return values[name] === undefined ? undefined : { value: values[name] } },
})

async function install(resolveSystemProxy: (url: URL, signal?: AbortSignal) => Promise<string>, values?: Readonly<Record<string, string>>) {
  const reports: string[] = []
  const options = { systemProxyResolver: { resolve: resolveSystemProxy } }
  cleanup.push(await installProxyFromEnvironment(env(values), report => reports.push(report), options))
  return reports
}

describe('system proxy routing', () => {
  it('routes the actual HTTP URL and each redirect through both fetch implementations', async () => {
    const first = await proxy((request, response) => {
      expect(request.url).toBe(`${target}/first?visibility=public`)
      response.writeHead(302, { location: '/second' }).end()
    })
    const second = await proxy((request, response) => {
      expect(request.url).toBe(`${target}/second`)
      response.end('second proxy')
    })
    const resolve = vi.fn(async (url: URL) => `PROXY ${url.pathname === '/first' ? first : second}`)
    await install(resolve)
    for (const fetcher of [globalThis.fetch, undiciFetch]) {
      const result = await fetcher(`${target}/first?visibility=public`)
      expect(await result.text()).toBe('second proxy')
    }
    expect(resolve.mock.calls.map(([url]) => url.href)).toEqual([
      `${target}/first?visibility=public`, `${target}/second`,
      `${target}/first?visibility=public`, `${target}/second`,
    ])
    expect(proxyEnvironmentForChild()).toEqual({})
  })

  it('routes to a new proxy for the same URL without waiting for the former pool to close', async () => {
    let address = await proxy((_request, response) => { response.end('old') })
    const next = await proxy((_request, response) => { response.end('new') })
    await install(async () => `PROXY ${address}`)
    expect(await (await fetch(target)).text()).toBe('old')
    address = next
    expect(await (await fetch(target)).text()).toBe('new')
  })

  it('skips lookup for loopback and NO_PROXY without disabling system lookup for other hosts', async () => {
    const local = await proxy((_request, response) => { response.end('direct') })
    const upstream = await proxy((_request, response) => { response.end('proxy') })
    const resolve = vi.fn(async () => `PROXY ${upstream}`)
    await install(resolve, { NO_PROXY: 'bypass.invalid' })
    expect(await (await fetch(`http://${local}/`)).text()).toBe('direct')
    expect(() => proxyRouteFor(new URL(target))).toThrow('System routing requires await')
    const bypass = await resolveProxyRouteFor(new URL('http://bypass.invalid/'))
    expect(bypass.candidates).toEqual([{ kind: 'direct' }])
    expect(resolve).not.toHaveBeenCalled()
    expect(await (await fetch(target)).text()).toBe('proxy')
    expect(resolve).toHaveBeenCalledTimes(1)
  })

  it('keeps environment addresses authoritative, even when a named address is refused', async () => {
    const upstream = await proxy((_request, response) => { response.end('environment') })
    const resolver = vi.fn(async () => 'DIRECT')
    await install(resolver, { HTTP_PROXY: `http://${upstream}` })
    expect(await (await fetch(target)).text()).toBe('environment')
    const reports = await install(resolver, { all_proxy: 'socks5://127.0.0.1:9090' })
    expect(reports).toHaveLength(1)
    expect((await resolveProxyRouteFor(new URL(target))).candidates).toEqual([{ kind: 'direct' }])
    expect(resolver).not.toHaveBeenCalled()
  })

  it('uses the Desktop address for both schemes before PAC and prefers an explicit NO_PROXY over the saved bypass list', async () => {
    const upstream = await proxy((_request, response) => { response.end('desktop') })
    const address = `http://${upstream}`
    const resolve = vi.fn(async () => 'DIRECT')
    const options = { desktopProxy: { address, noProxy: 'office.example' }, systemProxyResolver: { resolve } }
    cleanup.push(await installProxyFromEnvironment(env({ NO_PROXY: 'env.example' }), () => {}, options))
    expect(await (await fetch(target)).text()).toBe('desktop')
    expect((await resolveProxyRouteFor(new URL('https://app.example'))).candidates).toEqual([{ kind: 'proxy', proxy: address }])
    expect((await resolveProxyRouteFor(new URL('https://office.example'))).candidates).toEqual([{ kind: 'proxy', proxy: address }])
    for (const host of ['env.example', '127.0.0.2']) {
      expect((await resolveProxyRouteFor(new URL(`https://${host}`))).candidates).toEqual([{ kind: 'direct' }])
    }
    const separate = await createRouteDispatcher(env())
    try { expect(await (await undiciFetch(target, { dispatcher: separate })).text()).toBe('desktop') }
    finally { await separate.close() }
    expect(resolve).not.toHaveBeenCalled()
    cleanup.push(await installProxyFromEnvironment(env({ HTTPS_PROXY: 'socks://invalid' }), () => {}, options))
    expect((await resolveProxyRouteFor(new URL(target))).candidates).toEqual([{ kind: 'direct' }])
    expect(resolve).not.toHaveBeenCalled()
  })

  it('uses the saved bypass list before consulting an enabled system proxy', async () => {
    const resolve = vi.fn(async () => 'DIRECT')
    const desktopProxy = { address: '', noProxy: '.office.example,[::1]:8080' }
    cleanup.push(await installProxyFromEnvironment(env(), () => {}, { desktopProxy, systemProxyResolver: { resolve } }))
    expect((await resolveProxyRouteFor(new URL('https://service.office.example'))).candidates).toEqual([{ kind: 'direct' }])
    expect(resolve).not.toHaveBeenCalled()
    await resolveProxyRouteFor(new URL('https://service.example'))
    expect(resolve).toHaveBeenCalledOnce()
  })

  it('temporarily replaces a layered environment transport without publishing its system route', async () => {
    const environmentProxy = await proxy((_request, response) => { response.end('environment proxy') })
    const systemProxy = await proxy((_request, response) => { response.end('system proxy') })
    const resolve = vi.fn(async () => `PROXY ${systemProxy}`)
    const prior = process.env.HTTP_PROXY
    await install(resolve, { HTTP_PROXY: `http://${environmentProxy}` })
    await install(resolve)
    expect(process.env.HTTP_PROXY).toBe(prior)
    expect(await (await fetch(target)).text()).toBe('system proxy')
    await cleanup.pop()?.()
    expect(process.env.HTTP_PROXY).toBe(`http://${environmentProxy}`)
    expect(await (await fetch(target)).text()).toBe('environment proxy')
    expect(resolve).toHaveBeenCalledTimes(1)
  })

  it('uses the installed source for an independently owned dispatcher and binds a queried route once', async () => {
    const before = getGlobalDispatcher()
    const upstream = await proxy((_request, response) => { response.end('proxy') })
    const resolve = vi.fn(async () => `PROXY ${upstream}; DIRECT`)
    await install(resolve)
    const route = await resolveProxyRouteFor(new URL(`${target}/bound`))
    expect(route.candidates).toEqual([{ kind: 'proxy', proxy: `http://${upstream}` }, { kind: 'direct' }])
    expect(await (await undiciFetch(`${target}/bound`, { dispatcher: route.dispatcher })).text()).toBe('proxy')
    expect(resolve).toHaveBeenCalledTimes(1)

    const own = await createRouteDispatcher(env(), { allowH2: true })
    try {
      expect(await (await undiciFetch(`${target}/relay`, { dispatcher: own })).text()).toBe('proxy')
      expect(resolve).toHaveBeenCalledTimes(2)
    } finally {
      await own.close()
      await cleanup.pop()?.()
    }
    expect(getGlobalDispatcher()).toBe(before)
  })
})

describe('system proxy fallback', () => {
  it('advances to the next proxy only when the first cannot establish TCP', async () => {
    const second = await proxy((_request, response) => { response.end('second proxy') })
    await install(async () => `PROXY 127.0.0.1:0; PROXY ${second}`)
    expect(await (await fetch(target)).text()).toBe('second proxy')
  })

  it('reports a proxy-only connection failure and does not reach the origin', async () => {
    await install(async () => 'PROXY 127.0.0.1:0')
    await expect(fetch(target)).rejects.toMatchObject({ cause: { code: 'HTTP_PROXY_UNREACHABLE' } })
  })

  it('reaches the direct candidate only when the list includes it', async () => {
    await install(async () => 'PROXY 127.0.0.1:0; DIRECT')
    await expect(fetch(target)).rejects.toMatchObject({ cause: { code: 'ENOTFOUND' } })
  })

  it('does not replay a streaming body when the first proxy cannot be reached', async () => {
    const reached = vi.fn()
    const second = await proxy((_request, response) => { reached(); response.end() })
    await install(async () => `PROXY 127.0.0.1:0; PROXY ${second}`)
    const body = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array([42])); controller.close() } })
    await expect(undiciFetch(target, { method: 'POST', body, duplex: 'half' })).rejects.toMatchObject({
      cause: { code: 'HTTP_PROXY_UNREACHABLE' },
    })
    expect(reached).not.toHaveBeenCalled()
  })

  it('stops after the proxy receives a request and answers with 407', async () => {
    const reached = vi.fn()
    const first = await proxy((_request, response) => { response.writeHead(407).end() })
    const second = await proxy((_request, response) => { reached(); response.end() })
    await install(async () => `PROXY ${first}; PROXY ${second}; DIRECT`)
    await expect(fetch(target)).rejects.toHaveProperty('cause.message', expect.stringContaining('407'))
    expect(reached).not.toHaveBeenCalled()
  })

  it('stops after a proxy rejects CONNECT', async () => {
    const reached = vi.fn()
    const rejecting = createServer()
    rejecting.on('connect', (_request, socket) => {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
    })
    const first = await listen(rejecting)
    const second = await proxy((_request, response) => { reached(); response.end() })
    await install(async () => `PROXY ${first}; PROXY ${second}; DIRECT`)
    await expect(undiciFetch('https://origin.invalid')).rejects.toHaveProperty('cause.cause.message', expect.stringContaining('403'))
    expect(reached).not.toHaveBeenCalled()
  })

  it('forwards HTTP through a trusted HTTPS proxy', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-system-proxy-'))
    cleanup.push(() => rm(directory, { force: true, recursive: true }))
    const tls = await materializeTlsFixture(directory)
    const priorRoots = getCACertificates('default')
    setDefaultCACertificates([...priorRoots, tls.ca])
    cleanup.push(async () => { setDefaultCACertificates(priorRoots) })
    const upstream = await listen(createHttpsServer({
      key: await readFile(tls.keyFile), cert: await readFile(tls.certFile),
    }, (request, response) => {
      expect(request.url).toBe(`${target}/tls-proxy`)
      response.end('through TLS')
    }))
    await install(async () => `HTTPS ${upstream}`)
    expect(await (await fetch(`${target}/tls-proxy`)).text()).toBe('through TLS')
  })

  it('reports a proxy TLS error without trying the next candidate', async () => {
    const reached = vi.fn()
    const first = await proxy((_request, response) => { response.end() })
    const second = await proxy((_request, response) => { reached(); response.end() })
    await install(async () => `HTTPS ${first}; PROXY ${second}; DIRECT`)
    await expect(fetch(target)).rejects.toHaveProperty('cause.code', expect.stringMatching(/^ERR_SSL_/))
    expect(reached).not.toHaveBeenCalled()
  })

  it.each([
    ['', 'HTTP_PROXY_INVALID_RESULT'],
    ['DIRECT host:80', 'HTTP_PROXY_INVALID_RESULT'],
    ['PROXY', 'HTTP_PROXY_INVALID_RESULT'],
    ['PROXY host:', 'HTTP_PROXY_INVALID_RESULT'],
    ['PROXY host:99999', 'HTTP_PROXY_INVALID_RESULT'],
    ['UNKNOWN host:80', 'HTTP_PROXY_INVALID_RESULT'],
    ['PROXY user:secret@127.0.0.1:4040; DIRECT', 'HTTP_PROXY_INVALID_RESULT'],
    ['SOCKS 127.0.0.1:4040; DIRECT', 'HTTP_PROXY_UNSUPPORTED_PROTOCOL'],
    ['SOCKS4 127.0.0.1:4040; DIRECT', 'HTTP_PROXY_UNSUPPORTED_PROTOCOL'],
    ['SOCKS5 127.0.0.1:4040; DIRECT', 'HTTP_PROXY_UNSUPPORTED_PROTOCOL'],
    ['QUIC 127.0.0.1:4040; DIRECT', 'HTTP_PROXY_UNSUPPORTED_PROTOCOL'],
    ['PROXY 127.0.0.1:0; SOCKS5 127.0.0.1:4040; DIRECT', 'HTTP_PROXY_UNSUPPORTED_PROTOCOL'],
  ])('stops for unusable system directives (%s)', async (value, code) => {
    await install(async () => value)
    await expect(fetch(target)).rejects.toMatchObject({ cause: { code } })
  })

  it('prioritizes a usable candidate before an unsupported candidate', async () => {
    const first = await proxy((_request, response) => { response.end('first proxy') })
    await install(async () => `PROXY ${first}; SOCKS5 127.0.0.1:4040; DIRECT`)
    expect(await (await fetch(target)).text()).toBe('first proxy')
  })
})

describe('system proxy lookup lifetime', () => {
  it.each([globalThis.fetch, undiciFetch])('cancels a lookup before a late reply can start a request', async (fetcher) => {
    const reached = vi.fn()
    const upstream = await proxy((_request, response) => { reached(); response.end() })
    const entered = Promise.withResolvers<AbortSignal | undefined>()
    const reply = Promise.withResolvers<string>()
    await install((_url, signal) => {
      entered.resolve(signal)
      return reply.promise
    })
    const controller = new AbortController()
    const pending = fetcher(target, { signal: controller.signal })
    const signal = await entered.promise
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(signal?.aborted).toBe(true)
    reply.resolve(`PROXY ${upstream}`)
    await reply.promise
    expect(reached).not.toHaveBeenCalled()
  })

  it('reports resolver failure without sending the request', async () => {
    await install(async () => { throw new Error('Desktop system proxy lookup timed out') })
    await expect(fetch(target)).rejects.toMatchObject({
      cause: { code: 'HTTP_PROXY_LOOKUP_FAILED', cause: { message: 'Desktop system proxy lookup timed out' } },
    })
  })

  it('keeps a resolved route tied to its first URL and looks up its redirect', async () => {
    const upstream = await proxy((request, response) => {
      if (request.url === `${target}/bound`) response.writeHead(302, { location: '/redirected' }).end()
      else response.end('redirected')
    })
    const resolver = vi.fn(async (_url: URL) => `PROXY ${upstream}`)
    await install(resolver)
    const route = await resolveProxyRouteFor(new URL(`${target}/bound`))
    await expect(undiciFetch(`${target}/different`, { dispatcher: route.dispatcher })).rejects.toMatchObject({
      cause: { code: 'HTTP_PROXY_ROUTE_MISMATCH' },
    })
    expect(await (await undiciFetch(`${target}/bound`, { dispatcher: route.dispatcher })).text()).toBe('redirected')
    expect(resolver.mock.calls.map(([url]) => url.pathname)).toEqual(['/bound', '/redirected'])
  })

  it('rejects outstanding lookup and returns the previous dispatcher when disposed', async () => {
    const before = getGlobalDispatcher()
    const entered = Promise.withResolvers<undefined>()
    const reply = Promise.withResolvers<string>()
    await install(() => {
      entered.resolve(undefined)
      return reply.promise
    })
    const pending = fetch(target)
    const rejected = expect(pending).rejects.toMatchObject({ cause: { code: 'HTTP_PROXY_ROUTER_CLOSED' } })
    await entered.promise
    await cleanup.pop()?.()
    await rejected
    expect(getGlobalDispatcher()).toBe(before)
    reply.resolve('DIRECT')
  })
})
