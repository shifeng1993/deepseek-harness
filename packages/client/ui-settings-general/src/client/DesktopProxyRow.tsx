/** Desktop-only routing preferences applied at the next application launch. */
import { useState } from 'react'
import { Button, Checkbox, Input } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { DesktopProxySettings } from '../types.ts'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { DesktopProxyView } from './desktop-proxy-source.ts'
import css from './DesktopProxyRow.module.css'

/** Confirmed settings and private operations supplied by the settings owner. */
export interface DesktopProxyInjected {
  hooks: { proxy: ObservableSnapshot<DesktopProxyView> }
  retry(): void
  save(value: DesktopProxySettings, expected: DesktopProxySettings): Promise<boolean>
}

/**
 * Edit Desktop routing through the owned product frame.
 * @param props - Confirmed settings, shell actions and localized labels.
 * @returns Manual address, bypass list and opt-in system proxy controls.
 */
export function DesktopProxyRow({ useProxy, retry, save, t }:
  PropsRuntime<'settings.proxy.item'> & PropsLocale<'settings'> & InjectFace<DesktopProxyInjected>) {
  const { settings, status } = useProxy(value => value)
  const [edits, setEdits] = useState<{ draft: DesktopProxySettings; expected: DesktopProxySettings }>()
  const draft = edits?.draft ?? settings
  const edit = (value: DesktopProxySettings): void => {
    if (settings !== undefined) setEdits({ draft: value, expected: edits?.expected ?? settings })
  }
  const expected = edits?.expected
  const dirty = edits !== undefined && (draft?.address !== expected?.address || draft?.noProxy !== expected?.noProxy
    || draft?.useSystemProxy !== expected?.useSystemProxy)
  return <form className={css.row} onSubmit={(event) => {
    event.preventDefault()
    if (dirty) void save(edits.draft, edits.expected).then((refresh) => { if (refresh) setEdits(undefined) })
  }}>
    <h3 className={css.title}>{t('proxy.title')}</h3>
    <div className={css.detail}>{t('proxy.description')}</div>
    {draft !== undefined && <fieldset className={css.fields} disabled={status === 'saving'}>
      <label className={css.field}>{t('proxy.address')}
        <Input value={draft.address} spellCheck={false} autoComplete="off" placeholder={t('proxy.addressExample')}
          onChange={(event) => { edit({ ...draft, address: event.target.value }) }} />
      </label>
      <label className={css.field}>{t('proxy.bypass')}
        <Input value={draft.noProxy} spellCheck={false} autoComplete="off" placeholder={t('proxy.bypassExample')}
          onChange={(event) => { edit({ ...draft, noProxy: event.target.value }) }} />
      </label>
      <Checkbox label={t('proxy.system')} checked={draft.useSystemProxy}
        onChange={(useSystemProxy) => { edit({ ...draft, useSystemProxy }) }} />
      <Button className={css.save} size="sm" variant="outline" type="submit" disabled={!dirty}>{t('proxy.save')}</Button>
    </fieldset>}
    {(status === 'invalid' || status === 'saveFailed' || status === 'conflict' || status === 'readingFailed') &&
      <div className={css.detail} role="alert">{t(`proxy.${status}`)}</div>}
    {(status === 'saveFailed' || status === 'readingFailed') && <Button className={css.save} size="sm" variant="outline"
      onClick={() => { setEdits(undefined); retry() }}>{t('proxy.retry')}</Button>}
    {((status === 'saved' && !dirty) || status === 'loading') && <div className={css.detail} role="status">{t(`proxy.${status}`)}</div>}
  </form>
}
