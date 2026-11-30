// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { bindSnapshotSelector } from '@deepseek-ai/dsh-client-test-runtime'
import type { DesktopProxyTrustBridge, DesktopProxyTrustState } from '../src/types.ts'
import { DesktopProxyTrustRow } from '../src/client/DesktopProxyTrustRow.tsx'
import { DesktopProxyTrustSource } from '../src/client/desktop-proxy-trust-source.ts'
import { en } from '../src/client/locales.ts'

afterEach(cleanup)

const modes = ['system', 'node', 'insecure'] as const
type Mode = DesktopProxyTrustState['mode']

function radio(mode: Mode) {
  return screen.getByRole<HTMLInputElement>('radio', { name: en[`proxyTrust.${mode}`] })
}

function fixture(initial: Mode = 'system') {
  let state: DesktopProxyTrustState = { mode: initial }
  const bridge = {
    get: vi.fn(async () => state),
    setMode: vi.fn(async (mode: Mode) => state = { mode }),
  } satisfies DesktopProxyTrustBridge
  const source = new DesktopProxyTrustSource(bridge)
  render(<DesktopProxyTrustRow t={key => key in en ? en[key as keyof typeof en] : key}
    useTrust={bindSnapshotSelector(source.store)}
    setMode={mode => source.setMode(mode)} reload={() => { void source.refresh() }} />)
  return { source, bridge }
}

it.each(modes)('loads the saved %s certificate mode without writing a preference', async (mode) => {
  const { source, bridge } = fixture(mode)
  expect(screen.getAllByRole('radio')).toHaveLength(3)
  expect(screen.getAllByRole<HTMLInputElement>('radio').every(input => input.disabled && !input.checked)).toBe(true)
  await source.setMode('insecure')
  await act(() => source.refresh())
  expect(screen.getAllByRole('radio', { checked: true })).toEqual([radio(mode)])
  expect(screen.getByRole('radiogroup', { name: 'Proxy certificates', description: en['proxyTrust.description'] })).toBeTruthy()
  expect(screen.getByRole('radio', { description: en['proxyTrust.warning'] })).toBe(radio('insecure'))
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(screen.queryByRole('button')).toBeNull()
  expect(bridge.setMode).not.toHaveBeenCalled()
})

it('saves each explicit selection and retains exactly one selected mode', async () => {
  const { source, bridge } = fixture()
  await act(() => source.refresh())
  for (const mode of ['node', 'insecure', 'system'] as const) {
    fireEvent.click(radio(mode))
    await waitFor(() => { expect(screen.getAllByRole('radio', { checked: true })).toEqual([radio(mode)]) })
  }
  expect(bridge.setMode.mock.calls).toEqual([['node'], ['insecure'], ['system']])
})

it('locks edits on a read failure until the user reloads the saved choice', async () => {
  const { source, bridge } = fixture()
  await act(() => source.refresh())
  bridge.get.mockRejectedValueOnce(new Error('private detail'))
  await act(() => source.refresh())
  expect(screen.getByRole('alert').textContent).toContain(en['proxyTrust.readError'])
  expect(screen.getByRole('alert').textContent).not.toContain('private detail')
  expect(radio('node').disabled).toBe(true)
  expect(radio('system').checked).toBe(true)
  await source.setMode('node')
  expect(bridge.setMode).not.toHaveBeenCalled()
  bridge.get.mockResolvedValueOnce({ mode: 'insecure' })
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  await waitFor(() => { expect(radio('insecure').disabled).toBe(false) })
  expect(radio('insecure').checked).toBe(true)
  expect(screen.queryByRole('alert')).toBeNull()
})

it('retains the confirmed value after a failed write and serializes native writes', async () => {
  const { source, bridge } = fixture()
  await act(() => source.refresh())
  const pending = Promise.withResolvers<DesktopProxyTrustState>()
  bridge.setMode.mockReturnValueOnce(pending.promise)
  const group = screen.getByRole('radiogroup', { name: 'Proxy certificates' })
  radio('insecure').focus()
  fireEvent.click(radio('insecure'))
  expect(radio('insecure').getAttribute('aria-disabled')).toBe('true')
  expect(group.getAttribute('aria-busy')).toBe('true')
  await act(async () => {
    await source.setMode('node')
    await source.refresh()
    pending.reject(new Error('private detail'))
  })
  expect(screen.getByRole('alert').textContent).toContain(en['proxyTrust.saveError'])
  expect(radio('system').checked).toBe(true)
  expect(group.getAttribute('aria-busy')).toBe('false')
  expect(bridge.get).toHaveBeenCalledTimes(1)
  expect(bridge.setMode).toHaveBeenCalledTimes(1)
  expect(document.activeElement).toBe(radio('insecure'))
  fireEvent.click(radio('insecure'))
  await waitFor(() => { expect(radio('insecure').checked).toBe(true) })
  expect(screen.queryByRole('alert')).toBeNull()
})

it('ignores obsolete refresh results after a more recent read or write', async () => {
  const { source, bridge } = fixture()
  const failedRead = Promise.withResolvers<DesktopProxyTrustState>()
  bridge.get.mockReturnValueOnce(failedRead.promise)
  const first = source.refresh()
  await act(() => source.refresh())
  await act(async () => { failedRead.reject(new Error('old read')); await first })
  expect(screen.queryByRole('alert')).toBeNull()

  const staleRead = Promise.withResolvers<DesktopProxyTrustState>()
  bridge.get.mockReturnValueOnce(staleRead.promise)
  const second = source.refresh()
  await act(() => source.setMode('node'))
  await act(async () => { staleRead.resolve({ mode: 'system' }); await second })
  expect(radio('node').checked).toBe(true)
})
