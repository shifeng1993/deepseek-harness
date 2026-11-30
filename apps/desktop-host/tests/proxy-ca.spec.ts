import { X509Certificate } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rootCertificates } from 'node:tls'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { loadLayeredEnv } from '@deepseek-ai/dsh-app-boot'
import { formatFatalDiagnostic } from '../src/fatal-diagnostic.ts'
import { loadDesktopProxyCa } from '../src/proxy-ca.ts'

const endpointName = 'DSH_PROXY_CA_ENDPOINT'
const fileName = 'DSH_PROXY_CA_FILE'
const endpoint = 'HTTP://Proxy.Example:80/'
let home: string
let certFile: string

function environment(values: Readonly<Record<string, string>>) {
  return {
    get(name: string) {
      const value = values[name]
      return value === undefined ? undefined : { source: 'process' as const, value }
    },
  }
}

async function expectInvalid(result: Promise<unknown>, message: string): Promise<string> {
  await expect(result).rejects.toHaveProperty('code', 'DESKTOP_PROXY_CA_INVALID')
  await expect(result).rejects.toThrow(message)
  return formatFatalDiagnostic(await result.catch((error: unknown) => error))
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'dsh-desktop-proxy-ca-'))
  certFile = join(home, 'private-ca-path.pem')
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(home, { recursive: true, force: true })
})

it('leaves the default dispatcher options when neither setting is present', async () => {
  await expect(loadDesktopProxyCa(environment({}))).resolves.toBeUndefined()
})

it('loads both settings from the Harness-home file and validates every CA in the bundle', async () => {
  const certificates = rootCertificates.slice(0, 2)
  await writeFile(certFile, certificates.join('\r\n\r\n'))
  await writeFile(join(home, '.env'), `${endpointName}=${endpoint}\n${fileName}="${certFile}"\n`)
  vi.stubEnv('DSH_HOME', home)
  vi.stubEnv(endpointName, undefined)
  vi.stubEnv(fileName, undefined)
  const options = await loadDesktopProxyCa(loadLayeredEnv('dsh', home))
  expect(options?.endpoint.origin).toBe('http://proxy.example')
  const fingerprint = (cert: string): string => new X509Certificate(cert).fingerprint256
  expect(options?.certificates.map(fingerprint)).toEqual(certificates.map(fingerprint))
})

it('propagates parent cancellation before opening the CA bundle', async () => {
  const reason = new Error('Desktop parent shutdown')
  await expect(loadDesktopProxyCa(environment({ [endpointName]: endpoint, [fileName]: certFile }), AbortSignal.abort(reason)))
    .rejects.toBe(reason)
})

it('rejects an incomplete setting pair', async () => {
  await expectInvalid(loadDesktopProxyCa(environment({ [endpointName]: endpoint })), fileName)
})

it('rejects a setting pair split between the launch environment and Harness-home file', async () => {
  await writeFile(join(home, '.env'), `${fileName}="${certFile}"\n`)
  vi.stubEnv('DSH_HOME', home)
  vi.stubEnv(endpointName, endpoint)
  vi.stubEnv(fileName, undefined)
  const snapshot = loadLayeredEnv('dsh', home)
  await expectInvalid(loadDesktopProxyCa(snapshot), 'same source')
})

it.each([
  'missing-scheme',
  'socks5://private-proxy.example',
  'https://secret-user:secret-password@private-proxy.example',
  'https://private-proxy.example/path',
  'https://private-proxy.example/?query',
  'https://private-proxy.example/#fragment',
])('rejects non-origin endpoints without reporting the configured value', async (invalid) => {
  const result = loadDesktopProxyCa(environment({ [endpointName]: invalid, [fileName]: certFile }))
  const diagnostic = await expectInvalid(result, endpointName)
  expect(diagnostic).not.toContain(invalid)
  expect(diagnostic).not.toContain(certFile)
})

it('requires an absolute CA path and redacts read errors from fatal diagnostics', async () => {
  for (const invalidPath of ['private-ca-path.pem', certFile]) {
    const result = loadDesktopProxyCa(environment({ [endpointName]: endpoint, [fileName]: invalidPath }))
    expect(await expectInvalid(result, fileName)).not.toContain(invalidPath)
  }
})

it.each(['', 'private trailing content', '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----'])(
  'rejects a file with missing or invalid PEM certificates',
  async (invalid) => {
    await writeFile(certFile, invalid === '' ? invalid : `${rootCertificates[0]}\n${invalid}`)
    const result = loadDesktopProxyCa(environment({ [endpointName]: endpoint, [fileName]: certFile }))
    const diagnostic = await expectInvalid(result, 'PEM')
    expect(diagnostic).not.toContain(certFile)
    expect(diagnostic).not.toContain('-----BEGIN CERTIFICATE-----')
  },
)
