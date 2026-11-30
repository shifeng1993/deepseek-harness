import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { DesktopSettingsFile } from '../src/settings-file.ts'
import { DesktopProxyTrust } from '../src/proxy-trust.ts'

let home: string
let settings: DesktopSettingsFile
let trust: DesktopProxyTrust

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'dsh-proxy-trust-'))
  settings = new DesktopSettingsFile(home)
  trust = new DesktopProxyTrust(settings)
})
afterEach(async () => { await rm(home, { recursive: true, force: true }) })

it('defaults to system certificates with a missing file or preference and persists every mode', async () => {
  expect(await trust.get()).toEqual({ mode: 'system' })
  await expect(readFile(settings.path)).rejects.toMatchObject({ code: 'ENOENT' })
  await settings.saveUpdates({ channel: 'stable' })
  expect(await trust.get()).toEqual({ mode: 'system' })
  for (const mode of ['insecure', 'node', 'system']) {
    expect(await trust.setMode(mode)).toEqual({ mode })
    const restarted = new DesktopProxyTrust(new DesktopSettingsFile(home))
    expect(await restarted.get()).toEqual({ mode })
  }
})

it.each([[true, 'system'], [false, 'node']] as const)('reads the legacy system=%s selection as %s', async (system, mode) => {
  const previous = { endpoint: 'http://previous.example', system, file: { name: 'org.pem', pem: 'old bundle' } }
  const unrelated = { updates: { channel: 'stable' }, extra: { keep: true }, version: '1' }
  const raw = JSON.stringify({ ...unrelated, proxyTrust: previous })
  await mkdir(dirname(settings.path))
  await writeFile(settings.path, raw)
  expect(await trust.get()).toEqual({ mode })
  expect(await readFile(settings.path, 'utf8')).toBe(raw)
  await trust.setMode(mode)
  expect(JSON.parse(await readFile(settings.path, 'utf8'))).toEqual({ ...unrelated, proxyTrust: { mode } })
})

it('discards the old certificate and origin when another preference is edited', async () => {
  await mkdir(dirname(settings.path))
  await writeFile(settings.path, JSON.stringify({
    version: '1', proxyTrust: { system: false, endpoint: 'http://previous.example', file: { name: 'org.pem', pem: 'old' } },
  }))
  await settings.saveUpdates({ channel: 'stable' })
  expect(JSON.parse(await readFile(settings.path, 'utf8'))).toEqual({
    version: '1', proxyTrust: { mode: 'node' }, updates: { channel: 'stable' },
  })
})

it('preserves concurrent release settings and repeated identical trust edits', async () => {
  await Promise.all([trust.setMode('node'), settings.saveUpdates({ channel: 'stable' }), trust.setMode('node')])
  expect(JSON.parse(await readFile(settings.path, 'utf8'))).toEqual({
    version: '1', proxyTrust: { mode: 'node' }, updates: { channel: 'stable' },
  })
})

it.each([
  null, {}, 'false', { system: 1 }, { mode: 'unknown' }, { mode: false },
  { mode: 'insecure', system: true }, { mode: 'invalid', system: false }, { mode: 'insecure', extra: true },
])('rejects an explicit malformed preference (%j)', async (proxyTrust) => {
  await mkdir(dirname(settings.path))
  const raw = JSON.stringify({ version: '1', proxyTrust })
  await writeFile(settings.path, raw)
  await expect(trust.get()).rejects.toThrow()
  expect(await readFile(settings.path, 'utf8')).toBe(raw)
})

it('rejects invalid IPC values and preserves the saved preference', async () => {
  await trust.setMode('node')
  await expect(trust.setMode(true)).rejects.toMatchObject({ code: 'DESKTOP_PROXY_TRUST_INVALID' })
  expect(await trust.get()).toEqual({ mode: 'node' })
})

it('refuses to replace a malformed document and accepts a retry after repair', async () => {
  await mkdir(dirname(settings.path))
  await writeFile(settings.path, '{')
  await expect(trust.setMode('node')).rejects.toThrow()
  expect(await readFile(settings.path, 'utf8')).toBe('{')
  await writeFile(settings.path, '{}')
  expect(await trust.setMode('node')).toEqual({ mode: 'node' })
})
