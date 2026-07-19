# KeyScope 安全模型

本文面向准备审查或部署 KeyScope 的维护者。KeyScope 默认是单用户、本机运行的兼容性检查工具，不是互联网凭据聚合服务。

## 资产与信任边界

需要保护的资产：

- 原始 API key；
- 代理用户名与密码；
- 本地主密钥和加密数据文件；
- 被探测 endpoint、模型列表和测试对话；
- 来源 URL 与授权声明。

信任边界：浏览器 UI 不应拿到已经持久化的原始 key 或代理认证。手工输入时，明文会在当前表单内存和一次本地请求中短暂存在；保存后只有本机 API 在发起出站请求时解密使用。来源页面、manifest、DNS、HTTP 上游及其所有响应都按不可信数据处理。操作者配置的代理端点属于显式受信任的网络边界，代理自身仍必须按部署要求限制可访问目标。

## 安全不变量

1. 只有 `KEYSCOPE_PUBLIC` 的完整合法记录能够进入导入候选集。
2. 普通正文中的 `sk-...`、Bearer token、代码块或日志片段不得触发采集。
3. API 列表和错误响应不得包含原始 key；仅允许掩码和单向 fingerprint。
4. 原始 key 不写日志，不放 URL/query string，不返回浏览器，不写明文数据文件。
5. 对来源 URL、base URL、所有重定向目标和 DNS 解析结果应用同一 SSRF 策略。
6. 默认只允许 HTTPS 和公网单播地址；实验开关必须显式启用。
7. 探测限并发、限时、限响应尺寸；`401/403` 不重试，`429` 不并发冲击。
8. 上游错误只映射到有限、安全的本地错误结构，不能回显请求头或完整响应正文。
9. 任何把当前 key 回显到 manifest label/授权说明、endpoint URL、模型 ID 或聊天响应的输入都必须丢弃、拒绝或脱敏，不能借“非 secret 字段”进入 store/UI。
10. 代理认证不得出现在 GET 响应、代理 URL、活动记录、异常消息或依赖 DEBUG 输出中；端点改变时不得把旧认证自动带到新代理。

## SSRF 检查清单

- 只接受绝对 `http:`/`https:` URL；默认拒绝 `http:`。
- 拒绝 URL userinfo 及非预期 scheme。
- 拒绝 `localhost`、`.localhost` 和明显的 metadata 主机名。
- 对 A/AAAA 全部结果检查；任一结果为 private、loopback、link-local、multicast、unspecified、reserved 或 documentation 范围时拒绝。
- IPv4-mapped IPv6 与混合/非标准 IP 文字形式必须归一化后检查。
- 禁止自动跟随重定向，或对每一跳重新执行完整检查并限制跳数。
- 防 DNS rebinding：连接使用已验证结果，或在连接阶段再次核对实际 remote address。
- `ALLOW_PRIVATE_TARGETS=true` 只用于隔离实验室；实现即使在该模式下也必须继续拒绝 link-local/metadata、reserved、unspecified 和 multicast 地址。

### 已知残余风险：DNS check/connect TOCTOU

当前实现会在每次请求和每一跳重定向前解析并检查全部 A/AAAA 记录，也默认拒绝私网与跨主机重定向。但 HTTP client 或代理在实际连接时可能再次解析主机名，当前实现没有把全部已检查 IP 可靠固定到连接，因此仍存在 DNS rebinding 的 check/connect 时间差。

默认部署通过“仅本机使用、只允许 HTTPS 公网目标、拒绝私网/metadata、禁止自动跨主机跳转”降低风险，但不能声称完全消除该 TOCTOU。需要处理不可信攻击者控制域名的高保证部署，应使用支持自定义 resolver/dispatcher 且能校验实际 remote address 的 HTTP client，或通过带目标 allowlist 的出站代理执行连接级策略。

### 已知残余风险：公网 hostname 与非标准端口

为兼容社区 OpenAI-compatible 网关，KeyScope 不内置公网 hostname allowlist，也允许 HTTPS 非标准端口。默认的 IP 范围、scheme、重定向、超时和响应尺寸策略能缩小影响，但不能阻止操作者把一个安全公网地址当作有限端口探测目标。

需要更严格出站控制的部署应在主机防火墙或出站代理中只允许获授权的 hostname/IP 与端口；不要用 `ALLOW_PRIVATE_TARGETS` 扩大范围。KeyScope 的应用层规则不能替代网络层 egress policy。

## 出站代理边界

- 只接受结构化的 `http` 或 `socks5` 配置，主机、端口和认证分字段校验；不接受操作者提交的完整代理 URL 或其他代理协议。
- 代理端点允许是回环或私网地址，这是为了兼容本机 Clash、sing-box、Tor gateway 等受信任代理；目标 URL 的 SSRF 检查仍独立执行。
- HTTP 代理对明文目标使用 absolute-form，对 HTTPS 目标使用 CONNECT。SOCKS5 使用客户端 DNS 解析后提交目标地址。
- HTTP CONNECT 代理仍可能根据 CONNECT hostname 自行解析实际目标，恶意或配置错误的代理可忽略应用预检。因此代理模式不会消除 SSRF/DNS TOCTOU，也不会自动扩大允许的目标范围。
- 认证只在内存中构造成 HTTP `Proxy-Authorization` 或 SOCKS5 RFC 1929 握手字段；任何含 userinfo 的代理 URL 都不得生成、持久化或记录。
- 启用代理时收到 `407 Proxy Authentication Required` 必须在网络层 fail closed 为固定本地错误，销毁原始响应，禁止其 header/body 继续进入 OpenAI 错误解析、store 或 UI。
- 代理 Agent 必须按单次请求创建并在响应消费后销毁，避免配置切换后复用旧端点或旧认证。
- 依赖库的 DEBUG namespace 必须保持关闭，并用带 sentinel 的回归测试验证 stderr 不含用户名、密码、Basic token、认证代理 URL 或反射头。

## 加密与标识

- 使用带认证的加密（例如 AES-256-GCM），每条记录使用随机 nonce/IV。
- ciphertext、nonce、auth tag 与版本号分别持久化，解密前验证结构和 tag。
- master key 必须恰好 32 bytes；环境变量使用 64 个 hex 字符表示。
- 掩码函数只保留少量前后字符；短 key 应完全遮蔽。
- 当前 fingerprint 使用完整 SHA-256 作为稳定去重标识，UI 可截短显示；它不包含原始 key，也不替代凭据加密。该设计假设 API key 具有足够熵；若以后支持低熵 token，应改用以独立密钥计算的 HMAC 以降低离线枚举风险。
- 禁止确定性加密；相同 key 两次加密应产生不同 ciphertext。
- 解密失败统一返回安全错误，不区分足以帮助 oracle 攻击的细节。
- API key 与代理认证使用不同的 AEAD 上下文/AAD；代理端点改变时旧认证默认清除，除非操作者显式重新填写。

## 日志与错误

推荐只记录 request id、动作、记录 id/fingerprint、状态分类、耗时和安全错误码。禁止记录 Authorization header、原始 key、完整 manifest、聊天正文和上游原始错误体。

同样禁止记录完整代理 URL、`Proxy-Authorization`、SOCKS5 用户名/密码、代理响应原始 header 和包含认证的 Agent 配置。即使设置了 `DEBUG=*`，代理依赖的调试命名空间也必须被显式排除。

异常栈只写受控开发日志；生产响应固定为 `{error:{code,message}}`。在加入新的 logger、telemetry、Sentry 或反向代理前，先验证 header/body 过滤策略。

## 部署检查

- [ ] 进程实际监听 `127.0.0.1`，没有被反向代理或端口转发暴露到公网。
- [ ] `.env`、`.data/`、日志与导出目录未进入 Git/备份共享。
- [ ] master key 权限仅当前用户可读，并有受控备份或明确的可丢失策略。
- [ ] `ALLOW_PRIVATE_TARGETS=false`、`ALLOW_HTTP_TARGETS=false`。
- [ ] 若启用代理，代理端点由操作者信任，代理侧只允许获授权的目标 hostname/IP/port，且配置页不会回显认证。
- [ ] UI 与 API 同源或有严格 CORS；有 CSRF/Origin 防护。
- [ ] 本地入口校验 `Host`，状态修改请求只接受本地 `Origin`。
- [ ] 高保证环境已在防火墙/出站代理配置获授权 hostname 与端口 allowlist。
- [ ] 请求体、下载体、模型列表、聊天输出均有限额。
- [ ] CSP、Helmet、安全响应头和依赖审计已启用。
- [ ] mock 测试覆盖成功、401、429、超时、畸形 JSON 与 key 不泄漏。
- [ ] 本地回归覆盖 HTTP、HTTPS CONNECT、SOCKS5/RFC 1929、配置迁移，以及 `DEBUG=*` 下代理认证不写 stderr。
- [ ] 不再需要的记录已删除，授权撤销流程已演练。

## 安全事件处置

若完整 key 出现在 UI、日志、Git、issue 或导出中：

1. 立即停止探测，隔离相关日志/构建产物；
2. 通知资源所有者吊销并轮换凭据；
3. 删除本地记录与泄漏副本，保留不含秘密的事件证据；
4. 检查访问日志与上游计费/调用记录；
5. 修复泄漏路径并增加回归测试后再恢复使用。

安全报告中只提供 fingerprint、复现步骤和脱敏证据，绝不要附原始 key。
