/** One window's confirmed Desktop routing settings and current read or save operation. */
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { DesktopProxySettings, DesktopProxySettingsBridge } from '../types.ts'

/** The shell's confirmed values and status of the most recent operation. */
export interface DesktopProxyView {
  status: 'loading' | 'ready' | 'readingFailed' | 'saving' | 'saved' | 'invalid' | 'conflict' | 'saveFailed'
  settings?: DesktopProxySettings
}

/** Owns reads and compare-and-save calls for the active Desktop product frame. */
export class DesktopProxySource {
  /** Latest disk-confirmed settings and operation result for the General settings row. */
  readonly store = createSnapshotStore<DesktopProxyView>({ status: 'loading' })
  private live = true
  private isLive(): boolean { return this.live }

  /** @param bridge - Origin-scoped private shell operations. */
  constructor(private readonly bridge: DesktopProxySettingsBridge) { void this.read() }

  /** Retry reading after a storage or IPC failure. */
  retry(): void {
    if (this.live && ['readingFailed', 'saveFailed'].includes(this.store.getSnapshot().status)) void this.read()
  }

  private async read(): Promise<void> {
    this.store.set({ status: 'loading' })
    try {
      const settings = await this.bridge.get()
      if (this.live) this.store.set({ status: 'ready', settings })
    } catch (_error) {
      // The settings row reports the read failure without displaying IPC diagnostics.
      if (this.live) this.store.set({ status: 'readingFailed' })
    }
  }

  /**
   * Persist the edit only while its disk baseline is current.
   * @param value - Editor's changed preferences.
   * @param expected - Baseline the editor used when it started editing.
   * @returns Whether the editor should replace its draft with the confirmed disk values.
   */
  async save(value: DesktopProxySettings, expected: DesktopProxySettings): Promise<boolean> {
    const previous = this.store.getSnapshot()
    if (!this.isLive() || previous.settings === undefined || previous.status === 'saving') return false
    this.store.set({ status: 'saving', settings: previous.settings })
    try {
      const result = await this.bridge.save(value, expected)
      if (!this.live) return false
      if (result.kind === 'invalid') {
        this.store.set({ status: 'invalid', settings: previous.settings })
        return false
      }
      this.store.set({ status: result.kind, settings: result.settings })
      return true
    } catch (_error) {
      // Reload reconciles an IPC failure whose storage outcome is unknown.
      if (this.live) this.store.set({ status: 'saveFailed', settings: previous.settings })
      return false
    }
  }

  /** Ignore replies after this window releases its settings registration. */
  dispose(): void { this.live = false }
}
