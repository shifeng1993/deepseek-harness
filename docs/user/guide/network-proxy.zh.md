# 在网络代理后面运行 DSH

[English](network-proxy.md) | 中文

桌面版可通过已保存的代理地址或操作系统的手动代理、PAC 设置发送 Host 的 HTTP(S) 请求。桌面版和命令行都支持通过环境变量指定代理，用于模型调用、网页获取和其他使用共享 HTTP 客户端的请求。

## 导出环境变量

```sh
export HTTPS_PROXY=http://127.0.0.1:7890
export HTTP_PROXY=http://127.0.0.1:7890
```

把这两行写进 shell 配置，这样每次调用 `dsh` 都会继承它们；也可以写进 `$DSH_HOME/.env`（默认 `~/.dsh/.env`），和 API key 放在一起；导出的环境变量始终优先于该文件。项目自己的 `.env` 不能设置它们：它随 `git clone` 一起到来，DSH 宁可拒绝启动，也不让一个仓库决定你的流量去向。

需要凭据的代理把凭据写在 URL 里：`http://user:password@proxy.example:8080`。DSH 绝不会回显这个 URL：诊断只点名被拒绝的变量，因此用户名和密码都不会出现在任何地方。

## 桌面版使用系统代理或 PAC

在桌面版打开**设置 → 网络设置 → 代理服务器**。在 **Proxy** 中输入不含凭据的 HTTP 或 HTTPS 代理地址，两种协议均会使用该地址。若使用操作系统的设置，请将 **Proxy** 留空并勾选**使用系统代理或 PAC**（默认关闭）。Windows 可在**设置 → 网络和 Internet → 代理 → 使用设置脚本**中查看 IT 配置的 PAC 脚本地址。在 **No Proxy** 中填写需要直连的主机，用逗号分隔。保存后退出并重新打开桌面版。Electron 将这些设置存储在其 userData 目录下的 `desktop/proxy.json` 中。若无法读取文件，启动错误会给出路径，供你修复文件或删除文件以恢复默认设置。

`HTTP_PROXY`、`HTTPS_PROXY`、`ALL_PROXY` 中任一项非空时，两种协议均按环境变量选路，即使指定的地址被拒绝。非空的 `NO_PROXY` 会覆盖已保存的绕过列表。环境变量也支持小写。本机回环地址和命中绕过列表的目标直连。启用系统代理后，桌面 Host 会针对每个需要选路的 URL 向 Chromium 查询，重定向也会重新查询。命令行使用其启动环境。PAC 适用于桌面 Host 的共享 HTTP 客户端，子进程仍按各自的环境选路。

系统代理支持有序的 `PROXY`、`HTTPS` 和 `DIRECT`。若首选代理在 DNS 或 TCP 建连阶段失败，且请求可以安全重试，Host 才使用下一候选。只有策略明确允许 `DIRECT` 时才会回退到直连。证书错误、代理拒绝 CONNECT 或要求认证都会结束请求。

## 指定哪些目标保持直连

`NO_PROXY` 列出需要直连的主机：

```sh
export NO_PROXY=internal.example.com,.corp.example.com,registry.local
```

一个条目写的是主机名，它连同其下所有子域名一起匹配：`NO_PROXY=example.com` 也会让 `api.example.com` 直连。前缀 `.` 或 `*.` 可以写，含义相同。条目可带 `:port`，`*` 则放行全部。

**CIDR 网段不生效。** 操作系统的绕过列表常含 `10.0.0.0/8` 或 `192.168.0.0/16` 这类条目；把它们复制进 `NO_PROXY` 不会有任何效果。请改用主机名或域名后缀。

不需要列出 `localhost` 或 `127.0.0.1`。DSH 始终绕过 loopback，否则它自己的 Web UI 与本地服务器都会经由代理并形成回环。

## 值得知道的限制

**不支持 SOCKS 代理。** `socks5://` 形式的值会在启动时被报告并跳过，指定它的那个 scheme 转为直连——把 `HTTPS_PROXY=socks5://…` 与一个可用的 `HTTP_PROXY` 一起设置时，`https:` 会保持直连，而不会去借用 HTTP 代理。请把变量指向代理软件的 HTTP 端口——多数软件两者都提供，且 HTTP 端口通常就在相邻的端口号上。

**只设 `ALL_PROXY` 也够用。** DSH 会用它为两种协议兜底，尽管 Node 与 curl 在这一点上并不一致。显式设置 `HTTPS_PROXY` 仍然更清楚。

**命令行需要为企业 TLS 代理配置信任。** 如果命令行通过代理访问 HTTPS 时遇到证书校验错误，可在启动前指定 IT 提供的 CA 文件。桌面 Host 的代理连接由[代理证书设置](#desktop-proxy-ca)管理。

```sh
export NODE_EXTRA_CA_CERTS=/path/to/corporate-ca.pem
```

Node 只在进程启动时读取该变量，所以要在运行 `dsh` 之前导出。

**DSH 替你运行的工具遵循同一个代理。** bash 工具里的命令、`git`、`gh`，以及作为子进程启动的 MCP 服务器都会继承这些变量。Node 子程序使用自己安装的运行时：Node 22.21+ 和 Node 24+ 遵循这些变量；更旧的运行时会直连。如果你的某个代理变量是 DSH 拒绝的值——比如 SOCKS URL——基于 Node 的工具同样直连而不是起不来，`curl` 与 `git` 则仍会读取那个值。

**代理 URL 里的密码同样会到达这些工具。** `HTTPS_PROXY=http://alice:s3cret@proxy.example:8080` 就是一个普通环境变量，因此 DSH 运行的每一条命令——包括模型编写的那些——都能读到它，而打印环境的命令会把密码写进被保留的输出。这与该变量在你 shell 里对其他一切程序的行为一致。若这一点重要，请为代理提供一个无需凭据的入口，或改用 URL 之外的方式认证。

<a id="desktop-proxy-ca"></a>

## 桌面端信任重签 TLS 的代理

打开**设置 → 网络设置 → 代理证书**，选择一种模式，退出并重新打开桌面端。该模式适用于通过手动地址、环境变量或 PAC 选中的代理。

| 模式 | Host 如何处理代理连接上的 TLS |
|---|---|
| 使用操作系统证书（默认） | 将操作系统信任的根 CA 加入 Node.js 默认信任集，验证证书链和主机名。 |
| 使用 Node.js 证书 | 使用 Host 进程的 Node.js 默认信任集验证证书链和主机名，包括启动时通过 `NODE_EXTRA_CA_CERTS` 加载的 CA。 |
| 跳过证书验证 | 连接仍使用 TLS 加密，但 Host 无法鉴别对端身份，冒充代理或站点的服务可读取或篡改流量。 |

模式同时适用于连接 HTTPS 代理时的 TLS 握手，以及 CONNECT 隧道内与 HTTPS 目标之间的握手。直连请求（含绕过列表和 PAC 的 `DIRECT`）使用 Node.js 原有的证书校验。使用 CA 校验仍报错时，可检查对端是否送全所需中间证书。

管理员可为特定代理的 CONNECT 隧道指定额外的 PEM 证书包。在启动环境或 `$DSH_HOME/.env` 的同一来源中设置以下两个值，然后重启桌面端。以下示例使用 HTTP 代理和 Windows 路径。

```dotenv
HTTPS_PROXY=http://proxy.example:8080
DSH_PROXY_CA_ENDPOINT=http://proxy.example:8080
DSH_PROXY_CA_FILE=C:/Company/Certificates/proxy-roots.pem
```

`DSH_PROXY_CA_ENDPOINT` 填写代理的协议、主机和端口。代理凭据放入 `HTTPS_PROXY`。`DSH_PROXY_CA_FILE` 填写只包含 CA 证书的 PEM 文件的绝对路径。桌面 Host 会在启动时报告无效设置。

在两种验证证书的模式下，Host 会将这份额外的 PEM 加入通过指定代理建立的目标 HTTPS 连接的信任集。

## 哪些保持直连

并非 DSH 发出的每个请求都会走代理：

- **本机上的一切。** loopback 始终直连：`localhost`、整个 `127.0.0.0/8` 段、`::1` 与 `0.0.0.0`。代理无法有意义地访问一个只在本地监听的服务。
- **模型编写的代码。** Workflow worker 与 Node ptc-runtime 进程不接收代理配置，因此模型脚本读不到可能携带密码的代理 URL。直接请求必须自行配置所需代理，并继续受到执行沙箱的约束。
- **使用情况遥测。** OTLP 导出器用的是 Node 自带的 HTTP 客户端，而不是代理所配置的那个，因此遥测直连；在禁止直连出网的环境里它只会失败。DSH 的任何功能都不依赖它。设 `DSH_TELEMETRY_MODE=DISABLED` 可完全关闭。

## 验证是否生效

让 agent 抓取一个页面，同时观察代理软件的连接日志：

```sh
dsh --profile headless "fetch https://example.com and tell me the page title"
```

如果请求没有出现在那里，确认变量确实进入了 DSH 自己的环境：

```sh
env | grep -i proxy
```
