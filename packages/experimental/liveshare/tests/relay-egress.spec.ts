import { createServer } from 'node:http'
import { installProxyFromEnvironment } from '@deepseek-ai/dsh-http-proxy'
import { expect, it, vi } from 'vitest'
import { createRelayTransport } from '../src/host/relay-fetch.ts'

it('routes the Relay through the Desktop system lookup using its own dispatcher', async () => {
  const received: (string | undefined)[] = []
  const proxy = createServer((request, response) => {
    received.push(request.url)
    response.end('relay response')
  })
  await new Promise<void>((resolve, reject) => proxy.once('error', reject).listen(0, '127.0.0.1', resolve))
  const transport = createRelayTransport(() => undefined)
  let dispose: (() => Promise<void>) | undefined
  try {
    const address = proxy.address()
    if (address === null || typeof address === 'string') throw new Error('Expected a TCP listener')
    const resolveSystemProxy = vi.fn(async (_url: URL) => `PROXY 127.0.0.1:${address.port}`)
    const options = { systemProxyResolver: { resolve: resolveSystemProxy } }
    dispose = await installProxyFromEnvironment({ get: () => undefined }, () => undefined, options)
    const target = 'http://relay.invalid/__liveshare'
    expect(await (await transport.fetch(target)).text()).toBe('relay response')
    expect(resolveSystemProxy.mock.calls.map(([url]) => url.href)).toEqual([target])
    expect(received).toEqual([target])
  } finally {
    try {
      await transport.close()
      await dispose?.()
    } finally {
      proxy.closeAllConnections()
      await new Promise<void>((resolve, reject) => proxy.close((error) => { if (error) reject(error); else resolve() }))
    }
  }
})
