# warp-wireproxy-paas —— 部署到 PaaS

面向「只能给你一个端口 + 环境变量、文件系统每次重建」的平台。相对 `warp-wireproxy` 改了四处，都是这类环境的直接后果。

## 相对 warp-wireproxy 的改动

| 改动 | 原因 |
|---|---|
| 捕获 `uncaughtException` / `unhandledRejection` | 面板上崩一次只是重启；PaaS 上崩一次是冷启动：重下 ~35 MB 资产 + 重注册 WARP，10~30 秒 |
| 未设 `NODE_TOKEN` 时生成随机口令，并**拒绝**内置默认口令 | 默认口令是公开仓库里的常量。公网主机上它等于把 `POST /_zen/node/v1/update` 敞开 |
| 识别平台自己的公网地址变量，并把链接 scheme 锁定为 `https` | 平台在 TLS 之后，节点只监听明文；`http://` 链接拨不通 |
| 启动时做 UDP 可达性探测，失败时在日志里点名原因 | WARP 是 UDP WireGuard。平台封 UDP 时，所有出口检查都会超时，看起来像「WARP 挂了」而实际是「这个平台载不动它」 |

## 平台支持情况

需要**能跑长期 Node 进程**的平台。Pxxl、Render、Railway、Koyeb、Fly、Zeabur 这类可以；只发静态文件的托管（SkyDrop 那种只认 `index.html`/`index.php` 的）不行——代理节点必须监听端口，静态托管不执行进程。

项目结构：

```
warp-wireproxy-paas/
├── index.js        单文件节点（约 90 KB）
└── package.json    main=index.js, scripts.start="node index.js"
```

无依赖，`npm install` 是空操作。

## 部署步骤

1. 把 `warp-wireproxy-paas/` 整个目录设为项目根。
2. 平台类型选 **Node.js / Web Service**（不要选 HTML、PHP、Static）。
3. 启动命令用 `npm start`；若平台不读 `package.json`，直接填 `node index.js`。
4. 设置环境变量：

   | 变量 | 必填 | 说明 |
   |---|---|---|
   | `NODE_TOKEN` | **建议** | 管理 API 口令。不设则每次启动随机生成，见启动日志 |
   | `PUBLIC_URL` | 可选 | 平台不注入域名变量时手动填；否则从第一个请求的 `X-Forwarded-Host` 学 |
   | `EGRESS_MODE` | 可选 | 默认 `auto`（走 WARP）。`direct` 仅用于排障 |
   | `ALLOW_DIRECT_FALLBACK` | 可选 | 默认 `0`。设为 1 会在 WARP 失败时用平台自身 IP 直连——等于泄露平台 IP，不建议 |

5. 平台端口填它自己注入的 `PORT`，应用侧已兼容 `PORT` / `SERVER_PORT` / `P_SERVER_PORT` / `KATABUMP_PORT`。

## 验证

```bash
curl https://<你的域名>/healthz
# {"ok":true,"state":"running"}

curl -H "Authorization: Bearer $NODE_TOKEN" \
     https://<你的域名>/_zen/node/v1/status
```

看 `status.paas`：

- `platform` —— 识别到的平台，`unknown` 说明这家用的变量名还没收录，不影响运行
- `udp.verdict` —— `indeterminate` 且 WARP 能连通才是正常；`blocked` / `send-failed` 说明平台封 UDP
- `coldStartMs` —— 冷启动到可用耗时
- `tokenIsPublicDefault` —— 必须是 `false`

再看 `status.egress.ip`：**必须不同于平台分配给你的出口 IP**。相同说明走了直连兜底，等于没代理。

## 三条必须知道的限制

**1. UDP 是硬前提。** WARP 走 UDP 2408。平台封 UDP 时 `wireproxy` 能启动、能本地监听，但每个出站请求都会超时。日志会写：

```
paas: UDP probe failed too -- this platform likely blocks outbound UDP,
which WARP (WireGuard over UDP 2408) cannot traverse.
A TCP-based egress template is required here.
```

这时该换 vpngate 系列（OpenVPN over TCP），不是继续调 WARP。

**2. 服务条款风险。** 这类平台通常自动检测 proxy / VPN 中继。Pxxl 的隐私政策原文：*"Pxxl automatically detects proxy relays, crypto mining, malware and resource abuse, and may stop a project or pause an account straight away"*。部署前应知情。

**3. 免费档额度。** 以 Pxxl 免费档为例：0.5 GB RAM、0.5 vCPU、50 GiB 出站/月。

- 内存：实测 `warp-wireproxy` 约 121 MB PSS，够用
- 出站：50 GiB 是真正的天花板，按实际用量估
- 文件系统：**每次冷启动都会重建**，所以要重新下载 `zen-direct`(10 MB) + `wireproxy`(10 MB) + `wgcf`(15 MB)，并重新走一遍 wgcf 注册。`/healthz` 在此期间已经是 200，所以平台探活不会失败

## 为什么每次重启都换一个 WARP 身份

`wireproxy.block.js` 每次启动都会删掉 `wgcf-account.toml` 并重新 `wgcf register`。这是刻意的：WARP 的免费额度按账号计，换身份能绕开已耗尽的配额。

代价是冷启动多花 5~10 秒，且出口 IP 每次不同。若要固定身份，需把账号文件持久化到平台提供的卷（若平台支持）。
