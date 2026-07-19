# KeyScope

KeyScope 是一个 **local-first** 的 OpenAI-compatible 凭据整理与兼容性检查面板。它只从操作者明确指定的页面或 manifest 中读取带有 `KEYSCOPE_PUBLIC` 声明、且明确捐赠给兼容性测试的测试凭据；随后可列出模型、判断接口状态，并用选中的可用凭据发起一次对话测试。

> KeyScope 不是“扫 key”工具。它不会从普通正文、代码片段、日志或历史页面中按 `sk-...` 等模式搜集疑似凭据，也不应用于未授权网站、泄露数据、第三方账户或付费资源。只有资源所有者明确公开捐赠，或你对目标和凭据拥有授权时，才可导入和探测。

## 功能

- 定向读取操作者给出的论坛页面或 JSON manifest。
- 读取前检查 `robots.txt`，限制同主机重定向、响应大小、超时和同主机请求间隔。
- 仅接受显式 `KEYSCOPE_PUBLIC` 记录；页面中的普通疑似 key 文本会被忽略。
- 将 OpenAI-compatible base URL 规范化，避免重复 `/v1` 或路径拼接错误。
- 调用 `GET /v1/models` 探测模型与凭据状态。
- 区分成功、认证失败、限流、超时和网络错误；`429` 不会被误判为无效 key。
- 对选中的可用记录调用 `POST /v1/chat/completions` 做人工对话验证。
- 可为采集、模型探测和对话统一配置 HTTP 或 SOCKS5 出站代理；HTTP 模式支持普通代理转发与 HTTPS CONNECT。
- 代理认证与 API key 一样使用 AES-256-GCM 加密保存，浏览器只会看到 `hasAuthentication` 状态，不会取回用户名或密码。
- 手工导入时原始 key 会在当前表单内存中短暂存在；保存后列表/UI 只接收掩码与 fingerprint，探测和对话由服务端解密使用。
- 静态阻止私网、回环、链路本地、云 metadata 等 SSRF 目标；HTTP 和私网实验目标默认关闭。

## 范围边界

允许：

- 你本人拥有的 endpoint 和 key；
- 资源所有者以 `KEYSCOPE_PUBLIC` 明确捐赠给兼容性测试的凭据；
- 本机 mock server、CTF 或隔离实验室中的测试数据。

不允许：

- 从普通帖子、代码仓库、日志、粘贴站或搜索结果中寻找“可能可用”的 key；
- 对来源不明、疑似泄露或撤回授权的凭据发请求；
- 绕过限流、计费、权限、地域或服务条款；
- 将服务监听到公网，或把 `.data/`、`.env`、日志和导出文件提交到版本库。

发现来源不再明确授权时，应立即在 KeyScope 中删除对应记录并通知资源所有者轮换/吊销凭据。

## 技术栈与数据流

- Web：React + Vite
- API：Express + TypeScript
- 本地存储：`.data/`（已加入 `.gitignore`）
- 凭据展示：掩码 + 稳定 fingerprint
- 凭据静态保护：本地主密钥派生的认证加密
- 出站网络：Direct / HTTP proxy / SOCKS5 proxy

```text
手工指定 URL / manifest
        │
        ▼
URL 安全校验 ──► 读取内容 ──► 只解析 KEYSCOPE_PUBLIC
                                      │
                                      ▼
                              加密后写入本地存储
                                      │
                         ┌────────────┴────────────┐
                         ▼                         ▼
                  GET /v1/models          POST /v1/chat/completions
                         │                         │
                         └────────────┬────────────┘
                                      ▼
                            UI 仅显示掩码和结果
```

## 快速启动

要求 Node.js 22 或更高版本。

Linux/VPS 推荐先确认版本；如果当前还是 Node 18，先切到 Node 22 再安装依赖：

```bash
node -v
nvm install 22
nvm use 22
node -v
npm ci
```

```powershell
npm install
Copy-Item .env.example .env
npm run dev
```

浏览器打开 `http://127.0.0.1:5173`。开发 API 默认监听 `http://127.0.0.1:8787`，Vite 会代理 `/api`。

生产构建与本地启动：

```powershell
npm run check
npm test
npm run build
npm start
```

完成构建后，`npm start` 会在同一个回环端口提供 `dist/client` 与 `/api`；默认打开 `http://127.0.0.1:8787`。

监听地址在入口代码中固定为 `127.0.0.1`，不接受环境变量覆盖。本项目按单用户本机工具设计，不提供公网监听或多租户隔离。

## Docker 部署

仓库提供 multi-stage Node.js 22 镜像和 Compose 配置。运行时使用非 root 用户、只读根文件系统、移除 Linux capabilities，并且只把服务发布到宿主机的 `127.0.0.1`。加密数据和自动生成的 `master.key` 持久化在 `keyscope_data` volume 中。

```powershell
docker compose build
docker compose up -d
docker compose ps
```

健康检查访问容器内的 `GET /api/health`。状态变为 `healthy` 后，浏览器打开 `http://127.0.0.1:8787`。查看日志或停止服务：

```powershell
docker compose logs -f keyscope
docker compose down
```

`docker compose down` 不会删除数据 volume；只有明确执行 `docker compose down --volumes` 才会删除持久化的凭据、设置和自动生成的主密钥。

非敏感选项可在启动前通过 shell 环境变量覆盖，例如 `$env:KEYSCOPE_PORT = "8791"`；`KEYSCOPE_PORT` 应使用 `1024`–`65535` 范围内的纯数字端口。若需要自行管理主密钥，请在 shell 或未提交的 Compose `.env` 中设置 `KEYSCOPE_MASTER_KEY`，不要把真实值写进 `compose.yaml`、镜像或 Git。未设置时服务会在持久化 volume 中安全生成主密钥。

```powershell
$env:KEYSCOPE_MASTER_KEY = node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('hex'))"
docker compose up -d --build
```

Compose 默认保持 `ALLOW_PRIVATE_TARGETS=false` 与 `ALLOW_HTTP_TARGETS=false`。即使通过 HTTP/SOCKS5 代理出站，也不要在非隔离环境中放开这两个 SSRF 防护选项。若改用 bind mount，目录必须可由容器内 UID/GID `1000:1000` 写入；默认 named volume 已自动处理权限。

## `KEYSCOPE_PUBLIC` 格式

### 论坛/HTML 内联记录

记录必须由独占一行的 `KEYSCOPE_PUBLIC` 开始，后面紧跟一个 JSON 对象。缺少声明、JSON 无效、字段缺失或只有疑似 key 文本时都会被忽略。

```text
KEYSCOPE_PUBLIC
{
  "name": "Example donated endpoint",
  "baseUrl": "https://api.example.invalid/v1",
  "apiKey": "sk-keyscope-example-NOT-REAL-000000000000",
  "authorization": "Explicitly donated for KeyScope compatibility testing only"
}
```

### JSON manifest

```json
{
  "schemaVersion": 1,
  "declaration": "KEYSCOPE_PUBLIC",
  "entries": [
    {
      "name": "Example donated endpoint",
      "baseUrl": "https://api.example.invalid/v1",
      "apiKey": "sk-keyscope-example-NOT-REAL-000000000000",
      "authorization": "Explicitly donated for KeyScope compatibility testing only"
    }
  ]
}
```

字段：

| 字段 | 必需 | 说明 |
| --- | --- | --- |
| `schemaVersion` | manifest 必需 | 当前为 `1` |
| `declaration` | manifest 必需 | 必须精确为 `KEYSCOPE_PUBLIC` |
| `entries` | manifest 必需 | 捐赠记录数组 |
| `name` | 是 | 便于操作者识别的名称，不应包含秘密 |
| `baseUrl` | 是 | OpenAI-compatible 根地址；纯 origin 可省略 `/v1`，带网关路径前缀时应提供完整版本路径（如 `/openai/v1`） |
| `apiKey` | 是 | 明确捐赠的测试凭据；禁止放真实生产 key 到示例或 issue |
| `authorization` | 是 | 资源所有者的明确授权用途说明 |

仓库中的 [`fixtures/public-board.html`](fixtures/public-board.html) 与 [`fixtures/public-manifest.json`](fixtures/public-manifest.json) 只包含不可用的 `NOT-REAL` 测试值。

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `8787` | API 监听端口 |
| `KEYSCOPE_DATA_DIR` | `.data` | 本地加密数据与自动生成主密钥目录 |
| `KEYSCOPE_MASTER_KEY` | 自动创建 | 可选，64 个 hex 字符（32 bytes）。未设置时写入 `.data/master.key` |
| `ALLOW_PRIVATE_TARGETS` | `false` | 仅隔离实验室使用；允许私网/回环目标会扩大 SSRF 风险 |
| `ALLOW_HTTP_TARGETS` | `false` | 仅本机 mock/隔离实验室使用；公网凭据必须走 HTTPS |
| `PROBE_TIMEOUT_MS` | `12000` | 模型与聊天请求超时（毫秒） |
| `CRAWL_TIMEOUT_MS` | `15000` | 定向读取页面超时（毫秒） |
| `MAX_PROBE_CONCURRENCY` | `3` | 批量探测并发上限 |
| `CRAWL_MAX_BYTES` | `1048576` | 单个来源页面最大响应 bytes |
| `PROBE_MAX_BYTES` | `2097152` | 模型/聊天响应最大 bytes |
| `CRAWL_MIN_INTERVAL_MS` | `1000` | 对同一来源主机的最小请求间隔 |
| `MAX_REDIRECTS` | `3` | 来源读取最大同主机重定向次数；探测不跟随重定向 |

生成自管主密钥的示例（不要粘贴到聊天、issue 或日志）：

```powershell
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

修改 `KEYSCOPE_MASTER_KEY` 后，旧密文无法再解密。轮换前先删除旧记录或按实现提供的迁移流程处理；不要直接丢失 `.data/master.key`。

## 操作说明

1. 如需代理，在“网络代理”中选择 HTTP 或 SOCKS5，填写主机和端口；代理位于本机时可直接填写 `127.0.0.1`。Direct 会停用但保留已有配置，只有危险区的“删除配置”才会永久移除端点与认证。
2. 在“来源”中输入一个你有权访问且明确包含 `KEYSCOPE_PUBLIC` 的 HTTPS 页面或 JSON manifest URL；也可以在“凭据”页手工导入已授权记录。
3. 运行采集前复核来源 URL、授权说明和默认 endpoint；采集结果会显示发现、导入、重复与拒绝数量，不要继续处理来源不明的数据。
4. 导入后，列表只应出现掩码 key 和 fingerprint；若 UI、日志或错误信息出现完整 key，请停止使用并提交安全问题。
5. 选择一条或多条记录执行“模型探测”。探测只调用 [`GET /v1/models`](https://developers.openai.com/api/reference/resources/models/methods/list)，不会请求模型生成文本，因此不产生 completion token；成功响应会展示模型，`401/403` 标记认证/权限失败，`429` 标记限流或额度状态，不代表 key 一定无效。
6. 仅对已确认可用且获授权的记录打开“对话测试”，选择模型并发送最小测试提示词。对话使用广泛兼容的 [`POST /v1/chat/completions`](https://developers.openai.com/api/reference/chat-completions/overview)，这一步会产生模型用量。
7. 完成后删除不再需要的记录；若授权被撤销，立即停止探测并让所有者轮换 key。

### 代理说明

- HTTP 代理端点使用 `http://host:port` 语义；对 HTTPS 目标通过 CONNECT 建立隧道。
- SOCKS5 使用客户端 DNS 解析模式。无论是否启用代理，目标 URL 仍先经过原有 scheme、DNS、私网地址、重定向、超时和响应大小检查。
- 代理主机是操作者明确配置的受信任网络边界，因此允许使用回环或私网地址；这不会自动放开目标地址的 `ALLOW_PRIVATE_TARGETS` 或 `ALLOW_HTTP_TARGETS`。
- 配置了认证后，API 的 GET 响应只返回 `hasAuthentication: true`。用户名、密码、含认证的代理 URL 和 Basic token 不会写入明文 store、活动记录或错误响应。
- HTTP CONNECT 代理仍可能自行解析目标域名。高保证部署必须在代理侧配置目标 hostname/IP/port allowlist；应用侧预检不能替代代理的出站策略。

### OpenAI-compatible 兼容说明

KeyScope 故意使用许多第三方兼容实现都支持的 Models 与 Chat Completions 形状。聊天请求优先发送当前字段 `max_completion_tokens`；若兼容服务明确因该字段返回参数错误，最多以旧字段 `max_tokens` 回退一次，不对认证失败或限流重试。

OpenAI 官方仍支持 Chat Completions，但对全新的 OpenAI 原生应用推荐 [Responses API](https://developers.openai.com/api/docs/guides/migrate-to-responses)。KeyScope 的目标是检查第三方 OpenAI-compatible 接口，不是提供新的 OpenAI 应用 SDK，因此暂不把 `/v1/responses` 作为最低兼容要求。

## API

所有成功响应统一为 `{ "data": ... }`，失败响应为：

```json
{
  "error": {
    "code": "STABLE_ERROR_CODE",
    "message": "适合显示给用户、且不含原始 key 的错误信息"
  }
}
```

公开 API 不会在响应中返回完整 key。开发和自动化客户端应依赖稳定的 `error.code`，不要解析 `message`。

| Method | 路由 | 用途 |
| --- | --- | --- |
| `GET` | `/api/health` | 本地服务与 store version 健康检查 |
| `GET` | `/api/overview` | 来源、凭据、状态、模型与近期活动汇总 |
| `GET` | `/api/activity?limit=50` | 脱敏活动列表 |
| `GET` | `/api/settings/proxy` | 读取代理安全摘要，不返回认证内容 |
| `PUT` | `/api/settings/proxy` | 保存、启用或停用 HTTP/SOCKS5 代理；空认证字段会保留已有密文 |
| `DELETE` | `/api/settings/proxy` | 永久删除代理端点和加密认证 |
| `GET` | `/api/sources` | 来源列表 |
| `POST` | `/api/sources` | 新建一个明确授权的定向来源 |
| `PATCH` | `/api/sources/:id` | 修改来源名称、URL、默认 base URL 或启用状态 |
| `DELETE` | `/api/sources/:id` | 删除来源；已导入凭据会解除来源关联 |
| `POST` | `/api/sources/:id/collect` | 读取单个来源并解析显式声明 |
| `POST` | `/api/sources/collect` | 依次读取全部启用来源 |
| `GET` | `/api/credentials` | 凭据列表，可用 `status`、`sourceId` 查询；只返回 mask/fingerprint |
| `POST` | `/api/credentials/import` | 手工导入明确授权记录，必须传 `authorized: true` |
| `POST` | `/api/credentials/probe` | 传 `ids` 或 `all: true` 批量探测模型 |
| `POST` | `/api/credentials/:id/probe` | 探测单条记录 |
| `DELETE` | `/api/credentials/:id` | 删除单条凭据 |
| `POST` | `/api/chat` | 使用已保存的凭据执行一次 Chat Completions 测试 |

`/api/stats`、`/api/sources/run-all`、`/api/sources/:id/run`、`/api/credentials/probe-batch` 是同功能兼容别名。

代理配置示例：

```json
{
  "enabled": true,
  "protocol": "socks5",
  "host": "127.0.0.1",
  "port": 1080,
  "username": "optional-user",
  "password": "optional-password"
}
```

`username` 与 `password` 必须同时提供；两者都省略时会保留同一代理端点已经保存的认证，传 `clearAuthentication: true` 会仅清除认证。切换 `protocol`、`host` 或 `port` 时，服务端会默认丢弃旧端点的认证，避免凭据误发。

手工导入示例（只使用不可用测试值）：

```json
{
  "authorized": true,
  "entries": [
    {
      "label": "Local fixture",
      "baseUrl": "https://api.example.invalid/v1",
      "key": "sk-keyscope-api-example-NOT-REAL-000000000000"
    }
  ]
}
```

对话测试示例：

```json
{
  "credentialId": "00000000-0000-4000-8000-000000000000",
  "model": "fixture-chat-model",
  "messages": [{ "role": "user", "content": "Reply with OK only." }],
  "maxTokens": 16
}
```

## 威胁模型

KeyScope 重点防止以下风险：

- **误采集**：只解析显式声明，不扫描普通正文中的 secret-like 文本。
- **UI/日志泄漏**：列表、错误和状态只使用 mask/fingerprint；上游错误正文不会原样透传。
- **本地静态泄漏**：key 以认证加密形式保存，主密钥与数据文件不进 Git。
- **代理认证泄漏**：认证字段独立加密，API 只返回布尔状态，并强制关闭可能输出代理 URL、认证头或握手字段的依赖调试命名空间。
- **SSRF**：限制 scheme，解析并拒绝危险 IP 范围，对重定向和 DNS 解析保持校验。
- **本地 Web 攻击面**：入口固定回环地址，校验 `Host`，并拒绝来自非本地 `Origin` 的状态修改请求。
- **无限探测**：并发、超时和操作者触发限制；不重试认证失败，不以重试绕过 `429`。
- **恶意上游**：限制响应尺寸与解析内容；把模型名和错误文本视为不可信输入。

不在本项目保证范围内：已被控制的本机、能读取进程内存的攻击者、恶意管理员、浏览器扩展、系统级键盘记录、公开部署的多租户隔离、部署方的公网 hostname/port allowlist，以及上游服务自身保存的请求内容。详细控制、DNS/端口残余风险与上线检查见 [`docs/SECURITY.md`](docs/SECURITY.md)。

## 开发与测试

```powershell
npm run check
npm test
```

测试使用本机 mock OpenAI server 和明确的不可用 fixture，不应访问互联网。任何新增 parser 行为都必须继续满足：没有精确、完整 `KEYSCOPE_PUBLIC` 声明的 key 永远不会被提取。

## 许可证与责任

仅将本项目用于你拥有或获得明确授权的系统与凭据。资源所有者可以随时撤销捐赠；操作者负责遵守授权范围、服务条款、计费限制和适用法律。
