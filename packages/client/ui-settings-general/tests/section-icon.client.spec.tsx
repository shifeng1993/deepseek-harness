// @vitest-environment jsdom
import type { Context } from '@deepseek-ai/cordis'
import type { DesktopProxyTrustState } from '../src/types.ts'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { createClientTest, webApp } from '@deepseek-ai/dsh-client-test-runtime/src/assembly/index.ts'
import { usePinnedBrowserLanguages } from '@deepseek-ai/dsh-client-test-runtime'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, expect, onTestFinished, vi } from 'vitest'

usePinnedBrowserLanguages('en-US')

const it = createClientTest({
  roster: webApp.without(['@deepseek-ai/dsh-client-ui-settings-models']),
}, { mount: true })

function Section() { return null }

function SectionIcon({ size, active }: PropsRuntime<'settings.section.icon'>) {
  return <svg width={size} height={size} viewBox="0 0 16 16" data-testid="section-icon" data-active={active}>
    <circle cx="8" cy="8" r="6" fill="currentColor" />
  </svg>
}

const contribution = {
  name: 'test-settings-icon',
  inject: ['slots'],
  apply(ctx: Context) {
    ctx.slots.inject('settings.section', () => ctx.slots.register({
      name: 'settings.section', id: 'custom', label: 'Custom',
    }, Section))
    ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
      name: 'settings.section.icon', id: 'custom', label: 'Unused icon label',
    }, SectionIcon))
    ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
      name: 'settings.section.icon', id: 'unmatched',
    }, SectionIcon))
  },
}

beforeEach(() => {
  // jsdom omits the browser method used when the settings row receives focus.
  const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value() {} })
  onTestFinished(() => {
    if (descriptor === undefined) Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
    else Object.defineProperty(Element.prototype, 'scrollIntoView', descriptor)
  })
})

it('renders a contributed section icon and restores the default after its plugin unloads', async ({ start }) => {
  const c = await start()
  const plugin = c.ctx.plugin(contribution)
  await act(async () => { await plugin })
  fireEvent.click(screen.getByRole('button', { name: 'Account menu' }))
  fireEvent.click(screen.getByRole('menuitem', { name: 'Settings' }))
  const row = screen.getByRole('button', { name: 'Custom' })
  const icon = screen.getByTestId('section-icon')
  expect(row.contains(icon)).toBe(true)
  expect(row.querySelector('[data-slot="settings.section.icon"]')?.tagName).toBe('SPAN')
  expect(screen.getAllByTestId('section-icon')).toHaveLength(1)
  expect(icon.getAttribute('width')).toBe('16')
  expect(icon.getAttribute('data-active')).toBe('false')
  expect(row.textContent).toBe('Custom')
  const general = screen.getByRole('button', { name: 'General' })
  expect(general.querySelector('[data-slot="settings.section.icon"]')?.tagName).toBe('SPAN')
  const fallback = general.querySelector('svg')?.getAttribute('data-icon')
  expect(fallback).toBeTruthy()
  fireEvent.click(row)
  expect(icon.getAttribute('data-active')).toBe('true')
  expect(row.getAttribute('aria-current')).toBe('true')

  const replacement = c.ctx.plugin({
    name: 'test-settings-icon-replacement', inject: ['slots'],
    apply(ctx) {
      ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
        name: 'settings.section.icon', id: 'general',
      }, SectionIcon))
    },
  })
  await act(async () => { await replacement })
  expect(general.querySelector('[data-testid="section-icon"]')).not.toBeNull()
  await act(async () => { await replacement.dispose() })
  expect(general.querySelector('svg')?.getAttribute('data-icon')).toBe(fallback)
  await act(async () => { await plugin.dispose() })
  expect(screen.queryByRole('button', { name: 'Custom' })).toBeNull()
  expect(c.ctx.slots.entries('settings.section.icon')).toHaveLength(0)
}, 60_000)

it('opens both desktop proxy controls from the sidebar and returns to General', async ({ start }) => {
  let saved: DesktopProxyTrustState = { mode: 'system' }
  const trust = { get: vi.fn(async () => saved), setMode: vi.fn(async (mode: DesktopProxyTrustState['mode']) => saved = { mode }) }
  const route = { address: '', noProxy: '', useSystemProxy: false }
  vi.stubGlobal('dshDesktop', {
    protocolVersion: 1,
    proxySettings: { get: async () => route, save: async (settings: typeof route) => ({ kind: 'saved', settings }) },
    proxyTrust: trust,
  })
  onTestFinished(() => { vi.unstubAllGlobals() })
  await start()
  fireEvent.click(screen.getByRole('button', { name: 'Account menu' }))
  fireEvent.click(screen.getByRole('menuitem', { name: 'Settings' }))
  const general = screen.getByRole('button', { name: 'General' })
  const proxy = screen.getByRole('button', { name: 'Network settings' })
  expect(general.getAttribute('aria-current')).toBe('true')
  expect(screen.queryByRole('textbox', { name: 'Proxy' })).toBeNull()
  expect(screen.queryByRole('radiogroup', { name: 'Proxy certificates' })).toBeNull()

  fireEvent.click(proxy)
  expect(proxy.getAttribute('aria-current')).toBe('true')
  expect(proxy.querySelector('svg')?.getAttribute('data-icon')).toBe('dsw-icon-globe-outline-medium')
  expect(screen.getByRole('heading', { level: 2, name: 'Network settings' })).toBeTruthy()
  expect(screen.getByRole('heading', { level: 3, name: 'Proxy server' })).toBeTruthy()
  expect(screen.getByRole('heading', { level: 3, name: 'Proxy certificates' })).toBeTruthy()
  const address = await screen.findByRole('textbox', { name: 'Proxy' })
  const bypass = screen.getByRole('textbox', { name: 'No Proxy' })
  const certificates = screen.getByRole('radiogroup', { name: 'Proxy certificates' })
  expect(within(screen.getByRole('dialog', { name: 'Settings' })).getAllByRole('textbox')).toEqual([address, bypass])
  expect(within(certificates).queryByRole('button')).toBeNull()
  expect(certificates.querySelector('input[type="file"]')).toBeNull()
  expect(within(certificates).getAllByRole('radio')).toHaveLength(3)
  expect(within(certificates).getByRole('radio', { name: 'Use operating system certificates', checked: true })).toBeTruthy()
  const node = within(certificates).getByRole('radio', { name: 'Use Node.js certificates' })
  fireEvent.click(node)
  await waitFor(() => { expect(within(certificates).getByRole('radio', { checked: true })).toBe(node) })
  expect(trust.setMode).toHaveBeenCalledExactlyOnceWith('node')

  const pac = screen.getByRole('checkbox', { name: 'Use system proxy or PAC', checked: false })
  expect(bypass.compareDocumentPosition(pac) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  const reads = trust.get.mock.calls.length
  fireEvent.click(pac)
  fireEvent.click(screen.getByRole('button', { name: 'Save proxy settings' }))
  await screen.findByText(/^Saved\. Restart/)
  expect(trust.get).toHaveBeenCalledTimes(reads)

  fireEvent.click(general)
  expect(screen.getByRole('heading', { name: 'General' })).toBeTruthy()
  expect(screen.queryByRole('textbox', { name: 'Proxy' })).toBeNull()
  expect(screen.queryByRole('radiogroup', { name: 'Proxy certificates' })).toBeNull()

  fireEvent.click(proxy)
  expect(screen.getByRole('radio', { name: 'Use Node.js certificates', checked: true })).toBeTruthy()
  saved = { mode: 'insecure' }
  fireEvent.focus(window)
  await screen.findByRole('radio', { name: 'Skip certificate verification', checked: true })
  expect(trust.setMode).toHaveBeenCalledTimes(1)
}, 60_000)
