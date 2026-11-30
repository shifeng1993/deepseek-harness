/** The saved Desktop proxy certificate mode and its read or write status. */
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { DesktopProxyTrustBridge, DesktopProxyTrustState } from '../types.ts'

interface TrustSnapshot {
  value?: DesktopProxyTrustState
  busy: boolean
  error?: 'read' | 'save'
}

/** Shares the saved preference across Settings mounts and serializes local writes. */
export class DesktopProxyTrustSource {
  /** Latest confirmed preference and the status of its native operation. */
  readonly store = createSnapshotStore<TrustSnapshot>({ busy: false })
  private revision = 0

  /** @param bridge - Trusted product window's native certificate controls. */
  constructor(private readonly bridge: DesktopProxyTrustBridge) {}

  /**
   * Reload the preference when a product window regains focus.
   * @returns After the read settles. A newer read or write supersedes this result.
   */
  async refresh(): Promise<void> {
    if (this.store.getSnapshot().busy) return
    const revision = ++this.revision
    try {
      const value = await this.bridge.get()
      if (revision === this.revision) this.store.set({ value, busy: false })
    } catch (_error) {
      // Native errors can include filesystem details.
      if (revision === this.revision) this.store.set({ ...this.store.getSnapshot(), busy: false, error: 'read' })
    }
  }

  /**
   * Save the preference, retaining the last confirmed value on failure.
   * @param mode - Certificate verification mode for HTTPS proxies and proxied HTTPS destinations.
   * @returns After the native write settles, or immediately when edits are unavailable.
   */
  async setMode(mode: DesktopProxyTrustState['mode']): Promise<void> {
    const previous = this.store.getSnapshot()
    if (previous.busy || previous.value === undefined || previous.error === 'read') return
    ++this.revision
    this.store.set({ value: previous.value, busy: true })
    try {
      const value = await this.bridge.setMode(mode)
      this.store.set({ value, busy: false })
    } catch (_error) {
      // Leave the last confirmed value visible and report the failed operation.
      this.store.set({ value: previous.value, busy: false, error: 'save' })
    }
  }
}
