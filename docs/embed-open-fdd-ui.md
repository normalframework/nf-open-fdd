---
title: Embed the Open-FDD UI
parent: Development
---

# Embed the standalone Open-FDD UI

The NF plugin ships a **standalone static bundle** for hosts that want the Open-FDD charts and FDD views without
installing the full Node hook app. Build it with:

```bash
python3 scripts/nf/build_ui_bundle.py --out build/dist
```

Artifacts:

| File | Purpose |
|---|---|
| `build/dist/open-fdd-ui-<version>.zip` | Vendored `nf-app/static` tree + `index.html`, `chart.html`, `tree.html` |
| `build/dist/open-fdd-ui-<version>.zip.sha256` | Integrity pin for IT hand-off |

The zip is under **1.5 MB gzip** and includes **no runtime CDNs**. The Normal Online **Clerk** script is **not**
included (the bundled `nf.js` refuses Clerk-only hosts); embed deployments rely on **LAN session auth** or a
**Bearer token** your reverse proxy injects.

## Pinning

Record the zip SHA-256 and the Open-FDD app **VERSION** beside your embed deployment. Upgrades replace the static
tree only; API compatibility is the `openapi/open-fdd-ui-api.yaml` contract version your backend implements.

## Capability flags

The UI reads `GET /api/v1/open-fdd/capabilities` (see the OpenAPI spec). Hide write tuning when `rules_write` is
false; hide export actions when `export_csv` / `export_parquet` are false; gate SPARQL panels on `sparql` and auth on
`auth`.

## Auth endpoints

| Mode | Behavior |
|---|---|
| LAN NF console | Same-origin cookies; bundled `nf.js` calls `/api/v1/platform/info` and uses session cookies. |
| API token | Configure your proxy to add `Authorization: Bearer <token>` on `/api/v1/*` (or teach operators to sign in via your IdP). Clerk portal sign-in is not in the standalone zip. |
| Mock / contract dev | `contract/mock` implements the same surface for local UI work. |

Relevant routes: `/api/v1/auth/token`, `/api/v1/auth/refresh`, `/api/v1/platform/info`, and the Open-FDD UI paths
under `/api/v1/open-fdd/*` defined in the OpenAPI document.

## Example reverse proxy (Caddy)

```caddyfile
embed.open-fdd.example {
  root * /var/www/open-fdd-ui
  file_server
  @api path /api/*
  reverse_proxy @api https://nf-console.internal:443 {
    header_up Authorization "Bearer {env.OFDD_EMBED_TOKEN}"
  }
}
```

## Example reverse proxy (nginx)

```nginx
server {
  listen 443 ssl;
  server_name embed.open-fdd.example;
  root /var/www/open-fdd-ui;
  location / {
    try_files $uri $uri/ /index.html;
  }
  location /api/ {
    proxy_pass https://nf-console.internal;
    proxy_set_header Authorization "Bearer $ofdd_embed_token";
  }
}
```

Unzip the bundle into the `root` directory, reload the proxy, and open `index.html` through the host name so API
calls stay same-origin.