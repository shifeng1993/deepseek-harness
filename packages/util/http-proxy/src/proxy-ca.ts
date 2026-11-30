/** Certificate authorities for TLS to a proxy and to the HTTPS destination inside its tunnel. */

import type { ProxyAgent } from 'undici'

/** Verification of TLS to a selected proxy and to destinations reached through its CONNECT tunnels. */
export type ProxyCertificateMode = 'system' | 'node' | 'insecure'

/** Additional CA certificates for HTTPS destinations reached through one proxy endpoint. */
export interface ProxyCa {
  /** HTTP(S) proxy URL. Matching uses its origin: scheme, normalized host and effective port. */
  readonly endpoint: URL
  /** Include system roots for this endpoint when no installation mode is specified. */
  readonly system?: boolean
  /** Validated CA certificates in PEM format. */
  readonly certificates: readonly string[]
}

interface ProxyTls {
  readonly ca?: string[]
  readonly rejectUnauthorized?: boolean
}

/** TLS options shared by selected proxies, with optional destination roots for one endpoint. */
export interface ResolvedProxyCa {
  readonly proxyTls: ProxyTls | undefined
  readonly pinned?: { origin: string; requestTls: ProxyTls }
}

/**
 * Snapshot Node's effective CA list for a proxy connector.
 * @param includeSystem - whether to append roots from the operating system's CA store.
 * @returns the complete TLS CA list, including Node's configured defaults.
 */
async function resolveProxyTlsRoots(includeSystem: boolean): Promise<string[]> {
  const { getCACertificates } = await import('node:tls')
  const defaults = getCACertificates('default')
  return includeSystem ? [...new Set([...defaults, ...getCACertificates('system')])] : defaults
}

/**
 * Resolve the TLS options shared by both proxy handshakes at installation.
 * @param mode - certificate mode selected by the launcher. Omission preserves Node's TLS settings.
 * @returns connector options for proxied TLS, or undefined to use Node's defaults.
 */
export async function resolveProxyTls(mode: ProxyCertificateMode | undefined): Promise<ProxyTls | undefined> {
  if (mode === undefined) return undefined
  if (mode === 'system') return { rejectUnauthorized: true, ca: await resolveProxyTlsRoots(true) }
  return { rejectUnauthorized: mode !== 'insecure' }
}

/**
 * Add endpoint-specific destination roots when the installation verifies proxied TLS.
 * @param config - validated certificates scoped to a proxy origin.
 * @param proxyTls - TLS options shared by all selected proxies.
 * @returns trust for both TLS handshakes, with the additional certificates confined to the matching tunnel.
 */
export async function resolveProxyCa(config: ProxyCa | undefined, proxyTls: ProxyTls | undefined): Promise<ResolvedProxyCa> {
  if (config === undefined || proxyTls?.rejectUnauthorized === false) return { proxyTls }
  const origin = config.endpoint.origin
  const certificates = [...config.certificates]
  const roots = proxyTls?.ca ?? await resolveProxyTlsRoots(proxyTls === undefined && config.system === true)
  return { proxyTls, pinned: { origin, requestTls: { ...proxyTls, ca: [...new Set([...roots, ...certificates])] } } }
}

/**
 * Select trust for the TLS connection to the proxy and the destination TLS handshake after CONNECT.
 * @param proxy - the selected proxy URL, which may carry credentials.
 * @param config - the dispatcher installation's resolved trust.
 * @returns TLS options for the selected proxy agent.
 */
export function proxyTlsOptions(
  proxy: string, config: ResolvedProxyCa | undefined,
): Pick<ProxyAgent.Options, 'proxyTls' | 'requestTls'> {
  const proxyTls = config?.proxyTls
  const pinned = config?.pinned
  const requestTls = pinned !== undefined && new URL(proxy).origin === pinned.origin ? pinned.requestTls : proxyTls
  return { ...(proxyTls && { proxyTls }), ...(requestTls && { requestTls }) }
}

/**
 * Parse the credential-free HTTP(S) origin allowed to receive additional trust.
 * @param address - user-entered proxy origin.
 * @returns the normalized origin, or null for malformed input, credentials, paths, queries or fragments.
 */
export function parseProxyCaEndpoint(address: string): URL | null {
  const trimmed = address.trim()
  return /^https?:\/\/[^/?#@\\\s]+\/?$/iu.test(trimmed) ? URL.parse(trimmed) : null
}

/**
 * Parse every PEM block and require the X.509 CA basic constraint on each certificate.
 * @param content - complete file contents.
 * @returns normalized PEM certificates, or null when any content fails validation.
 */
export async function parseProxyCaPem(content: string): Promise<string[] | null> {
  const { X509Certificate } = await import('node:crypto')
  const blocks = content.trim().split(/(?<=-----END CERTIFICATE-----)\s*(?=-----BEGIN CERTIFICATE-----)/u)
  const certificates: string[] = []
  for (const block of blocks) {
    if (!/^-----BEGIN CERTIFICATE-----\r?\n[\sA-Za-z0-9+/=]+\r?\n-----END CERTIFICATE-----$/u.test(block)) return null
    let certificate: import('node:crypto').X509Certificate
    try { certificate = new X509Certificate(block) } catch (_invalidCertificate) { return null }
    if (!certificate.ca) return null
    certificates.push(certificate.toString())
  }
  return certificates
}
