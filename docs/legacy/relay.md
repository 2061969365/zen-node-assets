# vpngate-relay

`vpngate` 出口 + 两个公网入站：**VLESS + Reality**（TCP）和 **TUIC**（UDP）。客户端用 v2rayN 连节点，流量走当前 VPNGate 节点出去。自动 rotate 后中继跟着换出口，凭据不变。

## 架构

```
v2rayN --TUIC/UDP 或 VLESS+Reality/TCP--> 节点公网端口
   sing-box: relay-tuic / relay-vless
   route.final = VPNGate 出口
```

入站只负责收；出口完全沿用 `vpngate` 的 `openvpn-client` 和 `route.final`，所以节点换出口时中继不用改配置。

## 端口

面板必须给容器**额外映射 1 个 TCP + 1 个 UDP**（UDP 要真转发，否则 TUIC 无法工作）。

| Env | 默认 | 说明 |
|---|---|---|
| `RELAY_TCP_PORT` | `0` | VLESS Reality 容器内监听端口；0=关闭 |
| `RELAY_UDP_PORT` | `0` | TUIC 容器内监听端口；0=关闭 |
| `RELAY_TCP_PUBLIC_PORT` | = 监听端口 | 面板内外端口不一致时填公网端口 |
| `RELAY_UDP_PUBLIC_PORT` | = 监听端口 | 同上 |
| `RELAY_HOST` | `PUBLIC_URL` 的 host | 分享链接里的地址 |
| `RELAY_SNI` | `www.microsoft.com` | Reality 握手目标（必须可从节点直连 443） |
| `RELAY_TUIC_SNI` | = `RELAY_SNI` | TUIC 自签证书的 CN/SNI |
| `RELAY_UUID` | 自动 | 覆盖 UUID |
| `RELAY_TUIC_PASSWORD` | 自动 | 覆盖 TUIC 密码 |
| `RELAY_REALITY_PRIVATE_KEY` | 自动 | 覆盖 Reality 私钥 |
| `RELAY_SHORT_ID` | 自动 | 覆盖 shortId |
| `RELAY_TUIC_CERT` / `RELAY_TUIC_KEY` | 自签 | 自定义证书路径 |

## 凭据

首次启动生成 `.zen/relay.json`（0600），包含 UUID、TUIC 密码、Reality 私钥/公钥、shortId。Reality 密钥优先用 `sing-box generate reality-keypair`，失败回退 Node `x25519`；TUIC 证书由纯 Node 内置 X.509 生成自签（**不需要 openssl**），也可用 `RELAY_TUIC_CERT` / `RELAY_TUIC_KEY` 指定自己的证书。

`GET /_zen/node/v1/relay`（Bearer）返回连接参数和两条 `vless://` / `tuic://` 链接；`POST /_zen/node/v1/relay/rotate` 重新生成凭据并重启 sing-box。`/status` 里有 `relay:{enabled,tcpPort,udpPort,error}`。

## v2rayN

把 `/relay` 返回的 `tcp.link` 和 `udp.link` 直接导入即可。

TUIC 用自签证书：

- **sing-box 内核**：`insecure: true`（链接里的 `allow_insecure=1` 就是它），CI 已实测。
- **Xray 内核不支持 TUIC**，用 TUIC 必须把 v2rayN 内核切成 sing-box；Reality 和 WS 用 Xray 内核没问题。`/relay` 里的 `udp.certSha256` 是证书 SHA-256 指纹，供支持证书 pinning 的客户端使用。

VLESS Reality 不受影响：`pbk` / `sid` / `sni` 是标准参数，sing-box 和 Xray 都直接支持（CI 用 Xray 26.11.9 实测通过）。

## 限制

- 没有 UDP 映射时 TUIC 会被自动关闭，只保留 Reality。
- Reality 握手目标必须从节点能直连；握手不走 VPN 隧道。
- 中继只暴露 VPNGate 出口，不提供直连出口。
- 入站拒绝私网/回环目标（`ip_is_private`），避免借中继打节点本机。
- **泄漏防护**：如果 VPNGate 出口启动失败（CSV 拉不到、节点全挂），中继入站不会起来，宁可断也不用宿主机真实 IP 转发；`/relay` 的 `error` 和 `/status` 的 `relay.egressFallback` 会写明原因。网关 `/v1` 自身的直连回落（`ALLOW_DIRECT_FALLBACK`）不受影响。
- **部署预检**：启动时探测 `python3` / `curl`，结果在 `/status` 的 `relay.tools`；宿主缺 `curl` 时自动从 Release 拉静态 curl 并加进 PATH，缺 `python3` 会在 `error` 里写明。

## CI

`.github/workflows/relay.yml`：

1. `config`：`node _build/relay-core.js --relay-selftest` → `sing-box check`，断言两个入站和私网规则。
2. `e2e-direct`：`RELAY_TEST_EGRESS=direct`，客户端 sing-box 分别用 Reality 和 TUIC 连回环，断言出口 IP = runner IP。
3. `e2e-vpngate`：真实 VPNGate 出口，断言出口 IP ≠ runner IP。

## 两个 VLESS 节点：VPNGate 与宿主直连

同一个 sing-box 进程里跑两个 VLESS Reality 入站，凭据相同、端口不同、出口不同：

| 标签 | 环境变量 | 出口 | 链接行 |
|---|---|---|---|
| `relay-vless` | `RELAY_TCP_PORT` | `route.final` → `vpngate-active` | `[vless-reality]` |
| `relay-direct` | `RELAY_DIRECT_PORT` | 规则 `outbound: direct`（宿主自己的 IP） | `[vless-direct]` |

- 客户端只需换端口就能切换出口，UUID / 公钥 / shortId 完全一致。
- `relay-direct` 用一个 `route.rules` 条目钉死在 `direct` outbound 上，不碰 `zen-direct`，
  所以主网关依旧只走 VPNGate。
- 两者都会拒绝私有地址（`ip_is_private: true → reject`），避免被当成内网跳板。
- `RELAY_DIRECT_PORT` 与 `PORT` / `ZEN_PORT` / `EGRESS_PORT` / 其它 relay 端口冲突时该入站自动降级，
  并在 `/status` 的 `relay.error` 里说明原因。

端口对外映射不同时，用 `RELAY_DIRECT_PUBLIC_PORT` 单独指定对外端口。
