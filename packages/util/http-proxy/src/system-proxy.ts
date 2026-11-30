/** Request-time routing and transport ownership for a system proxy resolver supplied by the application. */
import { stringify } from 'node:querystring'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { Agent, Dispatcher, Dispatcher1Wrapper, Pool, type ProxyAgent } from 'undici'
import { bypassesProxy, isLoopbackHost } from './policy.ts'

/** Application-owned system lookup retained while a dispatcher is in use. */
export interface SystemProxyResolver {
  /**
   * Look up one request URL. Reject failed lookups, honor cancellation, and omit URL queries and
   * proxy credentials from diagnostics.
   * @param url - sanitized HTTP(S) URL, including the request path and query.
   * @param signal - cancellation for this lookup only.
   * @returns the platform's ordered Chromium-format proxy directives.
   */
  resolve(url: URL, signal?: AbortSignal): Promise<string>
}

/** One candidate in the order the installation permits it to be used. */
export type ProxyCandidate =
  | { readonly kind: 'direct' }
  | { readonly kind: 'proxy'; readonly proxy: string }
  | { readonly kind: 'unsupported'; readonly protocol: 'SOCKS' | 'SOCKS4' | 'SOCKS5' | 'QUIC' }

/** Read-only input shared by the installed dispatcher and caller-owned transports. */
export interface SystemProxyPolicy {
  readonly resolver: SystemProxyResolver
  readonly noProxy: string
}

type PrepareProxy = (proxy: string, options: Omit<ProxyAgent.Options, 'uri'>) => Dispatcher
type RouteOptions = Pick<ProxyAgent.Options, 'allowH2'>
type ProxyErrorCode =
  | 'HTTP_PROXY_LOOKUP_FAILED' | 'HTTP_PROXY_INVALID_RESULT' | 'HTTP_PROXY_UNSUPPORTED_PROTOCOL'
  | 'HTTP_PROXY_UNREACHABLE' | 'HTTP_PROXY_ROUTER_CLOSED' | 'HTTP_PROXY_ROUTER_BUSY' | 'HTTP_PROXY_ROUTE_MISMATCH'
  | 'HTTP_PROXY_REPLAY_BLOCKED'

class SystemProxyError extends HarnessError {
  constructor(code: ProxyErrorCode, message: string, cause?: unknown) {
    super(message, code, cause === undefined ? undefined : { cause })
  }
}

/** Marks only DNS and TCP failures observed by the connector to the selected proxy. */
class ProxyUnreachableError extends SystemProxyError {
  constructor(cause: Error) {
    super('HTTP_PROXY_UNREACHABLE', 'Could not resolve or connect to the system proxy', cause)
  }
}

const direct = Object.freeze({ kind: 'direct' } as const)
type Candidates = readonly [ProxyCandidate, ...ProxyCandidate[]]

const directCandidates = Object.freeze([direct] as const)

function invalidResult(): SystemProxyError {
  return new SystemProxyError('HTTP_PROXY_INVALID_RESULT', 'System proxy lookup returned an invalid directive')
}

function parseDirective(raw: string): ProxyCandidate {
  const match = /^([A-Z0-9]+)(?:\s+([^\s/@?#%\\]+))?$/.exec(raw.trim())
  if (match === null) throw invalidResult()
  const [, protocol, authority] = match
  if (protocol === 'DIRECT') {
    if (authority !== undefined) throw invalidResult()
    return direct
  }
  if (authority === undefined || authority.endsWith(':')) throw invalidResult()
  const scheme = protocol === 'HTTPS' ? 'https' : 'http'
  let proxy: URL
  try { proxy = new URL(`${scheme}://${authority}`) }
  catch (_error) { throw invalidResult() }
  switch (protocol) {
    case 'PROXY':
    case 'HTTPS':
      return Object.freeze({ kind: 'proxy', proxy: proxy.origin })
    case 'SOCKS':
    case 'SOCKS4':
    case 'SOCKS5':
    case 'QUIC':
      return Object.freeze({ kind: 'unsupported', protocol })
    default:
      throw invalidResult()
  }
}

function parseDirectives(directives: string): Candidates {
  if (directives.trim() === '') {
    throw new SystemProxyError('HTTP_PROXY_INVALID_RESULT', 'System proxy lookup returned no route')
  }
  const delimiter = directives.indexOf(';')
  if (delimiter < 0) return Object.freeze([parseDirective(directives)] as const)
  const first = parseDirective(directives.slice(0, delimiter))
  const remaining = directives.slice(delimiter + 1).split(';').map(parseDirective)
  return Object.freeze([first, ...remaining] as const)
}

function sanitizedUrl(url: URL): URL {
  const sanitized = new URL(url)
  if (sanitized.protocol !== 'http:' && sanitized.protocol !== 'https:') {
    throw new TypeError('System proxy routing requires an HTTP(S) URL')
  }
  sanitized.username = ''
  sanitized.password = ''
  sanitized.hash = ''
  return sanitized
}

function requestUrl(options: Dispatcher.DispatchOptions): URL {
  const origin = new URL(options.origin ?? '')
  const path = options.path
  const query = options.query && stringify(options.query)
  if (query && /[?#]/.test(path)) throw new TypeError('Cannot pass query parameters with an existing query or fragment')
  const request = path.startsWith('/') ? new URL(origin.origin + path + (query ? `?${query}` : ''))
    : path === '*' || options.method === 'CONNECT' ? origin
      : new URL(path + (query ? `?${query}` : ''))
  if (request.origin !== origin.origin) throw new TypeError('HTTP request target does not match its origin')
  return sanitizedUrl(request)
}

function dnsOrTcpFailure(error: Error): boolean {
  if (error instanceof AggregateError) {
    return error.errors.length > 0 && error.errors.every((item: unknown) => item instanceof Error && dnsOrTcpFailure(item))
  }
  const { code, syscall } = error as NodeJS.ErrnoException
  if (syscall === 'getaddrinfo') return code === 'ENOTFOUND' || code === 'EAI_AGAIN'
  return syscall === 'connect' && (
    code === 'ECONNREFUSED' || code === 'EADDRNOTAVAIL' || code === 'ENETUNREACH' || code === 'EHOSTUNREACH' || code === 'ETIMEDOUT'
  )
}

function firstHopPool(origin: string | URL, passed: object): Dispatcher {
  // Both ProxyAgent factories supply Pool options. Only these two call sites target the proxy.
  const options = passed as Pool.Options
  const { connect } = options
  /* v8 ignore next -- both Undici ProxyAgent hooks supply a connector function. */
  if (typeof connect !== 'function') throw new TypeError('System proxy transport requires a proxy connector')
  return new Pool(origin, {
    ...options,
    connect: (target, callback) => {
      connect(target, (error, socket) => {
        if (error) {
          // On an HTTP proxy socket the connector timeout covers only DNS and TCP. The same
          // timeout for an HTTPS proxy can also cover its TLS handshake.
          const tcpTimeout = target.protocol === 'http:' && (error as NodeJS.ErrnoException).code === 'UND_ERR_CONNECT_TIMEOUT'
          callback(tcpTimeout || dnsOrTcpFailure(error) ? new ProxyUnreachableError(error) : error, null)
        } else callback(null, socket)
      })
    },
  })
}

function repeatable(body: Dispatcher.DispatchOptions['body']): boolean {
  return body == null || typeof body === 'string' || body instanceof Uint8Array
}

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error('System proxy request failed', { cause: value })
}

function closedError(): SystemProxyError {
  return new SystemProxyError('HTTP_PROXY_ROUTER_CLOSED', 'System proxy dispatcher is closed')
}

type ShutdownCallback = (error?: Error) => void

function callbackOrPromise(task: Promise<void>, callback?: ShutdownCallback): Promise<void> | void {
  if (callback === undefined) return task
  void task.then(() => { callback() }, (error: unknown) => { callback(asError(error)) })
}

/** Maximum number of outstanding requests one async dispatcher admits before signaling drain. */
const REQUEST_LIMIT = 256

/**
 * Owns pools and the admission lifetime for one global or caller-owned dispatcher.
 * Pending lookups are cancelled when closing. Requests already admitted to a transport may finish.
 */
export class SystemProxyDispatcher extends Dispatcher {
  readonly #queries = new AbortController()
  readonly #direct: Agent
  readonly #pools = new Map<string, Dispatcher>()
  readonly #pending = new Set<RoutingRequest>()
  #drainingOrigin: URL | undefined
  #shutdown?: Promise<void>
  #destroying?: Promise<void>

  constructor(
    private readonly policy: SystemProxyPolicy,
    private readonly prepareProxy: PrepareProxy,
    private readonly options: RouteOptions,
  ) {
    super()
    this.#direct = new Agent(options)
  }

  /**
   * Resolve a borrowable transport bound to the first dispatch of the same URL.
   * @param url - exact HTTP(S) request target.
   * @param signal - cancellation for the lookup.
   * @returns routes in order and a dispatcher that reuses the decision for its first request.
   */
  async routeFor(url: URL, signal?: AbortSignal): Promise<{ candidates: readonly ProxyCandidate[]; dispatcher: Dispatcher }> {
    const target = sanitizedUrl(url)
    const candidates = await this.#lookup(target, signal)
    let unused = true
    const dispatcher = this.compose(next => (options, handler) => {
      if (!unused) return next(options, handler)
      try {
        if (requestUrl(options).href !== target.href) {
          throw new SystemProxyError('HTTP_PROXY_ROUTE_MISMATCH', 'Request does not match the resolved system proxy URL')
        }
      } catch (error: unknown) {
        return this.#reject(handler, error)
      }
      unused = false
      return this.#dispatch(options, handler, target, candidates)
    })
    return { candidates, dispatcher }
  }

  override dispatch(options: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler): boolean {
    let url: URL
    try { url = requestUrl(options) }
    catch (error: unknown) { return this.#reject(handler, error) }
    return this.#dispatch(options, handler, url)
  }

  override close(callback: ShutdownCallback): void
  override close(): Promise<void>
  override close(callback?: ShutdownCallback): Promise<void> | void {
    this.#shutdown ??= Promise.resolve().then(() => this.#close())
    this.#queries.abort(closedError())
    return callbackOrPromise(this.#shutdown, callback)
  }

  /**
   * @param error - reason delivered to active requests.
   * @param callback - notified after releasing the transports.
   */
  override destroy(error: Error | null, callback: ShutdownCallback): void
  override destroy(callback: ShutdownCallback): void
  /** @param error - reason delivered to active requests. */
  override destroy(error?: Error | null): Promise<void>
  override destroy(error?: Error | null | ShutdownCallback, callback?: ShutdownCallback): Promise<void> | void {
    const reason = error instanceof Error ? error : closedError()
    this.#destroying ??= Promise.resolve().then(() => this.#destroy(reason))
    this.#queries.abort(reason)
    return callbackOrPromise(this.#destroying, typeof error === 'function' ? error : callback)
  }

  async #close(): Promise<void> {
    await Promise.all([...this.#pending].map(request => request.settled))
    if (this.#destroying !== undefined) await this.#destroying
    else await Promise.all(this.#ownedPools().map(pool => pool.close()))
  }

  async #destroy(error: Error): Promise<void> {
    for (const request of this.#pending) request.abort(error)
    await Promise.all(this.#ownedPools().map(pool => pool.destroy(error)))
  }

  #ownedPools(): Dispatcher[] {
    const pools = [this.#direct, ...this.#pools.values()]
    this.#pools.clear()
    return pools
  }

  #reject(handler: Dispatcher.DispatchHandler, error: unknown): false {
    if (handler.onResponseError === undefined) throw error
    // Undici passes null when a dispatch fails before an individual request controller exists.
    Reflect.apply(handler.onResponseError.bind(handler), undefined, [null, asError(error)])
    return false
  }

  #dispatch(
    options: Dispatcher.DispatchOptions,
    handler: Dispatcher.DispatchHandler,
    url: URL,
    candidates?: Candidates,
  ): boolean {
    // Node callers passing a dispatcher directly can bypass Undici's global compatibility wrapper.
    if ('onConnect' in handler) {
      const delegate = new Dispatcher()
      delegate.dispatch = (request, next) => this.#dispatchRequest(request, next, url, candidates)
      return new Dispatcher1Wrapper(delegate).dispatch(options, handler)
    }
    return this.#dispatchRequest(options, handler, url, candidates)
  }

  #dispatchRequest(
    options: Dispatcher.DispatchOptions,
    handler: Dispatcher.DispatchHandler,
    url: URL,
    candidates?: Candidates,
  ): boolean {
    if (this.#queries.signal.aborted) return this.#reject(handler, this.#queries.signal.reason)
    if (this.#pending.size >= REQUEST_LIMIT) {
      return this.#reject(handler, new SystemProxyError('HTTP_PROXY_ROUTER_BUSY', 'Too many pending system proxy requests'))
    }
    const request = new RoutingRequest(handler, options, candidate => this.#transport(url, candidate))
    this.#pending.add(request)
    void request.settled.then(() => {
      this.#pending.delete(request)
      const origin = this.#drainingOrigin
      if (origin !== undefined && !this.#queries.signal.aborted) {
        this.#drainingOrigin = undefined
        this.emit('drain', origin)
      }
    })
    request.run(signal => candidates ?? this.#lookup(url, signal))
    if (this.#pending.size < REQUEST_LIMIT) return true
    this.#drainingOrigin = new URL(url.origin)
    return false
  }

  async #lookup(url: URL, signal?: AbortSignal): Promise<Candidates> {
    const lifetime = signal === undefined ? this.#queries.signal : AbortSignal.any([this.#queries.signal, signal])
    lifetime.throwIfAborted()
    if (isLoopbackHost(url.hostname) || bypassesProxy(this.policy.noProxy, url)) return directCandidates

    const { promise, reject } = Promise.withResolvers<never>()
    const onAbort = (): void => { reject(lifetime.reason) }
    lifetime.addEventListener('abort', onAbort, { once: true })
    let directives: string
    try {
      directives = await Promise.race([this.policy.resolver.resolve(url, lifetime), promise])
      lifetime.throwIfAborted()
    } catch (error: unknown) {
      lifetime.throwIfAborted()
      throw new SystemProxyError('HTTP_PROXY_LOOKUP_FAILED', 'System proxy lookup failed', error)
    } finally {
      lifetime.removeEventListener('abort', onAbort)
    }
    return parseDirectives(directives)
  }

  #transport(url: URL, candidate: ProxyCandidate): Dispatcher {
    if (candidate.kind === 'direct') return this.#direct
    if (candidate.kind === 'unsupported') {
      throw new SystemProxyError('HTTP_PROXY_UNSUPPORTED_PROTOCOL', `Unsupported system proxy protocol: ${candidate.protocol}`)
    }
    const key = `${url.protocol} ${candidate.proxy}`
    let pool = this.#pools.get(key)
    if (pool === undefined) {
      // For HTTP forward requests the agent factory connects to the proxy. With CONNECT the
      // client factory connects to the proxy and the agent factory connects to the target.
      pool = this.prepareProxy(candidate.proxy, {
        ...this.options,
        clientFactory: firstHopPool,
        ...url.protocol === 'http:' ? { factory: firstHopPool } : {},
      })
      this.#pools.set(key, pool)
    }
    return pool
  }
}

/** Per-request controller supplied before transport selection so fetch can cancel the lookup. */
class RoutingRequest implements Dispatcher.DispatchController {
  readonly #lookup = new AbortController()
  readonly #done = Promise.withResolvers<void>()
  #current?: Dispatcher.DispatchController
  #finished = false
  #paused = false
  #reason: Error | null = null

  constructor(
    private readonly handler: Dispatcher.DispatchHandler,
    private readonly options: Dispatcher.DispatchOptions,
    private readonly transport: (candidate: ProxyCandidate) => Dispatcher,
  ) {}

  get settled(): Promise<void> { return this.#done.promise }
  get aborted(): boolean { return this.#reason !== null }
  get paused(): boolean { return this.#paused }
  get reason(): Error | null { return this.#reason }

  abort(reason: Error): void {
    if (this.#finished) return
    this.#reason = reason
    this.#lookup.abort(this.#reason)
    this.#current?.abort(this.#reason)
    this.#fail(this.#reason)
  }

  pause(): void {
    this.#paused = true
    this.#current?.pause()
  }

  resume(): void {
    this.#paused = false
    this.#current?.resume()
  }

  run(select: (signal: AbortSignal) => Candidates | Promise<Candidates>): void {
    void this.#run(select).catch((error: unknown) => { this.#fail(error) })
  }

  async #run(select: (signal: AbortSignal) => Candidates | Promise<Candidates>): Promise<void> {
    this.handler.onRequestStart?.(this, null)
    if (this.#finished) return
    const [first, ...remaining] = await select(this.#lookup.signal)
    this.#attempt(first, remaining.values())
  }

  #attempt(candidate: ProxyCandidate, remaining: ArrayIterator<ProxyCandidate>): void {
    if (this.#finished) return
    let started = false
    this.transport(candidate).dispatch(this.options, {
      onRequestStart: (controller) => {
        if (this.#reason !== null) {
          controller.abort(this.#reason)
          return
        }
        if (started) {
          controller.abort(new SystemProxyError('HTTP_PROXY_REPLAY_BLOCKED', 'System proxy transport attempted to replay a request'))
          return
        }
        started = true
        this.#current = controller
        if (this.#paused) controller.pause()
      },
      onResponseStarted: () => { this.#notify(() => this.handler.onResponseStarted?.()) },
      onRequestSent: () => { this.#notify(() => this.handler.onRequestSent?.()) },
      onBodySent: (chunk) => { this.#notify(() => this.handler.onBodySent?.(chunk)) },
      onResponseStart: (...args) => { this.#notify(() => this.handler.onResponseStart?.(...args)) },
      onResponseData: (...args) => { this.#notify(() => this.handler.onResponseData?.(...args)) },
      onResponseEnd: (...args) => { if (this.#finish()) this.handler.onResponseEnd?.(...args) },
      onRequestUpgrade: (controller, status, headers, socket) => {
        if (this.#finish() && this.handler.onRequestUpgrade !== undefined) {
          this.handler.onRequestUpgrade(controller, status, headers, socket)
        } else socket.destroy()
      },
      onResponseError: (controller, error) => {
        if (this.#finished) return
        if (!started && error instanceof ProxyUnreachableError && repeatable(this.options.body)) {
          const next = remaining.next()
          if (!next.done) {
            try {
              this.#attempt(next.value, remaining)
              return
            } catch (failure: unknown) {
              this.#fail(failure)
              return
            }
          }
        }
        this.#fail(error, controller)
      },
    })
  }

  #notify(callback: () => void): void {
    if (!this.#finished) callback()
  }

  #fail(error: unknown, controller?: Dispatcher.DispatchController): void {
    if (!this.#finish()) return
    const failure = asError(error)
    if (controller?.aborted === false) controller.abort(failure)
    this.handler.onResponseError?.(controller ?? this.#current ?? this, failure)
  }

  #finish(): boolean {
    if (this.#finished) return false
    this.#finished = true
    this.#done.resolve()
    return true
  }
}
