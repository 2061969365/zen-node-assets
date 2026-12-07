# vpngate-cf

`vpngate` 出口 + **Cloudflare Tunnel**：sing-box 在回环上开 VLESS + WS，`cloudflared` 主动出站把它暴露成 `https://xxx.trycloudflare.com`（快速隧道）或自有域名（命名隧道）。**不需要额外公网端口。**

## 架构

```
v2rayN --VLESS+WS, TLS 由 CF 边缘终结--> https://xxx.trycloudflare.com
   cloudflared（节点主动出站）
   --> 127.0.0.1:CF_WS_PORT（sing-box vless+ws，只监听回环）
   --> route.final = VPNGate 出口
```

WS 入站只绑 `127.0.0.1`，公网只能经 Cloudflare 进来；`/_zen/*`、`/v1/*` 不会暴露。

## 为什么只有 WS

sing-box 官方 V2Ray Transport 只有 **HTTP / WebSocket / QUIC / gRPC / HTTPUpgrade**，没有 XHTTP（SplitHTTP）；只有第三方 fork 加了 XHTTP。这个模板不引入 Xray，所以只做 WS。

## 隧道模式

| 模式 | 条件 | 地址 |
|---|---|---|
| 快速隧道 | `CF_QUICK=1`，无账号 | 每次重启随机 `*.trycloudflare.com` |
| 命名隧道 | `CF_TUNNEL_TOKEN` + `CF_HOSTNAME` | 固定域名 |

## Env

| Env | 默认 | 说明 |
|---|---|---|
| `CF_QUICK` | `0` | `1` = 启用快速隧道 |
| `CF_TUNNEL_TOKEN` | — | 命名隧道 token；设置后走命名隧道 |
| `CF_HOSTNAME` | — | 命名隧道的公网域名（必填） |
| `CF_WS_PORT` | `18090` | sing-box WS 入站的回环端口 |
| `CF_WS_PATH` | `/ws` | WS 路径 |
| `CF_UUID` | 自动 | 覆盖 VLESS UUID |
| `CF_ENABLE` | — | `1` 强制启用（一般不用填，`CF_QUICK`/token 已隐含） |

## 凭据与 API

UUID 存在 `.zen/cf.json`。`GET /_zen/node/v1/cf` 返回 `{enabled,mode,url,uuid,link,error}`；`POST /_zen/node/v1/cf/restart` 重启隧道并重新解析 URL。`/status` 里有 `cf:{enabled,mode,url,error}`。

快速隧道重启后 URL 会变，`/cf` 会自动更新；命名隧道 URL 固定。

## v2rayN

导入 `/cf` 返回的 `link`：

```
vless://<uuid>@<host>:443?encryption=none&security=tls&sni=<host>&type=ws&path=%2Fws&host=<host>#vpngate-cf
```

## 限制

- 快速隧道依赖 Cloudflare 的免费服务，偶尔会起得慢；看门狗每 15s 检查一次并自动重启。
- 只有 WS，没有 Reality/TUIC。
- 出口仍是当前 VPNGate 节点。
- **泄漏防护**：只有 sing-box 在运行时才会起隧道；VPNGate 出口启动失败时隧道不启动，宁可断线也不经宿主机真实 IP 转发。`/cf` 的 `error` 和 `/status` 的 `cf` 会写明原因。
- **部署预检**：启动时探测 `python3` / `curl`，结果在 `/status` 的 `tools`；缺 `curl` 会自动从 Release 拉静态 curl 并加进 PATH。

## CI

`.github/workflows/cf.yml`：

1. `e2e-quick`：快速隧道 + `RELAY_TEST_EGRESS=direct`，客户端从 runner 经 Cloudflare 边缘连回，断言 200 且出口 IP = runner IP。
2. `e2e-vpngate`：真实 VPNGate 出口，断言出口 IP ≠ runner IP。

## 单隧道双节点（VPNGate + 宿主直连）

`CF_DIRECT_PATH`（默认 `/direct`）会在同一个 sing-box 里再开一个 WS 入站
`cf-ws-direct`，用 `route.rules` 钉死在 `direct` outbound 上。cloudflared 仍然只有
**一条**隧道、一个 origin。

```
cloudflared ──> 127.0.0.1:CF_DEMUX_PORT（本地分流）
                      ├─ /ws       -> cf-ws        :CF_WS_PORT   → route.final（VPNGate）
                      └─ /direct   -> cf-ws-direct :CF_SPLIT_PORT → direct（宿主 IP）
```

两个节点 UUID 相同，客户端只改 `path` 就切换出口：

| 节点 | path | 出口 | 链接标签 |
|---|---|---|---|
| 1 | `/ws` | VPNGate | `[vless-ws]` |
| 2 | `/direct` | 宿主自己的 IP | `[vless-ws-direct]` |

默认值：`CF_SPLIT_PORT` = `CF_WS_PORT + 1`，`CF_DEMUX_PORT` = `CF_WS_PORT + 2`。
关闭第二个节点：`CF_SPLIT_PORT=0`。
