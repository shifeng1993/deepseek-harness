/**
 * Proxy installation: the transport half of this package. It owns undici's global dispatcher and the
 * process-wide record of which policy is active.
 *
 * `undici` is imported dynamically so the pure {@link ProxyPolicy} half stays loadable where no Node
 * transport exists, matching how `dsh-web-fetch-http` defers its own transport import.
 * @module @deepseek-ai/dsh-http-proxy/install
 */

import { HarnessError } from '@deepseek-ai/dsh-error'
import type { Dispatcher, Pool, ProxyAgent } from 'undici'
import {
  proxyTlsOptions, resolveProxyCa, resolveProxyTls, type ProxyCa, type ProxyCertificateMode, type ResolvedProxyCa,
} from './proxy-ca.ts'
import type { ProxyCandidate, SystemProxyDispatcher, SystemProxyPolicy, SystemProxyResolver } from './system-proxy.ts'
import {
  hasProxyAddress,
  type DesktopProxyDefaults,
  withDesktopProxyDefaults,
  isSupportedProxyUrl,
  POLICY_ENV_NAMES,
  PROXY_ENV_NAMES,
  proxyBypassFromEnvironment,
  proxyForUrl,
  resolveProxyPolicy,
  type EnvLookup,
  type ProxyPolicy,
} from './policy.ts'


/** The active policy and the transport from the same installation. */
let active: {
  readonly policy: ProxyPolicy
  readonly dispatcher?: Dispatcher
  readonly system?: { policy: SystemProxyPolicy; dispatcher: SystemProxyDispatcher }
  readonly desktop: DesktopProxyDefaults | undefined
  readonly proxyCa: ResolvedProxyCa | undefined
} | undefined

/**
 * The proxy environment as the user exported it, or `undefined` when no policy is installed.
 *
 * Owned by the OUTERMOST install: one layered over the launcher's would otherwise record the outer
 * policy's published values as if the user had written them, and
 * hand every child a normalization the user never asked for.
 *
 * {@link proxyEnvironmentForChild} keeps a value the user set rather than the one this process resolved from
 * it, so a SOCKS proxy `curl` can use is not replaced by an HTTP proxy named for another scheme.
 */
let inheritedProxyEnv: Readonly<Record<string, string | undefined>> | undefined

/**
 * Ordered candidates and the borrowed transport that dispatches the resolved request.
 * The caller leaves transport disposal to the installation.
 */
export interface ResolvedProxyRoute {
  readonly candidates: readonly ProxyCandidate[]
  readonly dispatcher: Dispatcher
}

/** Optional dispatcher transport choices shared by global installation and per-request construction. */
export interface DispatcherOptions {
  /**
   * Whether the dispatcher may negotiate HTTP/2. Unset keeps undici's own default; pass `false`
   * for a caller that cannot tolerate an idle h2 session's informational `UND_ERR_INFO` error.
   */
  readonly allowH2?: boolean
  /** Additional CAs for destination TLS through one selected proxy endpoint. */
  readonly proxyCa?: ProxyCa | undefined
  /** System lookup used only when the environment supplies no proxy address. */
  readonly systemProxyResolver?: SystemProxyResolver
  /** Trusted Desktop defaults. Explicit environment addresses own both schemes. */
  readonly desktopProxy?: DesktopProxyDefaults
}

/** Launch-time trust choices inherited by caller-owned routed dispatchers. */
export interface ProxyInstallationOptions extends DispatcherOptions {
  /** Verification and CA selection for TLS to the proxy and tunneled destinations. Omit to inherit Node's TLS settings. */
  readonly proxyCertificateMode?: ProxyCertificateMode | undefined
}

/**
 * Translate the optional policy into undici's Agent option, preserving its own default when unset.
 * @param options - dispatcher choices.
 * @returns the allowH2 fragment to spread into every Agent and ProxyAgent.
 */
function h2Options(options: DispatcherOptions): { readonly allowH2?: boolean } {
  return options.allowH2 === undefined ? {} : { allowH2: options.allowH2 }
}

/**
 * Resolve the ordered candidates for this URL and a borrowed dispatcher.
 *
 * A system result binds the first dispatch to this URL. Later dispatches, including redirects,
 * use ordinary routing. Send through the returned dispatcher to reuse the lookup. Do not close it.
 *
 * @param url - the exact request URL.
 * @param signal - optional cancellation for the lookup.
 * @returns the candidates and the transport that can use them.
 */
export async function resolveProxyRouteFor(url: URL, signal?: AbortSignal): Promise<ResolvedProxyRoute> {
  const { getGlobalDispatcher } = await import('undici')
  signal?.throwIfAborted()
  const transport = active
  if (transport?.system !== undefined) return await transport.system.dispatcher.routeFor(url, signal)
  const proxy = transport === undefined ? undefined : proxyForUrl(transport.policy, url)
  const dispatcher = transport?.dispatcher ?? getGlobalDispatcher()
  return { candidates: proxy === undefined ? [{ kind: 'direct' }] : [{ kind: 'proxy', proxy }], dispatcher }
}

/** Static routing decision with the installed dispatcher when the URL is proxied. */
export type ProxyRoute =
  | { readonly proxied: true; readonly proxy: string; readonly dispatcher: Dispatcher }
  | { readonly proxied: false }

/**
 * Inspect an environment or manually configured route synchronously.
 * @param url - Request URL.
 * @returns Direct or the selected proxy and its borrowed transport.
 * @throws When Desktop system routing is active. Use resolveProxyRouteFor for request-time selection.
 */
export function proxyRouteFor(url: URL): ProxyRoute {
  if (active?.system !== undefined) {
    throw new HarnessError('System routing requires await resolveProxyRouteFor(url)', 'HTTP_PROXY_ASYNC_ROUTE_REQUIRED')
  }
  const proxy = active === undefined ? undefined : proxyForUrl(active.policy, url)
  if (proxy === undefined || active?.dispatcher === undefined) return { proxied: false }
  return { proxied: true, proxy, dispatcher: active.dispatcher }
}

function selectSystemPolicy(env: EnvLookup, options: DispatcherOptions): SystemProxyPolicy | undefined {
  if (hasProxyAddress(env)) return undefined
  if (options.systemProxyResolver !== undefined) {
    return { resolver: options.systemProxyResolver, noProxy: proxyBypassFromEnvironment(env) }
  }
  return undefined
}

function prepareProxyAgent(
  ProxyAgent: typeof import('undici').ProxyAgent,
  proxy: string,
  options: Omit<ProxyAgent.Options, 'uri'>,
  proxyCa: ResolvedProxyCa | undefined,
): Dispatcher {
  return new ProxyAgent({ ...options, uri: proxy, ...proxyTlsOptions(proxy, proxyCa) })
}

async function createSystemDispatcher(
  policy: SystemProxyPolicy, options: DispatcherOptions, proxyCa: ResolvedProxyCa | undefined,
): Promise<SystemProxyDispatcher> {
  const { SystemProxyDispatcher } = await import('./system-proxy.ts')
  const { ProxyAgent } = await import('undici')
  return new SystemProxyDispatcher(policy, (proxy, next) => prepareProxyAgent(ProxyAgent, proxy, next, proxyCa), h2Options(options))
}

/**
 * Publish a policy through the proxy environment variables, which is how the consumers that read an
 * environment rather than a policy object — `node:http`'s `proxyEnv` and every spawned child — see
 * the one resolved answer, including the `ALL_PROXY` fallback and the merged loopback bypass that
 * neither derives on its own. The global dispatcher does not read these; it routes by the policy.
 *
 * @param policy - the policy to publish.
 * @returns a function restoring every name this call changed.
 */
function applyPolicyEnv(policy: ProxyPolicy): () => void {
  const previousInherited = inheritedProxyEnv
  inheritedProxyEnv = previousInherited ?? snapshotProxyEnv()
  const published: Record<string, string | undefined> = {}
  for (const [field, names] of Object.entries(POLICY_ENV_NAMES)) {
    const value = policy[field as keyof typeof POLICY_ENV_NAMES]
    for (const name of names) published[name] = value
  }
  const restore = writeProxyEnv(published)
  return () => {
    restore()
    inheritedProxyEnv = previousInherited
  }
}

/**
 * Read every proxy name this package publishes, as `process.env` holds it now.
 *
 * @returns one entry per name in {@link POLICY_ENV_NAMES}; `undefined` marks an absent name.
 */
function snapshotProxyEnv(): Record<string, string | undefined> {
  const snapshot: Record<string, string | undefined> = {}
  for (const names of Object.values(POLICY_ENV_NAMES)) {
    for (const name of names) snapshot[name] = process.env[name]
  }
  return snapshot
}

/**
 * Set every proxy name to the value `values` holds for it, removing a name whose value is `undefined`.
 *
 * @param values - the value each name in {@link POLICY_ENV_NAMES} should hold.
 * @returns a function restoring every name to what it held before this call.
 */
function writeProxyEnv(values: Readonly<Record<string, string | undefined>>): () => void {
  // Snapshot EVERY name before writing any of them. Windows folds environment names case-insensitively,
  // so reading the uppercase spelling after writing the lowercase one would read back the value just
  // written and restore the policy instead of the user's environment.
  const previous = snapshotProxyEnv()
  for (const name of Object.keys(previous)) {
    const value = values[name]
    if (value === undefined) Reflect.deleteProperty(process.env, name)
    else process.env[name] = value
  }
  return () => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) Reflect.deleteProperty(process.env, name)
      else process.env[name] = value
    }
  }
}

/**
 * Build the global dispatcher for one policy.
 *
 * Routing runs through {@link proxyForUrl} per origin, so `fetch` and every caller that asks where a
 * URL goes read the same answer from the same matcher. undici's `EnvHttpProxyAgent` cannot express
 * this policy: with no `HTTPS_PROXY` present it reuses the HTTP proxy for `https:`, which would
 * tunnel a scheme this package deliberately keeps direct after refusing the SOCKS or malformed URL
 * the user named for it — the route and the diagnostic would then disagree.
 *
 * @param policy - the policy to route by; it must proxy at least one scheme.
 * @param options - optional HTTP/2 override.
 * @param proxyCa - resolved CA selection for this dispatcher.
 * @returns the dispatcher to install, owning every per-origin agent its factory created.
 */
async function createPolicyDispatcher(
  policy: ProxyPolicy, options: DispatcherOptions, proxyCa: ResolvedProxyCa | undefined,
): Promise<Dispatcher> {
  const { Agent, Pool, ProxyAgent } = await import('undici')
  // The HTTP/2 choice is the caller's: undici enables it by default, and a caller that cannot
  // tolerate an idle h2 session's informational `UND_ERR_INFO` error passes `allowH2: false`
  // instead of changing the process-wide default for every other outbound request.
  const h2 = h2Options(options)
  return new Agent({
    ...h2,
    factory(origin, passedOptions) {
      // undici declares this parameter as `Object`, discarding the pool options it actually passes.
      const passed = passedOptions as Pool.Options
      const proxy = proxyForUrl(policy, new URL(origin.toString()))
      if (proxy !== undefined) return prepareProxyAgent(ProxyAgent, proxy, { ...passed, ...h2 }, proxyCa)
      // What undici's own default factory builds for these options, which `factory` replaces
      // wholesale. It reaches for a bare `Client` only at `connections: 1`, an option this
      // dispatcher never carries: it is constructed with undici's defaults.
      return new Pool(origin, { ...passed, ...h2 })
    },
  })
}

/**
 * Route this process's outbound HTTP through `policy`.
 *
 * Installing replaces undici's global dispatcher, which is what Node's built-in `fetch` resolves, so
 * callers that use that transport need no per-request configuration. A system policy supplies
 * request-time routing without publishing proxy addresses to the environment.
 *
 * A worker thread has its own `globalThis` and so its own dispatcher; installing here does not
 * reach it. No worker installs one today: both this repository ships — the workflow engine and the
 * PTC runtime — evaluate model-authored scripts, which must not receive a proxy URL that may carry
 * credentials. A worker that needs the policy has to be handed one explicitly and install it itself.
 *
 * @param policy - the resolved policy to install.
 * @param options - dispatcher transport choices.
 * @param systemPolicy - request-time routing source, when selected.
 * @param proxyCa - resolved CA selection for this installation.
 * @returns a disposer restoring the previous dispatcher, policy, and environment, then closing the owned transport.
 */
async function installGlobalProxy(
  policy: ProxyPolicy,
  options: DispatcherOptions,
  systemPolicy: SystemProxyPolicy | undefined,
  proxyCa: ResolvedProxyCa | undefined,
): Promise<() => Promise<void>> {
  if (systemPolicy !== undefined) {
    const dispatcher = await createSystemDispatcher(systemPolicy, options, proxyCa)
    const { getGlobalDispatcher, setGlobalDispatcher } = await import('undici')
    const previous = active
    const previousDispatcher = getGlobalDispatcher()
    const restoreEnv = inheritedProxyEnv === undefined ? undefined : writeProxyEnv(inheritedProxyEnv)
    setGlobalDispatcher(dispatcher)
    active = { policy, desktop: options.desktopProxy, dispatcher, system: { policy: systemPolicy, dispatcher }, proxyCa }
    return async () => {
      setGlobalDispatcher(previousDispatcher)
      active = previous
      restoreEnv?.()
      await dispatcher.close()
    }
  }
  if (policy.source === 'none') {
    // An unconfigured first installation leaves Undici's existing dispatcher in place.
    if (active === undefined) {
      active = { policy, desktop: options.desktopProxy, proxyCa }
      return () => {
        active = undefined
        return Promise.resolve()
      }
    }
    // A direct installation over an earlier policy replaces its dispatcher and restores the user's proxy environment.
    const undici = await import('undici')
    const direct = new undici.Agent(h2Options(options))
    const previous = active
    const previousDispatcher = undici.getGlobalDispatcher()
    const restoreEnv = inheritedProxyEnv === undefined ? undefined : writeProxyEnv(inheritedProxyEnv)
    undici.setGlobalDispatcher(direct)
    active = { policy, desktop: options.desktopProxy, dispatcher: direct, proxyCa }
    return async () => {
      undici.setGlobalDispatcher(previousDispatcher)
      active = previous
      restoreEnv?.()
      await direct.close()
    }
  }
  const { getGlobalDispatcher, setGlobalDispatcher } = await import('undici')
  const agent = await createPolicyDispatcher(policy, options, proxyCa)
  const previous = active
  const previousDispatcher = getGlobalDispatcher()
  const restoreEnv = applyPolicyEnv(policy)
  setGlobalDispatcher(agent)
  active = { policy, desktop: options.desktopProxy, dispatcher: agent, proxyCa }
  return async () => {
    setGlobalDispatcher(previousDispatcher)
    active = previous
    restoreEnv()
    await agent.close()
  }
}




/**
 * The proxy environment a spawned child needs.
 *
 * A child inherits the parent environment, which this process rewrote to its own resolved policy.
 * Handing that normalization straight through would replace values the user set for other tools, so
 * each proxy name the user exported is restored to what they wrote: a SOCKS proxy `curl` uses is
 * not swapped for the HTTP one this package fell back to for that scheme.
 *
 * A scheme the user named in neither casing carries the resolved value instead of being removed.
 * Without that the child's routing silently diverges from its parent's: `NODE_USE_ENV_PROXY` does
 * not read `ALL_PROXY`, so a child of a parent that resolved its proxy from that name would connect
 * directly while the parent proxies.
 *
 * The bypass list is always the resolved one. It only ever adds the loopback entries to what
 * the user wrote, so nothing is lost, and the child stops sending its own localhost traffic to a
 * proxy that cannot route it.
 *
 * The flag reaches only Node 22.21+ and 24+; an older runtime keeps that child direct. Such a child
 * also matches bypass entries with Node's own `NO_PROXY` rules, which differ from this package's in
 * their separators and IPv4-range support. Non-Node children (curl, git, pnpm) ignore the flag and
 * read the variables themselves.
 *
 * The flag is withheld when a proxy value the child receives is one this package refused. Node
 * parses `HTTP_PROXY` and `HTTPS_PROXY` under that flag before running the program, and exits on a
 * scheme other than `http:` or `https:` — so a SOCKS value kept for `curl` would stop every Node
 * child from starting. Without the flag such a child connects directly, as this process already
 * reported for that scheme, and `curl` still reads the value it was kept for.
 *
 * A worker thread is deliberately NOT served here — see the workflow engine, which runs
 * model-authored scripts and must not receive a proxy URL that may carry credentials.
 *
 * @returns names to apply to the child environment, where `undefined` means remove, or an empty
 *   object when no proxy is active.
 */
export function proxyEnvironmentForChild(): Readonly<Record<string, string | undefined>> {
  const policy = active?.policy
  const inherited = inheritedProxyEnv
  if (policy === undefined || policy.source === 'none' || inherited === undefined) return {}
  const overlay: Record<string, string | undefined> = { NODE_USE_ENV_PROXY: '1' }
  for (const [field, names] of Object.entries(POLICY_ENV_NAMES)) {
    const resolved = policy[field as keyof typeof POLICY_ENV_NAMES]
    // Naming a scheme in either casing claims that scheme: the child then gets exactly what the
    // user wrote, in the casing they wrote it, rather than a value derived for this process.
    const named = field !== 'noProxy' && names.some(name => inherited[name] !== undefined)
    for (const name of names) overlay[name] = named ? inherited[name] : resolved
  }
  const parsedByNode = [...POLICY_ENV_NAMES.httpProxy, ...POLICY_ENV_NAMES.httpsProxy]
  if (parsedByNode.some(name => overlay[name] !== undefined && !isSupportedProxyUrl(overlay[name]))) {
    delete overlay.NODE_USE_ENV_PROXY
  }
  return overlay
}

/**
 * Resolve this process's proxy policy from `env` and install it.
 *
 * Resolution, reporting, and installation are one operation because no caller needs them apart: the
 * launcher does all three in sequence before the first plugin mounts, and a policy resolved but not
 * installed routes nothing.
 *
 * A value the environment supplies but this package cannot use is reported and skipped rather than
 * thrown: the variable may have been exported for another tool, and a proxy the harness cannot use
 * must not stop the agent from starting.
 *
 * @param env - the launch environment, whose own layering already prefers real variables over `.env` files.
 * @param report - receives one message per rejected value, in the order the values were considered.
 * @param options - transport overrides and the optional system resolver for an environment without a proxy address.
 * @returns a disposer restoring the previous dispatcher, policy, and environment.
 */
export async function installProxyFromEnvironment(
  env: EnvLookup,
  report: (message: string) => void,
  options: ProxyInstallationOptions = {},
): Promise<() => Promise<void>> {
  const effective = withDesktopProxyDefaults(env, options.desktopProxy)
  const { policy, diagnostics } = resolveProxyPolicy(effective)
  for (const diagnostic of diagnostics) report(diagnostic.message)
  const systemPolicy = selectSystemPolicy(effective, options)
  const proxyTls = await resolveProxyTls(options.proxyCertificateMode)
  const proxyCa = await resolveProxyCa(options.proxyCa, proxyTls)
  return await installGlobalProxy(policy, options, systemPolicy, proxyCa)
}

/**
 * Build a dispatcher for callers that need their own transport choices without replacing the
 * process-wide dispatcher. An explicit environment address selects the environment policy.
 * Otherwise, the caller can supply a system lookup or reuse the installed system policy.
 *
 * This dispatcher inherits the installation's proxy certificate mode. A caller can replace the CA bundle for one proxy.
 * The caller owns the dispatcher and closes it once its last request finishes; one dispatcher
 * shared across a caller's requests keeps its connection pools.
 *
 * @param env - the launch environment the policy resolves from.
 * @param options - optional dispatcher overrides; `allowH2: false` pins the transport to HTTP/1.1.
 * @returns a dispatcher the caller closes.
 */
export async function createRouteDispatcher(
  env: EnvLookup,
  options: DispatcherOptions = {},
): Promise<Dispatcher> {
  const effective = withDesktopProxyDefaults(env, options.desktopProxy ?? active?.desktop)
  const current = active
  const system = selectSystemPolicy(effective, options) ?? (hasProxyAddress(effective) ? undefined : current?.system?.policy)
  const { policy } = resolveProxyPolicy(effective)
  if (system === undefined && policy.source === 'none') {
    const { Agent } = await import('undici')
    return new Agent(h2Options(options))
  }
  const proxyCa = options.proxyCa === undefined ? current?.proxyCa : await resolveProxyCa(options.proxyCa, current?.proxyCa?.proxyTls)
  return system === undefined
    ? await createPolicyDispatcher(policy, options, proxyCa)
    : await createSystemDispatcher(system, options, proxyCa)
}

/**
 * The environment overlay that removes every proxy name from a spawned child.
 *
 * A harness that replays a recorded session must reach its own fixture server, not the proxy a
 * developer or a CI runner exported; `undefined` is how a spawn removes a name it inherits.
 *
 * @returns one entry per proxy name, each `undefined`.
 */
export function clearedProxyEnv(): Record<string, undefined> {
  return Object.fromEntries(PROXY_ENV_NAMES.map(name => [name, undefined]))
}
