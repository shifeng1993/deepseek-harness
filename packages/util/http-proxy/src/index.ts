/**
 * Outbound HTTP proxy support for DeepSeek Harness.
 *
 * Installs outbound HTTP routing for Node and Undici fetch, provides independently owned
 * transports, and prepares environment overlays for spawned processes.
 *
 * @module @deepseek-ai/dsh-http-proxy
 */

export {
  clearedProxyEnv,
  createRouteDispatcher,
  installProxyFromEnvironment,
  proxyEnvironmentForChild,
  proxyRouteFor,
  resolveProxyRouteFor,
  type ResolvedProxyRoute,
  type DispatcherOptions,
  type ProxyInstallationOptions,
  type ProxyRoute,
} from './install.ts'
export { parseProxyCaEndpoint, parseProxyCaPem, type ProxyCa, type ProxyCertificateMode } from './proxy-ca.ts'
export { resolveProxyPolicy } from './policy.ts'
export type { ProxyCandidate, SystemProxyResolver } from './system-proxy.ts'
