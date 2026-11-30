/** Validation and defaults for proxy preferences owned by the Desktop application. */
import { readFile, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import type { DesktopProxySaveResult, DesktopProxySettings } from '@deepseek-ai/dsh-client-ui-settings-general/types'
import { z } from 'zod'

const ADDRESS = z.string().max(2048).trim().transform((value, ctx) => {
  if (value === '') return ''
  const url = URL.parse(value)
  if (url !== null && (url.protocol === 'http:' || url.protocol === 'https:') && url.pathname === '/'
    && /^https?:\/\//iu.test(value) && url.username === '' && url.password === '' && !/[@?#\\\s]/u.test(value)) return url.origin
  ctx.addIssue({ code: 'custom', message: 'Invalid proxy origin' })
  return z.NEVER
})
const preferences = z.object({
  useSystemProxy: z.boolean(),
  address: ADDRESS,
  noProxy: z.string().max(8192).trim().regex(/^[^@/?#\\\p{Cc}]*$/u),
})

/** @param value - Untrusted IPC or file data. @returns Preferences with a credential-free origin, or undefined on invalid input. */
export function parseDesktopProxySettings(value: unknown): DesktopProxySettings | undefined {
  const result = preferences.safeParse(value)
  return result.success ? result.data : undefined
}

/** Atomic routing preferences owned by this Electron userData directory. */
export class DesktopProxySettingsFile {
  private readonly path: string

  /** @param userData - Electron userData directory, independent of the active project. */
  constructor(userData: string) { this.path = join(userData, 'desktop', 'proxy.json') }

  /** @returns The saved settings, with system lookup disabled when no file exists. Unreadable or invalid settings stop Host startup. */
  async read(): Promise<DesktopProxySettings> {
    let raw: string
    try { raw = await readFile(this.path, 'utf8') } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { useSystemProxy: false, address: '', noProxy: '' }
      throw new Error(`Desktop could not read proxy settings. Check permissions on ${this.path} and restart.`)
    }
    let value: unknown
    try { value = JSON.parse(raw) } catch (_syntaxError) {
      // A JSON parser diagnostic may contain the contents of the file.
      value = undefined
    }
    const parsed = parseDesktopProxySettings(value)
    if (parsed === undefined) throw new Error(`Invalid Desktop proxy settings. Correct or remove ${this.path} and restart.`)
    return parsed
  }

  /**
   * @param settings - Desired validated preferences.
   * @param expected - Last preferences seen by the editor.
   * @returns The accepted values or a newer edit that prevented replacement.
   */
  async save(settings: DesktopProxySettings, expected: DesktopProxySettings): Promise<DesktopProxySaveResult> {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 })
    return await withFileLock(this.path, async () => {
      const current = await this.read()
      if (!isDeepStrictEqual(current, expected)) return { kind: 'conflict', settings: current }
      await writeFileAtomic(this.path, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 })
      return { kind: 'saved', settings }
    })
  }
}
