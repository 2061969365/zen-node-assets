# 已知问题与根因（2026-11-27）

记录本轮 WARP / VPNGate 原生节点排查结论，避免重复踩坑。

## 1. WARP 启动后频繁 rotate、chat 429

**现象**

```
watchdog: up429 0 -> 2 (threshold 1), rotating
rotate start reason=429
rotate done reason=429 egress=104.28.222.16
```

刚起来 20~90 秒就换一次 WARP 身份，连续多次。

**根因**

- 上游是 `https://opencode.ai/inference/v1`，返回的是 `FreeUsageLimitError`：
  `free-usage 429 ... turns=0, poisoned+rotate`。
- 免费额度按出口 IP / 会话计。WARP 出口是 Cloudflare 共享 IP（104.28.x.x 等），
  其中不少段已经被用爆。
- `zen-direct` 自己能 `poisoned+rotate` 换会话，但换不掉被限的出口 IP；
  只有外层换 WARP 身份/出口 IP 才可能绕开。
- 旧策略 `ROTATE_429_THRESHOLD=1`，启动阶段任何一次 429 都触发整机 rotate，
  于是形成启动即换 IP 的循环；换到干净 IP 后才稳定。

**修复**

- 启动先探测 `/v1/chat/completions`，200 才算就绪（见第 2 条）。
- `ROTATE_429_GRACE_SEC=90`：网关启动 90 秒内的 429 只更新基线，不触发 rotate。
- `warp` 默认 `prefer_ipv6`，优先走 WARP IPv6 出口；`warp-wireproxy` 显式
  `ResolveStrategy=ipv6`。
- 注意：`/health` 的 `egress_ip` 是 IPv4 echo 的结果，不代表 chat 实际走 v4。
- `BOOT_PROBE_TRIES` 默认提到 12（`warp-wireproxy`）/ 8（`warp`、`vpngate`）：
  每次 429 都重新注册 wgcf，换 WARP 身份、`/128` 和 NAT IPv4。
  实测干净 IP 约 1/4 概率，4 次全 429、12 次基本必中。
- `.12` 起 `/status.egress.ip6` 用 AAAA-only 回显站探测隧道是否真的承载 IPv6，
  用来区分"v6 没通"和"v6 通了但上游仍按 v4 计数"。

**结论**：429 不是隧道故障，是上游对共享 WARP IP 的免费额度限制。若持续 429，
换 VPNGate（住宅 IP）比继续换 WARP 身份有效。

## 2. 启动没有 chat 200 探测

旧原生模板只做 `verifyEgress`（访问 ipify 拿 IP），隧道通就报 `running`，
即使 chat 实际 429。console 的 GitHub 模板起手会 probe chat 200，429 就重注册重试。

**修复**

- `BOOT_PROBE_TRIES=4`（0 关闭）、`BOOT_PROBE_TIMEOUT_SEC=90`。
- 非 200 时 `rotateEgress('429')` 后重启 gateway 再试；4 次失败进入 `phase=error`，
  watchdog 60 秒后重新 bootstrap。
- 只在 `EGRESS_MODE=auto` 下执行，CI 的 direct 冒烟不受影响。

## 3. DNS 泄漏 / 解析失败

- `warp` / `vpngate` 的 sing-box 配置原来没有 `dns` 块，走宿主机系统解析，
  既泄漏 DNS，也可能在受限环境解析失败。
- `warp-wireproxy` 通过 `DNS = 1.1.1.1` 让 wireproxy 的 netstack 在隧道内解析（UDP 53）。

**修复**

- sing-box 增加 DoH：`https://1.1.1.1/dns-query`，`detour` 指向隧道 endpoint
  （warp 用 `warp`，vpngate 用当前节点 tag）。
- `warp` 可用 `WARP_DNS` / `WARP_DNS_STRATEGY` 调整；vpngate 用 `VPNGATE_DNS`。

## 4. IPv6 没有真正生效

- `warp` 的 `.7` 配置里其实已有 v4+v6 地址，但没有 DNS 策略，实际出口一直选 v4；
  endpoint 还是 `engage.cloudflareclient.com` 域名。
- `warp-wireproxy` 早期为了绕 IPv6 握手超时，直接删掉了 v6 Address 和 `::/0`，
  变成纯 IPv4。

**修复**

- 保留 `Address = v4` + `Address = v6`，`AllowedIPs = 0.0.0.0/0, ::/0`。
- 外层 endpoint 固定 IPv4 `162.159.192.1:2408`（`WARP_ENDPOINT`），
  没有宿主机 IPv6 也能建隧道，隧道内 IPv6-only 目标可用。
- `warp`：`WARP_DNS_STRATEGY=prefer_ipv6`；`warp-wireproxy`：`[Resolve] ResolveStrategy=ipv6`。

## 5. wireproxy v1.1.3 的 ResolveStrategy 坑

v1.1.3 的 `ResolveAddrWithContext` 只处理 `ipv4` / `ipv6`，默认 `auto` 会得到空列表
并报 `no address found`。因此配置里必须显式写 `[Resolve] ResolveStrategy`，
不要依赖默认值。

## 6. NODE_TOKEN 每次重启都变（已修）

旧逻辑在未设置 `NODE_TOKEN` 时每次启动随机生成并覆盖 `.zen/node-token`，
面板里保存的旧 token 立即失效。现在使用固定默认值，`NODE_TOKEN` 环境变量可覆盖，
生效值写入 `.zen/node-token`。

## 7. 子进程日志无限增长（已修）

`node.log` 有轮转，但 `gateway.log`、`gateway.stdio.log`、`sing-box.log`、
`wireproxy.log`、`command.log` 等只追加。现在每 `LOG_SWEEP_INTERVAL_SEC`（600s）
按 `LOG_CHILD_MAX_MB`（默认 10MB）截断保留最后 128KB，并按 `LOG_MAX_AGE_DAYS`
（默认 7 天）清理。

## 8. wireproxy 没有 IPv6 出口（go-ini 覆盖同名键）

**现象**

`warp-wireproxy` 的 `egress.ip6` 恒为空；AAAI-only 的 `ipv6.icanhazip.com` 探测失败。
同机 `warp`（sing-box）能正常拿到 `2a09:bac1:...` 的 IPv6 出口。

**根因**

wireproxy 用 go-ini 解析配置，`AllowShadows: true` 下重复键的 `Key.String()` 只返回其中一个值；
而 `parseCIDRNetIP` 对 `Address` 是 `strings.Split(value, ",")`。我们原来把 v4/v6 写成两行
`Address =`，于是只有一个地址进入 netstack，v6 路由存在但本机没有 v6 源地址，IPv6 一律失败。

**修复**

把两个地址合并成一行：`Address = 172.16.0.2/32, 2606:4700:.../128`。
`AllowedIPs = 0.0.0.0/0, ::/0` 本来就是逗号分隔，不受影响。

**验证**（[ipv6-isolate 45974682609](https://github.com/2061969365/zen-node-assets/actions/runs/45974682609)）

同一 runner、同一 WARP 出口 IPv4 `104.28.209.115`：

| 模板 | IPv6 出口 | chat |
|---|---|---|
| `warp` | 有 | 4/8 个 200 |
| `warp`（`WARP_FORCE_IPV4=1`） | 无 | 8/8 个 200 |
| `warp-wireproxy`（.16） | **有** | **8/8 个 200** |

**429 的真实机制**：按源 IP 计的免费额度。IPv4 走 Cloudflare 共享 NAT，可能刚好被用爆；
IPv6 是每个 WARP 账号独立的 `/128`，通常是干净额度。两者都可能成功，但 IPv6 提供了一条
独立通道。早先那次 12/12 对 0/12 的结论（"IPv6 是唯一变量"）只在那个已被用爆的 IPv4 上成立；
换一个干净的 IPv4，强制 v4 也能 8/8 成功。

## 9. 官方 sing-box 二进制在精简主机上 `ENOENT`

**现象**：`sing-box error: spawn /app/.zen/assets/sing-box ENOENT`，文件明明已下载、
checksum 也对；同机 `zen-direct` 起得来，唯独 sing-box 起不来。

**根因**：上游 `sing-box-<ver>-linux-amd64.tar.gz` 是 **glibc 动态链接**（`PT_INTERP
=/lib64/ld-linux-x86-64.so.2`，为附带的 `libcronet.so` 用 CGO 构建）。精简容器（如
ACLClouds 这类无 glibc loader 的沙箱）对缺 loader 的 ELF 恰好报 `ENOENT` 而不是
`EACCES`；GitHub Actions runner 和 fi15 都带 glibc，所以 CI 全绿、换台主机就炸。
`zen-direct` / `wgcf` / `wireproxy` / `cloudflared` / `curl` 都是静态二进制，不受影响。

**修复**：Release 里的 `sing-box` 换成上游 **`-linux-amd64-musl` 变体（完全静态，
无 PT_INTERP）**，功能集一致（openvpn-client / wireguard / tuic / reality 都在）。
`sha256sums.txt` 同步更新 —— 旧节点启动时 checksum 不匹配会自动重下，**不需要换
index.js**。CI 增加了静态二进制回归检查（任何带 PT_INTERP 的 ELF 都会 fail）。

## 版本对照

| 版本 | 内容 |
|---|---|
| `2026.11.27.5` | 自动 rotate（429 / egress / interval / maxrun） |
| `2026.11.27.6` | 子进程日志清理 |
| `2026.11.27.7` | NODE_TOKEN 固定，不再随机 |
| `2026.11.27.8` | 双栈 + 隧道内 DoH + 启动 chat 200 探测 + 429 grace |
| `2026.11.27.9` | warp 默认 `prefer_ipv6` |
| `2026.11.27.10` | wireproxy `[Resolve]`、更低内存默认、`/status.mem` |
| `2026.11.27.11` | 去掉 undici（`fetch` → `http`/`https`）、限制空闲 socket、`/status.mem.proc`（smaps_rollup / CodeSpace）；fi15 Node RSS 108→91 MiB |
| `2026.11.27.12` | 启动探测 12/8 次、探测超时 60s、`/status.egress.ip6` |
| `2026.11.27.13` | IPv6 探测备用域名换成 `api6.ipify.org` |
| `2026.11.27.14` | warp/vpngate 也上报 `egress.ip6`；新增 `mem-compare` / `ipv6-isolate` CI |
| `2026.11.27.15` | `WARP_FORCE_IPV4=1`（去掉 v6 Address/`::/0`，DNS `ipv4_only`） |
| `2026.11.27.16` | **修 wireproxy IPv6**：`Address` 合并成一行，netstack 拿到 v4+v6 |
| `2026.11.28.1` | 新模板 `vpngate-relay`（TUIC + VLESS Reality）/ `vpngate-cf`（CF Tunnel + WS） |
| `2026.11.28.4` | relay/cf：静态 curl 自供给、纯 Node TUIC 证书（去 openssl）、泄漏防护、逐入站降级 |
| `2026.11.29.1` | vpngate 同样获得 curl 自供给；Release `sing-box` 换 **musl 静态版**（见第 9 节） |

## 运维建议

- 公网节点用 `NODE_TOKEN` 覆盖默认值；默认值在公开仓库里。
- 更新走 `POST /_zen/node/v1/update`，会自动生成 `index.js.bak`；失败可 `/rollback`。
- 持续 429 且 rotate 无效时，换 VPNGate 模板，不要无限重注册 WARP。
- `/status` 现在包含 `mem`（Node RSS/heap + `proc` 的 smaps_rollup/CodeSpace +
  gateway/egress 子进程 RSS），`/status.egress.ip6` 是隧道 IPv6 回显，
  可直接观察内存和出口协议。

## 10 VPNGate 池不会自己更新（已修，2026.11.30.4）

旧行为：只有 `rotateVpngate()` 判定「池内全部烧完」才调用 `runVpngateSelect()` 重新拉 CSV 并全量重测。
`ROTATE_INTERVAL_SEC` 走的是 `rotate()` → 在**旧池里换一个**，不会重新探测。结果是一台跑了几天
的节点一直在用同一批早已劣化的免费节点。

现在：

- `VPNGATE_REFRESH_SEC`（默认 3600）：定时重新下载 CSV + 重测全部候选 + 换池。
- `VPNGATE_REFRESH_MIN_AGE_SEC`（默认 1800）：当前出口比这个年轻就跳过本次刷新，避免把健壮的节点白拆。
- `VPNGATE_REFRESH_MIN_POOL`（默认 1）：刷新后验证节点数低于此值则**保留旧池**，不降级。
- 刷新期间若 `verifyEgress()` 失败，自动回滚 `sb.json` 并重启 sing-box，保证出口不中断。
- 手动触发：`POST /_zen/node/v1/vpngate/refresh`；查看：`GET /_zen/node/v1/vpngate`。

附带修掉一个真实缺陷：`probe_and_select_vpngate.py` 把结果写到硬编码的 `/tmp/verified_nodes.json`，
而 `/tmp` 在容器重启后会被清空，导致重启后无池可轮换。现在选择完成后会复制到
`<LOG_DIR>/verified_nodes.json`，轮换优先读这个路径。

## 11 面板不支持环境变量时无法配置（已修，2026.11.30.6）

以前的全部配置都只能走环境变量，面板不提供该能力时 `CF_TUNNEL_TOKEN`、`RELAY_TCP_PORT`
之类无处可填，模板等于不可用。

现在启动时读取一个纯文本 `KEY=value` 文件，SFTP 编辑即可，不需要面板配合：

查找顺序（第一个存在的生效）：

1. `./.zen.env`
2. `<LOG_DIR>/config.env`
3. `./.zen/config.env`

规则：

- **真实环境变量优先**：面板支持变量时行为不变，且仍可覆盖文件。
- 支持 `#` 注释、引号包裹、行尾注释。
- 首次启动会在 `<LOG_DIR>/config.env` 写一份带注释的模板，列出所有可用键。
- `node.log` 会打印 `config file: <path> (N value(s) applied from M key(s))`，
  `/status` 的 `config` 字段给出实际生效的文件与键名。

同时把 `vpngate-cf` / `*-tunnel` 模板改成**默认开启隧道**：选模板即意图，
`CF_DISABLE=1` 才是关闭。此前要求额外 `CF_QUICK=1`，导致选了模板却没有
`cloudflared` 二进制、也没有任何链接输出。

## 12 VPNGate 换节点会擦掉 relay / cf 的入站（已修，2026.12.01.1）

`rotateVpngate()` 原来会**整份重写 `sb.json`**，只写回 `mixed-in` 一个入站。
于是每次 VPNGate 轮换，`relay-vless` / `relay-tuic` / `cf-ws` 全部消失，sing-box
重启后只剩 egress——表现就是「隧道时好时坏」「TUIC 突然连不上」。

现在改成打补丁：只替换 `vpngate-active` endpoint 与 `route.final`，其余入站、
outbound、路由规则原样保留，并打印 `VPNGate rotate preserved inbounds: ...`。

同时删掉了一段会在轮换时过滤 `cf-ws` 路由规则的代码——它删掉的正是让隧道能工作的那条规则。
