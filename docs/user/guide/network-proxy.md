# Run DSH behind a network proxy

English | [中文](network-proxy.zh.md)

Desktop can route Host HTTP(S) requests through a saved proxy address or the operating system’s manual proxy or PAC settings. Both Desktop and the CLI support proxy environment variables for model calls, page fetches, and other requests through the shared HTTP client.

## Export the variables

```sh
export HTTPS_PROXY=http://127.0.0.1:7890
export HTTP_PROXY=http://127.0.0.1:7890
```

Put both lines in your shell profile so every `dsh` invocation inherits them, or in `$DSH_HOME/.env` (`~/.dsh/.env` by default) next to your API key; an exported variable always wins over that file. A project's own `.env` cannot set them: it arrives with `git clone`, and DSH refuses to start rather than let a repository decide where your traffic goes.

A proxy that needs credentials takes them in the URL: `http://user:password@proxy.example:8080`. DSH never prints the URL back: a diagnostic names the variable it rejected, so neither the username nor the password appears anywhere.

## Use the system proxy or PAC in Desktop

In Desktop, open **Settings → Network settings → Proxy server**. In **Proxy**, enter an HTTP or HTTPS proxy address without credentials to use it for both protocols. To follow your operating system’s settings, leave **Proxy** empty and select **Use system proxy or PAC** (off by default). On Windows, the PAC script address is under **Settings → Network & internet → Proxy → Use setup script**. In **No Proxy**, list any hosts to reach directly, separated by commas. Save, then quit and reopen Desktop. Electron stores these preferences in `desktop/proxy.json` under its userData directory. If the file cannot be read, startup reports its path so you can repair it or remove it to restore defaults.

Any nonempty `HTTP_PROXY`, `HTTPS_PROXY`, or `ALL_PROXY` selects environment routing for both protocols, including when an address is rejected. A nonempty `NO_PROXY` overrides the saved bypass list. Lowercase spellings are supported. Loopback and matching bypass targets stay direct. When system routing is active, the Desktop Host asks Chromium for each eligible URL, including redirects. The CLI uses its launch environment. PAC applies to the Desktop Host’s shared HTTP client. Child processes use their own environments.

System routes support ordered `PROXY`, `HTTPS`, and `DIRECT` entries. The Host tries the next entry only when proxy DNS or TCP connection establishment fails and the request can be safely retried. Direct fallback requires a `DIRECT` entry. Certificate errors, rejected tunnels, and requests for proxy authentication end the request.

## Choose what stays direct

`NO_PROXY` lists hosts to reach directly:

```sh
export NO_PROXY=internal.example.com,.corp.example.com,registry.local
```

An entry names a host and matches it together with every subdomain under it: `NO_PROXY=example.com` also sends `api.example.com` direct. A leading `.` or `*.` is accepted and means the same thing. An entry may carry a `:port`, and `*` bypasses everything.

**CIDR ranges do not work.** An operating system bypass list often contains entries like `10.0.0.0/8` or `192.168.0.0/16`; copying those into `NO_PROXY` has no effect. Use host names or domain suffixes instead.

You do not need to list `localhost` or `127.0.0.1`. DSH always bypasses loopback, because its own Web UI and local servers would otherwise route through the proxy and loop.

## Limits worth knowing

**SOCKS proxies are not supported.** A `socks5://` value is reported at startup and skipped, and DSH connects directly for the scheme that named it — setting `HTTPS_PROXY=socks5://…` alongside a usable `HTTP_PROXY` leaves `https:` direct rather than borrowing the HTTP proxy. Point the variables at your proxy application's HTTP port instead — most expose both, and the HTTP one is usually a neighbouring port number.

**`ALL_PROXY` alone is enough.** DSH falls back to it for both schemes, even though Node and curl differ on this. Setting `HTTPS_PROXY` explicitly is still clearer.

**CLI trust for a TLS-intercepting corporate proxy.** If CLI requests fail certificate verification through a reachable proxy, set the path to the CA file from IT before launch. Desktop manages its proxied connections through the [proxy certificate settings](#desktop-proxy-ca).

```sh
export NODE_EXTRA_CA_CERTS=/path/to/corporate-ca.pem
```

Node reads that variable only at process start, so export it before running `dsh`.

**Tools DSH runs for you follow the same proxy.** Commands in the bash tool, `git`, `gh`, and MCP servers started as child processes all inherit these variables. A child Node program uses its own installed runtime: Node 22.21+ and Node 24+ honor these variables; an older runtime connects directly. If one of your proxy variables holds a value DSH rejected — a SOCKS URL, say — Node-based tools also connect directly rather than fail to start, while `curl` and `git` still read that value.

**A password in the proxy URL reaches those tools too.** `HTTPS_PROXY=http://alice:s3cret@proxy.example:8080` is a normal environment variable, so every command DSH runs — including the ones the model writes — can read it, and a command that prints its environment puts the password in output that is kept. This is how the variable already behaves for everything else in your shell. If that matters, give the proxy a credential-free entry point, or authenticate it some other way than in the URL.

<a id="desktop-proxy-ca"></a>

## Desktop trust for a TLS-intercepting proxy

Open **Settings → Network settings → Proxy certificates**, choose a mode, then quit and reopen Desktop. The mode applies to proxies selected by a manual address, the launch environment, or PAC.

| Mode | How the Host handles TLS on proxied connections |
|---|---|
| Use operating system certificates (default) | Add the operating system’s trusted roots to Node.js’s default trust set and verify the certificate chain and hostname. |
| Use Node.js certificates | Verify the certificate chain and hostname with the Host process’s default Node.js trust set, including CAs loaded at launch through `NODE_EXTRA_CA_CERTS`. |
| Skip certificate verification | TLS still encrypts traffic, but the Host cannot authenticate its peer. A service impersonating the proxy or destination can read or alter the traffic. |

The mode applies both to the TLS handshake with an HTTPS proxy and to the HTTPS destination handshake inside a CONNECT tunnel. Direct requests, including bypass matches and PAC `DIRECT`, use their usual Node.js certificate verification. If verification fails in either CA mode, check that the peer presents the intermediate certificates needed to build the chain.

Administrators can supply an additional PEM bundle for the destination inside one proxy’s CONNECT tunnels. Set both values in the same source, either the launch environment or `$DSH_HOME/.env`, then restart Desktop. This example uses an HTTP proxy and a Windows path.

```dotenv
HTTPS_PROXY=http://proxy.example:8080
DSH_PROXY_CA_ENDPOINT=http://proxy.example:8080
DSH_PROXY_CA_FILE=C:/Company/Certificates/proxy-roots.pem
```

Use the proxy’s scheme, host and port for `DSH_PROXY_CA_ENDPOINT`. Put any credentials in `HTTPS_PROXY`. Set `DSH_PROXY_CA_FILE` to the absolute path of a PEM file containing only CA certificates. The Desktop Host reports invalid settings at startup.

In either verified mode, the Host adds this PEM to the trust set for HTTPS destinations reached through the specified proxy.

## What stays direct

Not every request DSH makes goes through the proxy:

- **Anything on this machine.** Loopback is always direct: `localhost`, the whole `127.0.0.0/8` range, `::1`, and `0.0.0.0`. A proxy cannot usefully reach a service that only listens locally.
- **Code the model writes.** Workflow workers and Node ptc-runtime processes receive no proxy settings, so model-authored scripts cannot read a proxy URL that may carry a password. Direct requests must configure any required proxy themselves and remain subject to the execution sandbox.
- **Usage telemetry.** The OTLP exporter uses Node's own HTTP client rather than the one a proxy configures, so telemetry connects directly and simply fails where direct egress is blocked. Nothing you do in DSH depends on it. Set `DSH_TELEMETRY_MODE=DISABLED` to turn it off entirely.

## Check that it worked

Ask the agent to fetch a page and watch your proxy application's connection log:

```sh
dsh --profile headless "fetch https://example.com and tell me the page title"
```

If the request does not appear there, confirm the variables survive into DSH's own environment:

```sh
env | grep -i proxy
```
