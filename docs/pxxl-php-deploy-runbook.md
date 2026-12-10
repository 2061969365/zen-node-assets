# Pxxl PHP 节点部署 Runbook（flash.pxxlspace.cv）

> 目的：下次用最短路径把 `php-relay/index.php` 部署成 Pxxl 上的 PHP 节点。
> 结论先行：**Pxxl 的 SpaceDrop/静态项目无法可靠“原地替换”代码，必须“删掉整个项目 → 新建 Pxxl Drop 项目 → 上传 zip”**。
> 本文记录 2026-12-10 实跑的完整流程与踩坑。

---

## 0. 当前线上事实（2026-12-10 实跑）

| 项 | 值 |
|---|---|
| 域名 | `https://flash.pxxlspace.cv` |
| 项目名 | `flash`（Pxxl Drop，PHP 8.4，Europe West） |
| 控制台 | `https://app.pxxl.app`（登录 john bond / xia2061969365@outlook.com） |
| 浏览器 | Edge「主edge」实例 `71be175b`（bsk daemon） |
| 部署包 | `F:\worker\dist\pxxl-php-node.zip` |
| 包大小 | `23,140 B` |
| 包 sha256 | `80831fe5aee103a88c2b6dd365cfbd202ee37e26e48281a2ed8808a2b089b342` |
| 构建指纹 | `RELAY_BUILD = 2026.12.10.4-loopfix`（`/health` 里 `"build"` 字段） |
| 源码仓库 | `2061969365/zen-node-assets`，分支 `experiment/opencode2api-merged` |
| 源码路径 | `php-relay/index.php`（+ `scripts/check-php-relay.py`） |

**判定“新版是否已上线”的铁证**：`GET /health` 的 JSON 必须含
`"build":"2026.12.10.4-loopfix"`。没有这个字段 = 跑的是旧代码，没部署成功，别再换包重试。

---

## 1. 产物构建（本地，改完 index.php 后）

```powershell
$m = 'F:\worker\zen-node-assets-o2a-merge'
Set-Location $m
# 1) 静态校验（括号平衡 + 关键契约断言），必须 exit=0
python scripts/check-php-relay.py
# 2) 打包：zip 内只有 index.php，行尾统一 LF
python - <<'PY'
import zipfile, pathlib, hashlib
src = pathlib.Path(r'F:\worker\zen-node-assets-o2a-merge\php-relay\index.php').read_bytes().replace(b'\r\n', b'\n').replace(b'\r', b'\n')
out = pathlib.Path(r'F:\worker\zen-node-assets-o2a-merge\php-relay\index.zip')
with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as z:
    z.writestr('index.php', src)
print('zip', out.stat().st_size, hashlib.sha256(out.read_bytes()).hexdigest(), 'php', len(src))
PY
# 3) 同步到发布目录
Copy-Item "$m\php-relay\index.zip" 'F:\worker\dist\pxxl-php-node.zip' -Force
# 4) 记录大小/sha
Get-Item 'F:\worker\dist\pxxl-php-node.zip' | Select-Object Length,LastWriteTime
(Get-FileHash 'F:\worker\dist\pxxl-php-node.zip' -Algorithm SHA256).Hash.ToLower()
```

> PowerShell 里没有 heredoc，`python - <<PY` 只在 bash 下用；单独执行时把 Python 写成文件或用 `@' ... '@ | python -`。

---

## 2. 浏览器自动化的硬限制（关键）

- bsk 的 `upload` 对 Pxxl 上传 input 全部失败：`-32000 Not allowed`（`DOM.setFileInputFiles` 被浏览器拒绝）。
  - 直接点上传按钮拦截隐藏 input → 失败
  - `--mode drop` 拖拽 → `-32602 Not allowed`
  - `--selector 'input[type=file]' --mode input` → `-32000 Not allowed`
  - 换盘符（F: → `%TEMP%` C:）→ 仍失败
- 页面里**确实有** `input[type=file]`（`accept=".zip,.html,.htm,.php"`, `display:none`），但自动挂载被 Chromium 策略拒绝。
- **结论：文件选择必须人工完成**，用 `bsk request-help` 把这一步交给本机用户，不要反复重试 upload。

---

## 3. 一键部署流程（删除整个项目 → 新建）

前提：bsk daemon 在跑；Edge「主edge」已登录 Pxxl。

### 3.0 起 daemon（若未起）

```powershell
$env:BSK_AUTO_START = '0'
# 用托管后台任务启动（不要 nohup/Start-Process）：
#   bsk daemon start --foreground   (run_in_background)
# 然后在独立调用里验证：
bsk status --json
bsk browsers
```

### 3.1 打开控制台并进入项目

```powershell
$env:BSK_AUTO_START = '0'
bsk open "https://app.pxxl.app" --browser 71be175b --focus --scope pxxl
# 顶部导航 Projects → 点 Flash 卡片进入项目
```

> PowerShell 里快照引用 `@e3` 会被当 splat，**必须加引号并用 `--ref`**：`bsk click --ref '@e3'`。

### 3.2 删除整个项目

1. 项目内点 `Settings` → 左栏 `Danger zone`。
2. 点 `Delete project`。
3. 出现“Type flash to confirm”输入框，用 `bsk plan` 原子填值+点删除（React 受控输入靠 plan 才可靠）：

```powershell
$env:BSK_AUTO_START = '0'
$j = bsk sync --scope pxxl --json | ConvertFrom-Json
$steps = '[{"action":"fill","ref":"@e345","value":"flash"},{"action":"click","ref":"@e347"}]'
bsk plan --steps $steps --wait-timeout-ms 6000 --scope pxxl
```

4. 几秒后回到 Overview，`My Projects 0 / 5`、`No projects yet` = 删除成功。
   > 注意：删除后 VOM 有时仍是旧页缓存，**以 Overview 计数为准**，或直接截图确认。

### 3.3 新建 Pxxl Drop 项目并上传

```powershell
$env:BSK_AUTO_START = '0'
# Overview 空状态点 Create New Project
# Step 1 选 “Pxxl Drop  Drag a local archive or static build”
# Step 2 是上传区
```

5. Step 2 上传区自动挂载会失败，**改用 request-help 让人工拖入 zip**：

```powershell
$env:BSK_AUTO_START = '0'
bsk request-help --session srsk --scope pxxl --target '@e540' --timeout 300s `
  --title '请选择要上传的包' `
  --prompt '请点上传区选择 F:\worker\dist\pxxl-php-node.zip（23,140 B），选好后点完成。'
```

   出现 `outcome=continued` 且 VOM 显示 `pxxl-php-node.zip · 22.6 KB`、`Continue` 变可点 = 上传成功。

6. 点 `Continue` 进入 Step 3。

### 3.4 设置项目名 + 部署

7. Step 3 项目名默认 `pxxl-php-node`（域名会是 `pxxl-php-node.pxxlspace.cv`）。**改成 `flash`**，让 Live 地址恢复 `https://flash.pxxlspace.cv`：

```powershell
$env:BSK_AUTO_START = '0'
$j = bsk sync --scope pxxl --json | ConvertFrom-Json
bsk fill --value "flash" --ref '@e589' --observation $j.observation_id --scope pxxl
# 校验：VOM 的 “Live at https://flash.pxxlspace.cv”
```

8. 点 `Deploy Project` 触发构建（若报 “native input clock could not be calibrated”，同步后**重试一次**即可）。
9. 部署日志：`Packaged image ... Build finished in 2.2s` → `Build artifact offloaded to Pxxl Edge` → 约 2–3 分钟后变 `Deployed · 2m30s`。

---

## 4. 部署后验证（必须做）

```powershell
$base='https://flash.pxxlspace.cv'
# 1) 指纹：必须包含 build=2026.12.10.4-loopfix
& curl.exe --ssl-no-revoke -sS -m 20 "$base/health"
# 2) 时延：/health 与 /status 必须 <5s（旧版 24s → FPM SIGKILL；新版应有截止）
& curl.exe --ssl-no-revoke -sS -m 20 -o NUL -w "/status %{http_code} %{time_total}`n" "$base/status"
& curl.exe --ssl-no-revoke -sS -m 20 -o NUL -w "/health %{http_code} %{time_total}`n" "$base/health"
# 3) 本地探活
& curl.exe --ssl-no-revoke -sS -m 12 "$base/healthz"
```

通过标准：
- `/health` JSON 含 `"build":"2026.12.10.4-loopfix"`
- `/status`、`/health` 单次 < 5s（不再 20+ 秒）
- 等 relay boot 完成（usque + opencode2api）后 `/health` 变 200 `"status":"running"`，`/healthz` 为 `gateway:up, warp:up`
- 面板不再出现 FPM `signal 9 (SIGKILL)`、`boot complete` 不再每 30–70 秒循环

---

## 5. 为什么必须“删项目重建”

- 该 Pxxl 项目是 **Pxxl Drop（静态/PHP 上传）**，`Redeploy` / `Rebuild same commit` 会**从已存的旧 artifact 重建**，不会读取新上传的 `index.php`；曾出现“上传新包但线上仍是旧代码，`/status` 稳定 24s”。
- 部署历史里没有“删除单条 deployment”，只有项目级 `Delete project`。
- 因此唯一可靠路径 = 删整个项目 → 新建 → 上传当前 zip。

---

## 6. 本次踩坑清单（下次直接避）

1. **别信任“上传成功”**：以 `/health` 的 `"build"` 指纹为准。
2. **别用 upload 自动化**：直接走 request-help 人工选文件。
3. **PowerShell 引号**：`@eNN` 必须 `--ref '@eNN'`；`fill` 要 `--value`；`plan` 用来一次性填值+点击。
4. **删除确认**：用 `bsk plan` 填 `flash` + 点 `Delete project permanently`；删完以 Overview `0 / 5` 为准。
5. **域名**：新建时项目名必须写 `flash`，否则域名变 `pxxl-php-node.pxxlspace.cv`，面板指向会断。
6. **部署耗时**：构建 2s，但 rollout/接域名约 2–3 分钟；中途域名显示 `No project is serving` 是正常。
7. **旧版 30s SIGKILL 根因**：`gateway_http()`/`gateway_post_json()` 读循环只在 `fread===false` 退出，流超时返回空串且 `feof` false → 挂到 FPM `request_terminate_timeout`。已在 `09d1e9c` 用墙钟截止 + `stream_get_meta_data()['timed_out']` 修复，并用 `3.0s` 上限的 `/healthz` 探针。

---

## 7. 版本/指纹对照

| RELAY_BUILD | 含义 |
|---|---|
| （无 `build` 字段） | 旧代码，未部署或回滚 |
| `2026.12.10.4-loopfix` | 当前：loop 截止修复 + 热路径缓存出口 + `build` 指纹 |

源码提交（`experiment/opencode2api-merged`）：
- `d505b62` 不在 egress 不确定时杀就绪网关
- `dc26b15` boot 改 detached CLI worker（避 FPM SIGKILL）
- `422580a` 解析 CLI php 二进制（非 php-fpm）
- `b7c84ed` chat probe 改 detached worker
- `dae9bb5` `/health` `/status` 改用 cached_egress（不现查）
- `09d1e9c` gateway_http/post 读循环截止 + 热路径 `/healthz` 3.0s
- `5bda60b` 加 `RELAY_BUILD` 指纹
