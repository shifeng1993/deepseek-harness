import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { DesktopProxySettingsFile, parseDesktopProxySettings } from '../src/proxy-settings.ts'

const off = { useSystemProxy: false, address: '', noProxy: '' }
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'desktop-proxy-preferences-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  return { file: new DesktopProxySettingsFile(dir), dir }
}

it('only accepts credential-free HTTP(S) origins and supports the bypass matcher inputs', () => {
  for (const address of ['https://proxy.example/login', 'https://proxy.example?secret', 'socks://localhost', 'http:example.com']) {
    expect(parseDesktopProxySettings({ ...off, address })).toBeUndefined()
  }
  for (const noProxy of ['*', '.example.com,localhost:8080,[::1]:8080', '::1', '192.168.1.4, 127.0.0.2']) {
    expect(parseDesktopProxySettings({ ...off, address: ' http://[::1]:80/ ', noProxy })).toEqual({ ...off, address: 'http://[::1]', noProxy })
  }
})

it('compares under the writer lock and cannot silently overwrite a concurrent edit', async () => {
  const { file } = await fixture()
  const [first, second] = await Promise.all([file.save({ ...off, useSystemProxy: true }, off), file.save({ ...off, noProxy: '*' }, off)])
  expect([first.kind, second.kind].sort()).toEqual(['conflict', 'saved'])
  const actual = await file.read()
  expect(first).toMatchObject({ settings: actual })
  expect(second).toMatchObject({ settings: actual })
})

it.each(['{broken-private-data', '{"address":"http://user:password@proxy.example","noProxy":"","useSystemProxy":true}'])(
  'reports an actionable startup failure without exposing or replacing broken routing settings', async (raw) => {
    const { file, dir } = await fixture()
    await mkdir(join(dir, 'desktop'))
    const path = join(dir, 'desktop', 'proxy.json')
    await writeFile(path, raw)
    await expect(file.read()).rejects.toThrow(`Invalid Desktop proxy settings. Correct or remove ${path} and restart.`)
    await expect(file.save(off, off)).rejects.toThrow('Invalid Desktop proxy settings')
    expect(await readFile(path, 'utf8')).toBe(raw)
  })
