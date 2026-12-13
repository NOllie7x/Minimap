# Minimap 共享部署

共享部署必须由 HTTPS 反向代理或可信网关终止 TLS。Minimap 不自行签发证书，也不能在 `local` 身份模式下直接监听公网接口。

## 服务配置

```text
HOST=127.0.0.1
PORT=8765
MINIMAP_AUTH_MODE=trusted-header
MINIMAP_TRUSTED_HEADER_SECRET=<至少 32 字节随机值>
MINIMAP_ADMINS=admin-subject
MINIMAP_ALLOWED_ORIGINS=https://minimap.example.org
MINIMAP_ENABLE_HSTS=true
MINIMAP_RATE_LIMIT_REQUESTS=600
MINIMAP_RATE_LIMIT_WINDOW_SECONDS=60
```

若监听非回环地址但仍使用 `local` 模式，服务会拒绝启动。不得用 `MINIMAP_ALLOW_INSECURE_BIND=true` 暴露本地身份模式；该开关只用于明确隔离的临时测试。

## 网关签名

网关必须先认证用户，再覆盖客户端传入的同名请求头。每个请求使用当前 Unix 秒时间戳和唯一 nonce：

```text
subject = authenticated-user-id
timestamp = floor(Date.now() / 1000)
nonce = cryptographically-random-value
signature = hex(HMAC-SHA256(secret, subject + "\n" + timestamp + "\n" + nonce))
```

转发以下请求头：

```text
X-Authenticated-Subject: <subject>
X-Authenticated-Timestamp: <timestamp>
X-Authenticated-Nonce: <nonce>
X-Authenticated-Signature: <signature>
```

服务默认允许 300 秒时钟偏差，并在内存中记录已使用的 nonce。nonce 不能重复；网关不能把用户提供的身份或签名头直接透传。

受信任的本机 MCP 和 Worker 可以自行生成相同签名：

```text
MINIMAP_CLIENT_AUTH_MODE=trusted-header
MINIMAP_TRUSTED_HEADER_SECRET=<与服务端一致的值>
MINIMAP_ACTOR=<服务主体>
```

签名密钥允许持有者选择 `MINIMAP_ACTOR` 身份，因此只应提供给受信任的服务进程。浏览器和普通用户仍应通过网关认证，不能获得共享密钥。

## OIDC Bearer 令牌

API、MCP 和 Worker 也可以直接使用 OIDC Bearer JWT：

```text
MINIMAP_AUTH_MODE=oidc
MINIMAP_OIDC_ISSUER=https://identity.example.org
MINIMAP_OIDC_AUDIENCE=minimap-api
MINIMAP_OIDC_JWKS_URL=https://identity.example.org/.well-known/jwks.json
MINIMAP_OIDC_ALGORITHMS=RS256,ES256
```

服务会校验 JWT 的：

- JWKS 公钥签名
- `iss`
- `aud`
- `exp`
- 可选的 `nbf`
- 主体 claim，默认 `sub`

JWKS 默认缓存 300 秒；未知 `kid` 会触发一次立即刷新。默认身份主体使用 `sub`，不建议改用可能变化的邮箱或显示名。

MCP 和 Worker 客户端配置：

```text
MINIMAP_CLIENT_AUTH_MODE=oidc
MINIMAP_OIDC_TOKEN_FILE=C:\secure\minimap-token
```

令牌文件应为短期 access token，并由部署方的身份客户端负责刷新。不要提交令牌或日志中的 Authorization 头。

## 浏览器 OIDC 登录

配置 OIDC 客户端后，浏览器通过 Authorization Code + PKCE 登录：

```text
MINIMAP_OIDC_AUTHORIZATION_ENDPOINT=https://identity.example.org/authorize
MINIMAP_OIDC_TOKEN_ENDPOINT=https://identity.example.org/oauth/token
MINIMAP_OIDC_CLIENT_ID=minimap-browser
MINIMAP_OIDC_CLIENT_SECRET=<公共客户端可留空>
MINIMAP_OIDC_REDIRECT_URI=https://minimap.example.org/auth/callback
MINIMAP_OIDC_SCOPE=openid profile email
MINIMAP_OIDC_POST_LOGIN_PATH=/
MINIMAP_SESSION_SECRET=<至少 32 字节随机值>
MINIMAP_SESSION_COOKIE_SECURE=true
MINIMAP_SESSION_MAX_AGE_SECONDS=3600
```

身份提供方中登记的 redirect URI 必须与服务端配置完全一致。浏览器流程会：

1. 跳转 `/auth/login` 并生成 state 和 PKCE S256 challenge。
2. 在 `/auth/callback` 校验 state、交换授权码并验证 ID token。
3. 写入 HMAC 签名的 HttpOnly 会话 Cookie。
4. 通过 `/api/v1/auth/session` 返回当前主体和显示名。
5. 通过 `/auth/logout` 清除会话并重新登录。

会话 Cookie 默认 `SameSite=Lax`、`HttpOnly`；HTTPS redirect URI 默认启用 `Secure`。Bearer API 令牌使用 `MINIMAP_OIDC_AUDIENCE`，浏览器 ID token 使用 `MINIMAP_OIDC_CLIENT_ID` 作为 audience。

## 浏览器写请求

配置 `MINIMAP_ALLOWED_ORIGINS` 后，非 GET 请求的 `Origin` 必须精确匹配允许值。服务同时拒绝 `Sec-Fetch-Site: cross-site`。CLI 和 MCP 请求通常没有 `Origin`，仍然可用。

Minimap 当前不使用 Cookie 会话，因此认证不依赖 Cookie；Origin 检查是额外防护，不是身份验证替代品。

## 限流与响应头

- 每个主体和远端地址组合拥有独立固定窗口，响应包含 `X-RateLimit-*`。
- 超过限制返回 `429 RATE_LIMITED` 和 `Retry-After`。
- API 响应禁止缓存。
- 默认返回 CSP、`nosniff`、禁止 iframe、Referrer 和 Permissions Policy。
- `MINIMAP_ENABLE_HSTS=true` 时返回 HSTS；只在确认 HTTPS 部署稳定后启用。
- `/healthz` 和 `/readyz` 不要求身份，便于网关和服务管理器检查。

## 网络边界

1. Minimap 只监听网关可达的回环或内部地址。
2. 防火墙阻止客户端绕过网关直接访问 Minimap 端口。
3. 网关只接受 HTTPS，并覆盖而非追加身份请求头。
4. 网关限制请求体、连接数、超时和并发。
5. 数据目录、备份和 `.env` 不进入 Git，并限制为服务账号可读。

## 当前限制

- nonce 和速率限制保存在单进程内存中；多实例部署需要在网关或共享存储中实现全局限流和 nonce 防重放。
- 浏览器 OIDC 授权码/PKCE、签名会话与退出登录已内置。
- 多实例共享 SQLite 写负载不受支持；需要外部协调或 PostgreSQL 实现。
