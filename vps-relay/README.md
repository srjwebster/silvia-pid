# Silvia PID VPS Relay

Hosts [index.html](../index.html) and caches live telemetry on your VPS for `coffee.srjwebster.com`, while maintaining **one** outbound `Socket.IO` connection to the Raspberry Pi over your Tailscale Subnet Router.

## Setup on VPS

1. Copy `.env.example` to `.env` and set `PI_URL` to your Pi's LAN IP (via Tailscale Subnet Router) or Tailscale IP:
   ```bash
   cp .env.example .env
   ```
2. Start the relay:
   ```bash
   docker compose up -d --build
   ```
3. Point your VPS reverse proxy at `127.0.0.1:3000`:

   **Caddy:**
   ```caddy
   coffee.srjwebster.com {
       reverse_proxy 127.0.0.1:3000
   }
   ```

   **Nginx:**
   ```nginx
   server {
       server_name coffee.srjwebster.com;
       location / {
           proxy_pass http://127.0.0.1:3000;
           proxy_http_version 1.1;
           proxy_set_header Upgrade $http_upgrade;
           proxy_set_header Connection "upgrade";
           proxy_set_header Host $host;
       }
   }
   ```

## Behavior

- **Zero Pi load from public traffic:** All browser HTTP/Socket.IO requests are served from the VPS memory cache.
- **Pi offline resilience:** When the Pi is powered off, `coffee.srjwebster.com` stays up, serves cached readings, and reports `offline`.
- **Read-only by default:** Write endpoints (`/api/temp/set/*`, `/api/mode/*`, `/api/pid/*`) return `403` unless `ALLOW_REMOTE_WRITES=true`.
