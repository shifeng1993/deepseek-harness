/** Desktop certificate verification choices for connections through a proxy. */
import { useId } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { DesktopProxyTrustState } from '../types.ts'
import type { DesktopProxyTrustSource } from './desktop-proxy-trust-source.ts'
import css from './DesktopProxyRow.module.css'

/** Certificate preference and native operations supplied by the Desktop shell. */
export interface ProxyTrustRowInjected {
  hooks: { trust: DesktopProxyTrustSource['store'] }
  setMode(mode: DesktopProxyTrustState['mode']): Promise<void>
  reload(): void
}

/**
 * @param props - Last confirmed preference, shell actions and localized labels.
 * @returns The mutually exclusive certificate modes and recovery controls for a failed read or write.
 */
export function DesktopProxyTrustRow({ t, useTrust, setMode, reload }: PropsLocale<'settings'> & InjectFace<ProxyTrustRowInjected>) {
  const { value, busy, error } = useTrust(snapshot => snapshot)
  const id = useId()
  return <div className={css.row} role="radiogroup" aria-labelledby={`${id}-title`} aria-describedby={`${id}-help`} aria-busy={busy}>
    <h3 id={`${id}-title`} className={css.title}>{t('proxyTrust.title')}</h3>
    <div id={`${id}-help`} className={css.detail}>{t('proxyTrust.description')}</div>
    <div className={css.choices}>
      {(['system', 'node', 'insecure'] as const).map(mode => <label key={mode} className={css.choice}>
        <input type="radio" name={id} value={mode} checked={value?.mode === mode}
          disabled={!value || error === 'read'} aria-disabled={busy || undefined}
          aria-describedby={mode === 'insecure' ? `${id}-warning` : undefined}
          onChange={() => { void setMode(mode) }} />
        {t(`proxyTrust.${mode}`)}
      </label>)}
      <div id={`${id}-warning`} className={css.warning}>{t('proxyTrust.warning')}</div>
    </div>
    {error && <div className={css.alert} role="alert">
      <span>{t(error === 'read' ? 'proxyTrust.readError' : 'proxyTrust.saveError')}</span>
      <Button size="sm" onClick={reload}>{t('proxyTrust.retry')}</Button>
    </div>}
  </div>
}
