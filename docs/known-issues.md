# 已知问题与修复记录

## VPNGate 探测：三处叠加的失效原因（已修，2026.12.01.9）

表面现象是「探测说节点是活的，启动就 429/502」，实际是三处独立问题叠加。

### 1. 探测预算被砍

`_build/vpngate.block.js` 里的 `PANEL_HOST` 分支把阶段二并发从 20 降到 **4**、
候选从 35 降到 10。4 个 worker 在几十个候选里几乎撞不到一个 200 节点，
于是每次都落到兜底分支。

修复：预算恢复 35 / 20 / 50，不再按 `PANEL_HOST` 收缩。

### 2. 兜底把坏节点写进池子

selector 拿不到 200 节点时，原逻辑会把**刚刚被自己拒绝**的节点（HTTP 429）
写进 `verified_nodes.json` 并生成配置。主流程读到这些节点，启动必然 429。

修复：0 个 200 节点时**直接返回失败**并清空旧池，不再兜底。

### 3. 轮换只看端口

`rotateVpngate()` 用 `waitTcp(EGRESS_PORT)` 判断成功。端口监听 ≠ 能出网，
所以坏节点被反复判为 `ok=true`，然后在下一个请求上 502。

修复：轮换后调用 `verifyEgress()` 真发一次请求，失败则按 key 标记 burned。

### 4. 429 是会话级额度

`opencode.ai` 的免费额度绑定 session，不是出口 IP。原来一遇 429 就轮换节点
（36 秒重下 CSV + 重新探测），通常落到同样耗尽的节点，形成死循环。

修复：先 `resetGatewaySession()` 清空会话并重启 gateway，`BOOT_SESSION_RESETS`
次（默认 3）用完才换节点。被丢弃的会话 id 追加到 `poison_archive.txt`。

### 5. 线程受限的容器

面板容器报 `can't start new thread` 时，原逻辑降级成**串行**探测：
35 个候选 × 30 秒 = 永远跑不完，一个 200 都拿不到。

修复：改成**分波探测**，线程不够就把批次减半（20 → 10 → 5 …），
而不是退化成串行。

### 6. 修好的 selector 到不了已有主机

`ensureTemplateAssets()` 定义了却**从未被调用**。`ensureAsset()` 只在文件缺失
或 checksum 不匹配时才重新下载，所以一台主机永远保留首次安装的旧 selector。

修复：每次 `runVpngateSelect()` 开头都调用 `ensureTemplateAssets()`。

### 验证方式

- `scripts/check-session-reset.js`：断言会话被清空、id 被归档、gateway 重启一次。
- `scripts/check-undefined.js`：拼接块里的常量名拼错（如 `CF_WS_DIRECT_PATH`）会让构建失败。
- CI 断言探测预算、无兜底、轮换验活、selector 刷新都在。

---

## 面板不支持环境变量时怎么改配置

写 `<LOG_DIR>/config.env`（首次启动会自动生成带注释的模板），键值同环境变量。
真实环境变量优先。改完重启进程生效。
