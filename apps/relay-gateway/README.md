# Agent Hub 独立中继服务（`@codex-manage/relay-gateway`）

独立可部署的零明文、多房间隔离中继网关与可选基础 STUN 服务，遵循 [docs/design/relay-mode-v1.md](../../docs/design/relay-mode-v1.md)。

## 快速启动

```bash
# 本地开发构建
pnpm --filter @codex-manage/relay-gateway... build

# 独立启动（前接 HTTPS/WSS 反向代理）
RELAY_PUBLIC_ORIGIN=https://relay.example.com \
RELAY_ACCESS_TOKEN="replace-with-random-token" \
RELAY_BIND=127.0.0.1 \
RELAY_PORT=8790 \
pnpm --filter @codex-manage/relay-gateway start
```

或使用 Docker Compose 独立部署：

```bash
cd apps/relay-gateway
RELAY_PUBLIC_ORIGIN=https://relay.example.com RELAY_ACCESS_TOKEN="replace-with-random-token" docker compose up -d --build
```

## Nginx 反向代理参考配置

```nginx
server {
  listen 443 ssl http2;
  server_name relay.example.com;

  location /relay/v1/ {
    proxy_pass http://127.0.0.1:8790;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_read_timeout 120s;
    proxy_send_timeout 120s;
    proxy_buffering off;
  }
}
```

## Caddy 反向代理参考配置

```caddyfile
relay.example.com {
  reverse_proxy /relay/v1/* 127.0.0.1:8790
}
```
