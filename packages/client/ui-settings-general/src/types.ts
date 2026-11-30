/** Type-only Electron update declarations shared by the settings UI and Desktop compatibility checks. */

/** Classified failure copy selected by the Web locale without exposing raw updater diagnostics. */
export type DesktopUpdateFailureKind =
  | 'configuration'
  | 'check'
  | 'check-network'
  | 'download'
  | 'download-network'
  | 'download-space'
  | 'download-permission'
  | 'download-busy'
  | 'install'
  | 'install-network'
  | 'stop-failed'
  | 'tasks-changed'
  | 'tasks-unavailable'
  | 'fullscreen-timeout'

/** Public semantic preload fields consumed by the settings row. */
export interface DesktopUpdatePresentation {
  readonly phase: 'idle' | 'checking' | 'available' | 'downloading' | 'verifying' | 'installing' | 'ready' | 'error'
  readonly version?: string
  readonly percent?: number
  readonly failure?: DesktopUpdateFailureKind
  readonly configurationError?: DesktopChannelState['error']
}

/** Optional carrier API; it cannot select artifacts or authorize installation. */
export interface DesktopUpdateBridge {
  readonly channels?: DesktopChannelBridge
  status(): Promise<DesktopUpdatePresentation>
  open(): Promise<void>
  subscribe(listener: (state: DesktopUpdatePresentation) => void): () => void
}

/** Shared carrier status for the account row and collapsed sidebar badge. */
export interface DesktopUpdateView {
  readonly presentation?: DesktopUpdatePresentation
  readonly failed: boolean
  readonly opening: boolean
}

/** Shell-owned channel choices exposed through the isolated preload. */
export type DesktopUpdateChannel = 'nightly' | 'stable'

/** Current runtime selection and application status; failure never implies a successful switch. */
export interface DesktopChannelState {
  readonly channel: DesktopUpdateChannel | null
  readonly unlocked: boolean
  readonly changing: boolean
  readonly error?: 'read' | 'format' | 'channel' | 'cleanup'
}

/** Outcome of one UI action; failures are not global updater state. */
export type DesktopChannelChangeResult =
  | { readonly kind: 'applied' | 'unchanged'; readonly state: DesktopChannelState }
  | { readonly kind: 'failed'; readonly state: DesktopChannelState; readonly reason: 'save' | 'format' | 'permission' | 'apply' | 'uncertain' }

/** UI choices persist in the shell configuration, independently of Host settings. */
export interface DesktopChannelBridge {
  /** @returns Current shell selection and application status, without reading disk again. */
  get(): Promise<DesktopChannelState>
  /**
   * @param channel - Explicit user choice to persist and apply.
   * @returns The resulting selection or failure; it does not authorize installation.
   */
  set(channel: DesktopUpdateChannel): Promise<DesktopChannelChangeResult>
  /**
   * @param listener - Receives changes made from any Desktop window.
   * @returns Removes this window's subscription.
   */
  subscribe(listener: (state: DesktopChannelState) => void): () => void
}

/** How Desktop verifies TLS certificates on connections through a proxy. */
export interface DesktopProxyTrustState {
  readonly mode: 'system' | 'node' | 'insecure'
}

/** Desktop certificate preferences apply at the next launch. Storage failures reject. */
export interface DesktopProxyTrustBridge {
  /** @returns The saved mode, defaulting to operating system certificates on first use. */
  get(): Promise<DesktopProxyTrustState>
  /**
   * @param mode - Certificate verification mode for HTTPS proxies and proxied HTTPS destinations.
   * @returns The saved preference.
   */
  setMode(mode: DesktopProxyTrustState['mode']): Promise<DesktopProxyTrustState>
}

/** Desktop owner’s proxy preferences for future application launches. */
export interface DesktopProxySettings {
  readonly useSystemProxy: boolean
  readonly address: string
  readonly noProxy: string
}

/** Result of an attempted Desktop routing change, with the accepted disk values after a conflict. */
export type DesktopProxySaveResult = { kind: 'saved' | 'conflict'; settings: DesktopProxySettings } | { kind: 'invalid' }

/** Private main-frame settings operations. Proxy environment values are never returned to the UI. */
export interface DesktopProxySettingsBridge {
  /** @returns Locally saved preferences, with an empty address and PAC disabled on first use. */
  get(): Promise<DesktopProxySettings>
  /**
   * @param settings - New Desktop proxy preferences.
   * @param expected - Settings last read by this editor.
   * @returns The accepted settings, a conflicting edit, or a validation failure. Storage failures reject.
   */
  save(settings: DesktopProxySettings, expected: DesktopProxySettings): Promise<DesktopProxySaveResult>
}
