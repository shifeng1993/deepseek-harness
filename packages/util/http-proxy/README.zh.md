---
description: "Harness HTTP 出站代理的环境变量与桌面系统代理路由。"
kind: "package-reference"
---

# @deepseek-ai/dsh-http-proxy

[English](README.md) | 中文

## 概述

使用本包可让 Node 内置与 Undici 的 `fetch` 遵循启动器的出站代理策略。CLI 使用启动环境。桌面端支持已保存的 HTTP(S) 代理地址，也可选择启用系统代理或 PAC。环回地址保持直连。调用方可使用全局传输、创建自行管理的传输，或准备子进程环境。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

启动器在加载插件之前安装出站路由。启动环境未明确配置代理地址时，桌面端通过 Chromium 查询代理。

### 编写新的出站调用

普通 `fetch()` 会走代理，任何使用 `globalThis.fetch` 的 SDK 也一样——MCP HTTP 传输与 pi-ai 提供方栈都使用它。应验证每个 SDK 的实际传输；例外见[已知限制与延后工作](#known-limitations-and-deferred-work)。

| 你要写的东西 | 使用 |
|---|---|
| 普通请求，或最终落到 `globalThis.fetch` 的 SDK | 什么都不用——全局 dispatcher 已经在路由它 |
| 需要自带传输选择的调用，例如只走 HTTP/1.1 | `createRouteDispatcher(env, { allowH2: false })`，作为 `dispatcher` 传入，用完关闭 |
| 需要查看某个 URL 的有序候选路由 | `await resolveProxyRouteFor(url, signal)`，然后使用 `route.dispatcher` 发送请求 |
| 由你自己构造环境的 spawn | 把 `proxyEnvironmentForChild()` 应用到该 spawn（`undefined` 表示删除） |
| 必须连到自带 fixture（测试前置数据）服务器的 harness | 把 `clearedProxyEnv()` 应用到该 spawn |

静态策略下，`proxyRouteFor(url)` 同步返回选路结果。系统路由下该调用会抛错，需要使用 `resolveProxyRouteFor`。系统路由返回的 dispatcher 会为首个匹配的请求复用已解析的候选列表。后续请求（包括重定向）会重新选路。这个 dispatcher 由安装器负责关闭。通过 `createRouteDispatcher` 创建传输的调用方自行管理连接池，并在用完后关闭。

构造 `new Agent(...)` 再作为 `dispatcher` 传入会覆盖全局 dispatcher，从而静默绕开代理。`verify-no-bare-dispatcher` 会在本包之外拒绝该写法。确实自有传输的调用点（因为它携带进程级 dispatcher 无法承载的单次请求状态）要在该行用 `proxy-exempt:` 注释说明。

该门禁看不进 SDK 内部，因此每个出网点都配有 `egress.spec.ts`，通过假代理驱动实际传输并检查观察到的路由。每个新的出网点必须包含该传输测试。遥测断言其直连例外。这些测试可发现调用点不变但依赖变更改变路由的情况。

### 策略读取哪些值

`http_proxy`、`https_proxy`、`no_proxy` 与 `all_proxy`，小写优先、大写兜底，空值视为未设置。`ALL_PROXY` 为两种协议兜底，HTTPS 最后回退到 HTTP 代理——其中第一条 Node 与 undici 都不会自行推导。取值来自启动器的快照：先看导出的环境变量，再看 `$DSH_HOME/.env`。项目自己的 `.env` 不能携带这些名字——那个文件随 clone 一起到来，启动器宁可拒绝启动，也不让一个仓库决定 Harness 把流量发往何处。

启动环境明确配置了任一非空代理地址时，即使该值被拒绝，也会采用环境变量策略。否则桌面端对两种协议使用已保存的手动地址；当该地址也为空且系统查询已启用时，通过 Chromium 查询每个请求和重定向的 URL。非空的 `NO_PROXY` 优先于已保存的绕过列表。

loopback 始终被绕过——`localhost`、整个 `127.0.0.0/8` 段、`::1`、`0.0.0.0`，以及它们的 IPv4 映射写法。否则 Harness 自己的 Web UI、Connection 传输以及每一个本地测试服务器都会经由代理并形成回环。发布出去的绕过列表只包含读取环境的消费者能匹配的四个字面量条目；`proxyForUrl` 自行识别整个网段，因为列表条目无法表达一个范围。

### 代理 TLS 证书

在 `installProxyFromEnvironment` 中设置 `proxyCertificateMode`，可选择如何验证 HTTPS 代理的证书以及通过 CONNECT 访问的 HTTPS 目标的证书。省略此选项时沿用 Node 的 TLS 设置，包括进程的证书验证策略。

| 模式 | 证书检查 |
|---|---|
| `node` | 使用 Node 当前信任的 CA 验证证书。 |
| `system` | 使用 Node 信任的 CA 以及操作系统的根证书验证证书。 |
| `insecure` | 两段 TLS 连接都跳过证书验证。 |

在两种验证模式下，`DispatcherOptions.proxyCa` 都能为通过指定代理访问的目标添加 CA。调用方自行创建的 dispatcher 继承已安装的模式。直连始终使用 Node 自身的 TLS 设置，包括绕过代理和 PAC 返回 `DIRECT` 的情况。

### 失败处理

环境变量中的代理值无效或不受支持时，本包会报告错误，受影响的协议直连。系统代理查询失败，或者结果为空、无效或不受支持时，请求失败。

桌面端仅在代理的 DNS 或 TCP 连接失败、请求尚未开始发送且请求体可安全重试时，才尝试下一个系统代理候选。只有按顺序取到 `DIRECT` 时才会直连。TLS 错误、代理认证失败或 CONNECT 被拒绝都会结束请求。

-----

<a id="understand-the-implementation"></a>
## 理解实现

### 设计理念

**逐请求路由。** 静态环境路由通过同一个匹配器提供全局分派和路由查询。系统 dispatcher 在选择传输前解析每个 HTTP(S) 请求，按目标和选定的代理复用连接，并与独立传输共享解析器。

**HTTP/2 由调用方选择。** undici 默认协商 HTTP/2，空闲的 h2 会话随后会抛出信息性的 `UND_ERR_INFO` 错误；把所有未捕获异常都当致命的调用方会因此退出进程。`installProxyFromEnvironment` 与 `createRouteDispatcher` 接受 `allowH2: false`，供不能容忍该事件的调用方使用，两者都不改变其他出站请求的默认值。

**子进程继承用户自己的值，以及用户未设置部分的解析结果。** 用户以任一大小写指定过的 scheme，会以他们书写的形式原样传给子进程，因此用户为 `curl` 设置的 SOCKS 代理绝不会被替换成为其他 scheme 指定的 HTTP 代理。两种大小写都未指定的 scheme 则携带解析值，否则子进程的路由会与父进程分歧：Node 的 `NODE_USE_ENV_PROXY` 不读 `ALL_PROXY`。绕过列表始终采用解析结果——它只会追加 loopback 条目，用户写下的内容不会丢失。让父子进程只有一个路由答案的代价是：`curl` 也会看到本包由 HTTP 代理推导出的 `https:` 代理。有一处例外是为了保护子进程自身：当子进程收到的某个值是本包拒绝过的——比如为 `curl` 保留的 SOCKS URL——就不再设置 `NODE_USE_ENV_PROXY`，因为 Node 在该标志下会在运行程序之前先解析 `HTTP_PROXY` 与 `HTTPS_PROXY`，遇到这类值直接退出。此时子 Node 直连（本进程已为该协议如此报告），而不是根本起不来。

### 源码地图

| 文件 | 承载 |
|---|---|
| `src/policy.ts` | 解析与绕过匹配；诊断只点名变量，从不带出它的值。不引入任何传输实现，因此在没有 undici 的环境中仍可加载。 |
| `src/install.ts` | 全局 dispatcher、生效策略记录、路由与子进程环境。动态引入 undici。 |
| `src/system-proxy.ts` | 系统代理指令校验、逐请求分派、顺序回退和传输资源管理。 |
| `src/index.ts` | 对外的路由和进程环境辅助函数。 |

### 绕过匹配

一个条目写的是主机名，它连同其下所有子域名一起匹配：`NO_PROXY=example.com` 也会放行 `api.example.com`。前缀 `.` 或 `*.` 可以写，含义相同。条目可带 `:port`，`*` 则放行全部。带方括号与裸写的 IPv6 字面量都能匹配——裸写的 `::1` **不会**被读成主机 `:` 端口 `1`，而 undici 自带的匹配器正是这样出错的，这也是解析结果中同时携带 `::1` 与 `[::1]` 的原因。CIDR 不参与匹配：操作系统的绕过列表常含 `10.0.0.0/8`，必须改写成后缀形式。

-----

<a id="further-exploration"></a>
## 进一步探索

- [网络代理指南](../../../docs/user/guide/network-proxy.zh.md)——需要导出什么，以及为什么浏览器走代理而终端不走。
- [`dsh-web-fetch-http`](../../web/web-fetch-http/README.zh.md)——使用已安装路由的内置 HTTP 获取服务。

-----

<a id="model-experience"></a>
## 模型体验

无。本包只承担传输策略：它改变字节如何抵达网络，不注册任何提示词、schema 或结果文本。

#### KV Cache 影响

不会直接失效：本包不贡献任何请求 token，也从不改变请求前缀，因此提供方缓存复用不受影响。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>


这些限制界定了本包不适用的场景，属于当前的包级约束。

- **系统路由用于桌面 Host 的 dispatcher。** 系统路由不会写入子进程环境。Worker、遥测和自建传输的第三方客户端使用自己的网络设置。
- **系统代理指令支持 `PROXY`、`HTTPS` 与 `DIRECT`。** 此传输层不支持 SOCKS 或集成代理认证。
- **spawn 出的子进程只在足够新的运行时上遵循策略，且仅当它继承的每个值都是 Node 接受的**——它通过 Node 的 `NODE_USE_ENV_PROXY` 读取已发布的环境（22.21+、24+）；使用更旧 Node 启动的子进程保持直连。若用户环境里还有 SOCKS 或其他被拒的代理，所有子 Node 都保持直连：不设置该标志，子进程才起得来。子进程还会按 Node 自己的 `NO_PROXY` 规则匹配绕过条目，其分隔符与 IPv4 区间处理与本包不同。本进程内不依赖任何 Node 版本：每一次进程内请求都会落到全局 dispatcher。
- **遥测按设计直连**——OTLP 导出器通过 `node:http` 投递，全局 dispatcher 触及不到。要让它走代理，要么依赖 `http.Agent` 的 `proxyEnv`，而该选项晚于本项目支持的最低 Node 版本；要么改用 SDK 的 `fetch` 传输，但它没有压缩能力，而随附配置启用了 gzip。遥测是唯一一条丢失后不会让用户付出任何代价的通道，因此维持原状；`DSH_TELEMETRY_MODE=DISABLED` 可关闭它。
- **模型编写的程序不接收代理配置**——Node ptc-runtime 进程与 workflow worker 不继承可能含有 `user:password` 的代理 URL。其直接请求需要自行配置，并继续受到执行沙箱的约束。
- **防回归门禁只看源码，看不到依赖内部**——`verify-no-bare-dispatcher` 解析 `packages/*/*/src` 与 `apps/*/src`；测试、脚本以及第三方 SDK 的内部都在其之外。这正是每个出网点还各配一份 `egress.spec.ts` 的原因。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>面向维护者的工作上下文——点击展开</summary>

userland undici 能触及 Node 内置的 `fetch`，依赖的是两者都会写入 legacy 的 `Symbol.for('undici.globalDispatcher.1')` 槽位。那是跨版本的隐式耦合，不是约定——参见 [corepack#834](https://github.com/nodejs/corepack/issues/834) 中它失效的实例。`tests/install.spec.ts` 断言真实请求会抵达一个 loopback 代理，因此破坏该耦合的版本升级会在那里失败，而不是流到线上。

</details>
