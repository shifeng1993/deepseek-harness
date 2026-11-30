import { expect, it, vi } from 'vitest'
import type { DesktopProxySaveResult } from '../src/types.ts'
import { DesktopProxySource } from '../src/client/desktop-proxy-source.ts'

const off = { address: '', noProxy: '', useSystemProxy: false }
const on = { ...off, useSystemProxy: true }

it('recovers a failed initial read and replaces stale edits with the disk settings', async () => {
  const get = vi.fn(async () => off).mockRejectedValueOnce(new Error('read failed'))
  const write = Promise.withResolvers<DesktopProxySaveResult>()
  const save = vi.fn(() => write.promise)
  const source = new DesktopProxySource({ get, save })
  await vi.waitFor(() =>{  expect(source.store.getSnapshot().status).toBe('readingFailed') })
  expect(await source.save(on, off)).toBe(false)
  source.retry()
  await vi.waitFor(() =>{  expect(source.store.getSnapshot()).toEqual({ status: 'ready', settings: off }) })
  source.retry()
  expect(get).toHaveBeenCalledTimes(2)
  const writing = source.save(on, off)
  expect(await source.save(on, off)).toBe(false)
  const latest = { ...on, noProxy: '*' }
  write.resolve({ kind: 'conflict', settings: latest })
  expect(await writing).toBe(true)
  expect(source.store.getSnapshot()).toEqual({ status: 'conflict', settings: latest })
})

it('keeps draft changes after validation or save failure and allows reloading the file', async () => {
  const get = vi.fn(async () => off)
  const save = vi.fn<() => Promise<DesktopProxySaveResult>>().mockResolvedValueOnce({ kind: 'invalid' }).mockRejectedValueOnce(Error())
  const source = new DesktopProxySource({ get, save })
  await vi.waitFor(() =>{  expect(source.store.getSnapshot().status).toBe('ready') })
  expect(await source.save(on, off)).toBe(false)
  expect(source.store.getSnapshot().status).toBe('invalid')
  expect(await source.save(on, off)).toBe(false)
  expect(source.store.getSnapshot().status).toBe('saveFailed')
  source.retry()
  await vi.waitFor(() =>{  expect(source.store.getSnapshot().status).toBe('ready') })
})

it.each([true, false])('ignores reads settled after release, including failures', async (succeeds) => {
  const read = Promise.withResolvers<typeof off>()
  const source = new DesktopProxySource({ get: () => read.promise, save: vi.fn() })
  source.dispose()
  if (succeeds) read.resolve(on)
  else read.reject(Error())
  await read.promise.catch(() => {})
  expect(source.store.getSnapshot()).toEqual({ status: 'loading' })
  source.retry()
  expect(await source.save(on, off)).toBe(false)
})

it.each([true, false])('releases the observer without publishing completed writes', async (succeeds) => {
  const write = Promise.withResolvers<DesktopProxySaveResult>()
  const source = new DesktopProxySource({ get: async () => off, save: () => write.promise })
  await vi.waitFor(() =>{  expect(source.store.getSnapshot().status).toBe('ready') })
  const saving = source.save(on, off)
  source.dispose()
  if (succeeds) write.resolve({ kind: 'saved', settings: on })
  else write.reject(Error())
  expect(await saving).toBe(false)
  expect(source.store.getSnapshot().status).toBe('saving')
})
