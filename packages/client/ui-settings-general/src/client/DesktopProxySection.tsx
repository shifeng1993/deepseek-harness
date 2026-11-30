/** Desktop network settings page. */
import type { PropsLocale, PropsRenderSlots, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import css from './GeneralSection.module.css'

/**
 * @param props - Localized page title and the available Desktop proxy controls.
 * @returns The proxy routing and certificate settings.
 */
export function DesktopProxySection({ renderSlot, t }:
  PropsRuntime<'settings.section'> & PropsRenderSlots<'settings.proxy.item'> & PropsLocale<'settings'>) {
  return <div className={css.section}>
    <h2 className={css.title}>{t('proxy.nav')}</h2>
    <div className={css.card}>{renderSlot('settings.proxy.item', {})}</div>
  </div>
}
