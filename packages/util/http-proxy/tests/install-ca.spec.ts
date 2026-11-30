import dns from 'node:dns'
import { once } from 'node:events'
import { createServer as createHttpServer, type Server } from 'node:http'
import { createServer as createHttpsServer, Server as HttpsServer } from 'node:https'
import { connect, type AddressInfo, type Socket } from 'node:net'
import { getCACertificates, setDefaultCACertificates } from 'node:tls'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { fetch as undiciFetch } from 'undici'
import { createRouteDispatcher, installProxyFromEnvironment, parseProxyCaPem, resolveProxyRouteFor } from '../src/index.ts'
import { defaultCert, defaultKey, defaultRoot, expiredCert, expiredKey, intermediate, originCert, originKey, proxyRoot } from './tls-fixture.ts'

vi.mock('node:tls', async (importOriginal) => {
  const tls = await importOriginal<typeof import('node:tls')>()
  return {
    ...tls,
    getCACertificates: (type?: Parameters<typeof tls.getCACertificates>[0]) =>
      type === 'system' ? [proxyRoot] : tls.getCACertificates(type),
  }
})

/** Bind test servers in an isolated Vitest fork and close every accepted socket, including tunnels. */
async function listen(server: Server): Promise<{ address: AddressInfo; close: () => Promise<void> }> {
  const sockets = new Set<Socket>()
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    address: server.address() as AddressInfo,
    close: async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
    },
  }
}

const cleanups: (() => Promise<void>)[] = []
const targets = new Map<string, number>()
const seenTunnels: { proxy: string; target: string; authorization: string | undefined }[] = []

async function startOrigin(key: string, cert: string): Promise<number> {
  const origin = await listen(createHttpsServer({ key, cert }, (_request, response) => { response.end('HTTPS origin') }))
  cleanups.push(origin.close)
  return origin.address.port
}

async function startProxy(name: string, server: Server = createHttpServer()): Promise<string> {
  server.on('request', (request, response) => {
    if (request.url === 'http://forward.test/redirect') response.writeHead(302, { location: directUrl })
    response.end(request.url)
  })
  server.on('connect', (request, socket, head) => {
    const target = request.url ?? ''
    seenTunnels.push({ proxy: name, target, authorization: request.headers['proxy-authorization'] })
    const port = targets.get(target)
    if (port === undefined) { socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); return }
    const upstream = connect(port, '127.0.0.1')
    socket.once('error', () => upstream.destroy())
    socket.once('close', () => upstream.destroy())
    upstream.once('error', () => socket.destroy())
    upstream.once('connect', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length > 0) upstream.write(head)
      socket.pipe(upstream).pipe(socket)
    })
  })
  const proxy = await listen(server)
  cleanups.unshift(proxy.close)
  return server instanceof HttpsServer ? `https://${name}:${proxy.address.port}` : `http://127.0.0.1:${proxy.address.port}`
}

const privateUrl = 'https://origin.test/'
const defaultUrl = 'https://default.test/'
let directUrl: string
let proxy: string
let otherProxy: string
let secureProxy: string
let pemOnlyProxy: string

function env(httpsProxy: string) {
  return { get: (name: string) => name === 'HTTPS_PROXY' ? { value: httpsProxy } : undefined }
}

function proxyCa(endpoint: string, certificate: string = proxyRoot) {
  return { proxyCa: { endpoint: new URL(endpoint), certificates: [certificate] } }
}

function fetchLocal(url: string): Promise<Response> {
  return fetch(url, { signal: AbortSignal.timeout(3000) })
}

beforeAll(async () => {
  // Two locally served certificate names reach the test servers without using an external DNS resolver.
  const lookup = dns.lookup
  vi.spyOn(dns, 'lookup').mockImplementation((hostname, ...args) => {
    Reflect.apply(lookup, dns, [hostname === 'origin.test' || hostname === 'default.test' ? '127.0.0.1' : hostname, ...args])
  })
  const privatePort = await startOrigin(originKey, originCert + intermediate)
  directUrl = `https://127.0.0.1:${privatePort}/`
  targets.set('origin.test:443', privatePort)
  targets.set('wrong.test:443', privatePort)
  targets.set('origin.test:444', await startOrigin(originKey, originCert))
  targets.set('origin.test:445', await startOrigin(expiredKey, expiredCert + intermediate))
  targets.set('default.test:443', await startOrigin(defaultKey, defaultCert))
  proxy = await startProxy('configured')
  otherProxy = await startProxy('other')
  secureProxy = await startProxy('origin.test', createHttpsServer({ key: originKey, cert: originCert + intermediate }))
  pemOnlyProxy = await startProxy('default.test', createHttpsServer({ key: defaultKey, cert: defaultCert }))
})

afterAll(async () => {
  try { for (const close of cleanups) await close() } finally { vi.restoreAllMocks() }
})

describe('proxy-scoped certificate authorities', () => {
  it('rejects an end-entity certificate as a proxy trust anchor', async () => {
    await expect(parseProxyCaPem(originCert)).resolves.toBeNull()
  })

  it.each(['node', 'system'] as const)('preserves effective default trust in %s mode', async (proxyCertificateMode) => {
    const oldDefaults = getCACertificates()
    setDefaultCACertificates([...oldDefaults, defaultRoot])
    try {
      const credentials = new URL(proxy)
      credentials.username = 'proxy-user'
      credentials.password = 'proxy-password'
      const dispose = await installProxyFromEnvironment(env(credentials.href), () => undefined, {
        ...proxyCa(proxy.toUpperCase()), proxyCertificateMode,
      })
      try {
        expect(await (await fetchLocal(privateUrl)).text()).toBe('HTTPS origin')
        expect(seenTunnels).toContainEqual({
          proxy: 'configured',
          target: 'origin.test:443',
          authorization: 'Basic ' + Buffer.from('proxy-user:proxy-password').toString('base64'),
        })
        expect(await (await fetchLocal(defaultUrl)).text()).toBe('HTTPS origin')
        await expect(fetchLocal(directUrl)).rejects.toMatchObject({ cause: { code: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' } })
      } finally {
        await dispose()
      }
    } finally {
      setDefaultCACertificates(oldDefaults)
    }
  })

  it('adds OS roots only after opt-in and only to matching destination handshakes', async () => {
    const options = { proxyCa: { endpoint: new URL(proxy), system: true, certificates: [] } }
    const dispose = await installProxyFromEnvironment(env(proxy), () => undefined, options)
    try {
      expect(await (await fetchLocal(privateUrl)).text()).toBe('HTTPS origin')
      await expect(fetchLocal(directUrl)).rejects.toMatchObject({ cause: { code: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' } })
      const other = await createRouteDispatcher(env(otherProxy))
      try {
        await expect(undiciFetch(privateUrl, { dispatcher: other, signal: AbortSignal.timeout(3000) }))
          .rejects.toMatchObject({ cause: { code: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' } })
      } finally { await other.close() }
    } finally { await dispose() }
  })

  it('keeps the explicit Node trust mode when an endpoint also requests system roots', async () => {
    const dispose = await installProxyFromEnvironment(env(proxy), () => undefined, {
      proxyCertificateMode: 'node', proxyCa: { endpoint: new URL(proxy), system: true, certificates: [defaultRoot] },
    })
    try {
      await expect(fetchLocal(privateUrl)).rejects.toMatchObject({ cause: { code: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' } })
      expect(await (await fetchLocal(defaultUrl)).text()).toBe('HTTPS origin')
    } finally { await dispose() }
  })

  it('adds system roots to both TLS handshakes across proxies while keeping PEM trust on its configured tunnel', async () => {
    const dispose = await installProxyFromEnvironment(env(secureProxy), () => undefined, {
      ...proxyCa(secureProxy, defaultRoot),
      proxyCertificateMode: 'system',
    })
    try {
      expect(await (await fetchLocal(privateUrl)).text()).toBe('HTTPS origin')
      expect(await (await fetchLocal(defaultUrl)).text()).toBe('HTTPS origin')
      await expect(fetchLocal(directUrl)).rejects.toMatchObject({ cause: { code: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' } })
      const other = await createRouteDispatcher(env(otherProxy))
      try {
        expect(await (await undiciFetch(privateUrl, { dispatcher: other })).text()).toBe('HTTPS origin')
        await expect(undiciFetch(defaultUrl, { dispatcher: other })).rejects.toMatchObject({
          cause: { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' },
        })
      } finally { await other.close() }
      const ownBundle = await createRouteDispatcher(env(otherProxy), proxyCa(otherProxy, defaultRoot))
      try {
        expect(await (await undiciFetch(privateUrl, { dispatcher: ownBundle })).text()).toBe('HTTPS origin')
        expect(await (await undiciFetch(defaultUrl, { dispatcher: ownBundle })).text()).toBe('HTTPS origin')
      } finally { await ownBundle.close() }
      const disable = await installProxyFromEnvironment(env(otherProxy), () => undefined, {
        ...proxyCa(otherProxy, defaultRoot), proxyCertificateMode: 'node',
      })
      try {
        await expect(fetchLocal(privateUrl)).rejects.toMatchObject({ cause: { code: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' } })
        expect(await (await fetchLocal(defaultUrl)).text()).toBe('HTTPS origin')
      } finally { await disable() }
      expect(await (await fetchLocal(privateUrl)).text()).toBe('HTTPS origin')
    } finally { await dispose() }
  })

  it.each(['system', 'insecure'] as const)('applies %s mode to each PAC proxy and verifies PAC DIRECT', async (proxyCertificateMode) => {
    const systemProxyResolver = { resolve: vi.fn((url: URL) => Promise.resolve(url.pathname === '/direct' ? 'DIRECT'
      : url.pathname === '/fallback' ? `PROXY 127.0.0.1:0; PROXY ${new URL(otherProxy).host}`
        : `HTTPS ${new URL(secureProxy).host}`)) }
    const dispose = await installProxyFromEnvironment({ get: () => undefined }, () => undefined, {
      proxyCertificateMode, systemProxyResolver,
    })
    try {
      const count = seenTunnels.length
      expect(await (await fetchLocal(privateUrl)).text()).toBe('HTTPS origin')
      expect(await (await fetchLocal(new URL('fallback', privateUrl).href)).text()).toBe('HTTPS origin')
      expect(seenTunnels.slice(count).map(tunnel => tunnel.proxy)).toEqual(['origin.test', 'other'])
      const forward = 'http://forward.test/cleartext'
      expect(await (await fetchLocal(forward)).text()).toBe(forward)
      const url = new URL(directUrl)
      url.hostname = 'origin.test'
      url.pathname = '/direct'
      await expect(fetchLocal(url.href)).rejects.toMatchObject({ cause: { code: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' } })
      expect(systemProxyResolver.resolve).toHaveBeenCalledWith(url, expect.any(AbortSignal))
    } finally { await dispose() }
  })

  it('uses insecure TLS for HTTPS forward proxies and CONNECT tunnels while verifying bypasses and redirects', async () => {
    const environment = { get: (name: string) => {
      if (name === 'ALL_PROXY') return { value: secureProxy }
      if (name === 'NO_PROXY') return { value: 'default.test' }
      return undefined
    } }
    const beforeDefaults = getCACertificates()
    const beforeRejectUnauthorized = process.env.NODE_TLS_REJECT_UNAUTHORIZED
    const dispose = await installProxyFromEnvironment(environment, () => undefined, {
      ...proxyCa(secureProxy, defaultRoot), proxyCertificateMode: 'insecure',
    })
    try {
      const forward = 'http://forward.test/cleartext'
      expect(await (await fetchLocal(forward)).text()).toBe(forward)
      expect(await (await fetchLocal('https://wrong.test/')).text()).toBe('HTTPS origin')
      const inherited = await createRouteDispatcher(environment, proxyCa(secureProxy, defaultRoot))
      try {
        expect(await (await undiciFetch('https://origin.test:445/', { dispatcher: inherited })).text()).toBe('HTTPS origin')
      } finally { await inherited.close() }
      const bypassed = new URL(directUrl)
      bypassed.hostname = 'default.test'
      for (const url of [bypassed.href, directUrl, 'http://forward.test/redirect']) {
        await expect(fetchLocal(url)).rejects.toMatchObject({ cause: { code: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' } })
      }
      expect(getCACertificates()).toEqual(beforeDefaults)
      expect(process.env.NODE_TLS_REJECT_UNAUTHORIZED).toBe(beforeRejectUnauthorized)
    } finally { await dispose() }
  })

  it('enforces explicit verification on both proxy handshakes when Node permits unverified TLS', async () => {
    vi.stubEnv('NODE_TLS_REJECT_UNAUTHORIZED', '0')
    try {
      const ambient = await installProxyFromEnvironment(env(pemOnlyProxy), () => undefined)
      try {
        expect(await (await fetchLocal(privateUrl)).text()).toBe('HTTPS origin')
      } finally { await ambient() }

      for (const proxyCertificateMode of ['node', 'system'] as const) {
        const before = seenTunnels.length
        const secure = await installProxyFromEnvironment(env(pemOnlyProxy), () => undefined, {
          proxyCertificateMode, ...proxyCa(pemOnlyProxy, defaultRoot),
        })
        try {
          await expect(fetchLocal(privateUrl)).rejects.toMatchObject({ cause: { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' } })
          expect(seenTunnels).toHaveLength(before)
          expect(await (await fetchLocal(directUrl)).text()).toBe('HTTPS origin')
        } finally { await secure() }

        const plain = await installProxyFromEnvironment(env(proxy), () => undefined, {
          proxyCertificateMode, ...proxyCa(proxy, proxyRoot),
        })
        try {
          await expect(fetchLocal(defaultUrl)).rejects.toMatchObject({ cause: { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' } })
          expect(await (await fetchLocal(privateUrl)).text()).toBe('HTTPS origin')
        } finally { await plain() }
      }
    } finally { vi.unstubAllEnvs() }
  })

  it('rejects an untrusted root by default and when the same proxy is configured with a different root', async () => {
    for (const options of [{}, proxyCa(proxy, defaultRoot)]) {
      const dispose = await installProxyFromEnvironment(env(proxy), () => undefined, options)
      try {
        const count = seenTunnels.length
        await expect(fetchLocal(privateUrl)).rejects.toMatchObject({ cause: { code: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' } })
        expect(seenTunnels.slice(count)).toEqual([{ proxy: 'configured', target: 'origin.test:443', authorization: undefined }])
      } finally {
        await dispose()
      }
    }
  })

  it('checks the hostname, certificate expiry, and intermediate chain in the tunnel', async () => {
    const dispose = await installProxyFromEnvironment(env(proxy), () => undefined, proxyCa(proxy))
    try {
      await expect(fetchLocal('https://wrong.test/')).rejects.toMatchObject({ cause: { code: 'ERR_TLS_CERT_ALTNAME_INVALID' } })
      await expect(fetchLocal('https://origin.test:445/')).rejects.toMatchObject({ cause: { code: 'CERT_HAS_EXPIRED' } })
      await expect(fetchLocal('https://origin.test:444/')).rejects.toMatchObject({ cause: { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' } })
    } finally {
      await dispose()
    }
  })

  it('keeps the added CA off a different proxy endpoint and out of TLS to an HTTPS proxy', async () => {
    const disposeOther = await installProxyFromEnvironment(env(otherProxy), () => undefined, proxyCa(proxy))
    try {
      const count = seenTunnels.length
      await expect(fetchLocal(privateUrl)).rejects.toMatchObject({ cause: { code: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' } })
      expect(seenTunnels.slice(count)).toEqual([{ proxy: 'other', target: 'origin.test:443', authorization: undefined }])
    } finally {
      await disposeOther()
    }
    const disposeSecure = await installProxyFromEnvironment(env(secureProxy), () => undefined, proxyCa(secureProxy))
    try {
      const count = seenTunnels.length
      await expect(fetchLocal(privateUrl)).rejects.toMatchObject({ cause: { code: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' } })
      expect(seenTunnels).toHaveLength(count)
    } finally {
      await disposeSecure()
    }
  })

  it('uses the pinned roots for each selected PAC hop across global, borrowed, and separately owned dispatchers', async () => {
    const environment = { get: () => undefined }
    const matched = `PROXY ${new URL(proxy).host}`
    const unmatched = `PROXY ${new URL(otherProxy).host}`
    const resolve = vi.fn((url: URL) => Promise.resolve(url.pathname === '/unmatched' ? `${unmatched}; ${matched}` : matched))
    const dispose = await installProxyFromEnvironment(environment, () => undefined, {
      proxyCa: { endpoint: new URL(proxy), system: true, certificates: [] },
      systemProxyResolver: { resolve },
    })
    try {
      expect(await (await fetchLocal(privateUrl)).text()).toBe('HTTPS origin')
      const url = new URL('borrowed', privateUrl)
      const route = await resolveProxyRouteFor(url)
      expect(await (await undiciFetch(url, { dispatcher: route.dispatcher, signal: AbortSignal.timeout(3000) })).text()).toBe('HTTPS origin')
      const owned = await createRouteDispatcher(environment, { allowH2: false })
      try {
        expect(await (await undiciFetch(privateUrl, { dispatcher: owned, signal: AbortSignal.timeout(3000) })).text()).toBe('HTTPS origin')
        const before = seenTunnels.length
        await expect(undiciFetch(new URL('unmatched', privateUrl), { dispatcher: owned, signal: AbortSignal.timeout(3000) }))
          .rejects.toMatchObject({ cause: { code: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' } })
        expect(seenTunnels.slice(before)).toEqual([{ proxy: 'other', target: 'origin.test:443', authorization: undefined }])
      } finally { await owned.close() }
      expect(resolve.mock.calls.map(([request]) => request.pathname)).toEqual(['/', '/borrowed', '/', '/unmatched'])
    } finally { await dispose() }
  })

  it('stops on an HTTPS proxy certificate trusted only by the destination PEM bundle', async () => {
    const before = seenTunnels.length
    const dispose = await installProxyFromEnvironment({ get: () => undefined }, () => undefined, {
      ...proxyCa(pemOnlyProxy, defaultRoot),
      proxyCertificateMode: 'system',
      systemProxyResolver: { resolve: () => Promise.resolve(`HTTPS ${new URL(pemOnlyProxy).host}; PROXY ${new URL(proxy).host}`) },
    })
    try {
      await expect(fetchLocal(privateUrl)).rejects.toMatchObject({ cause: { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' } })
      expect(seenTunnels.length).toBe(before)
    } finally { await dispose() }
  })

  it('uses the active CA for a separate dispatcher unless the caller supplies one', async () => {
    const dispose = await installProxyFromEnvironment(env(proxy), () => undefined, proxyCa(proxy))
    try {
      const inherited = await createRouteDispatcher(env(proxy), { allowH2: false })
      const overridden = await createRouteDispatcher(env(proxy), proxyCa(proxy, defaultRoot))
      const other = await createRouteDispatcher(env(otherProxy), { allowH2: false })
      try {
        expect(await (await undiciFetch(privateUrl, { dispatcher: inherited, signal: AbortSignal.timeout(3000) })).text()).toBe('HTTPS origin')
        await expect(undiciFetch(privateUrl, { dispatcher: overridden, signal: AbortSignal.timeout(3000) }))
          .rejects.toMatchObject({ cause: { code: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' } })
        await expect(undiciFetch(privateUrl, { dispatcher: other, signal: AbortSignal.timeout(3000) }))
          .rejects.toMatchObject({ cause: { code: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' } })
      } finally {
        await Promise.all([inherited, overridden, other].map(dispatcher => dispatcher.close()))
      }
    } finally {
      await dispose()
    }
    const direct = await resolveProxyRouteFor(new URL(directUrl))
    expect(direct.candidates).toEqual([{ kind: 'direct' }])
    await expect(undiciFetch(directUrl, { dispatcher: direct.dispatcher, signal: AbortSignal.timeout(3000) }))
      .rejects.toMatchObject({ cause: { code: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' } })
    const later = await createRouteDispatcher(env(proxy))
    try {
      await expect(undiciFetch(privateUrl, { dispatcher: later, signal: AbortSignal.timeout(3000) }))
        .rejects.toMatchObject({ cause: { code: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' } })
    } finally {
      await later.close()
    }
  })
})
