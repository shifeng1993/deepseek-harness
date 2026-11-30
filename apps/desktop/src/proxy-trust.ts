/** Shell preference for certificate verification on proxied requests. */
import type { DesktopProxyTrustState } from '@deepseek-ai/dsh-client-ui-settings-general/types'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { proxyCertificateModeSchema, type DesktopSettingsFile } from './settings-file.ts'

/** The application window supplied an unsupported certificate mode. */
class DesktopProxyTrustError extends HarnessError {
  constructor() { super('Invalid proxy certificate mode.', 'DESKTOP_PROXY_TRUST_INVALID') }
}

/** A missing preference enables system certificates. Unreadable or invalid preferences reject the read. */
export class DesktopProxyTrust {
  /** @param file - Shared settings in Electron userData. */
  constructor(private readonly file: DesktopSettingsFile) {}

  /** @returns The preference used by settings and the next Desktop launch. */
  async get(): Promise<DesktopProxyTrustState> {
    const result = await this.file.read()
    if (result.kind === 'error') throw result.error
    if (result.kind === 'missing' || result.fields.proxyTrust.kind === 'absent') return { mode: 'system' }
    if (result.fields.proxyTrust.kind === 'invalid') throw result.fields.proxyTrust.error
    return result.fields.proxyTrust.value
  }

  /**
   * @param mode - Certificate mode received through renderer IPC.
   * @returns The preference committed for the next launch.
   */
  async setMode(mode: unknown): Promise<DesktopProxyTrustState> {
    const result = proxyCertificateModeSchema.safeParse(mode)
    if (!result.success) throw new DesktopProxyTrustError()
    const preference = { mode: result.data }
    await this.file.saveProxyTrust(preference)
    return preference
  }
}
