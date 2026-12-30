# Self-hosting Codex

This guide is for operators running their own Codex site. The README has
the quickstart; this goes deeper on configuration, the reverse proxy, email,
storage, backups and restore, monitoring, and updates.

Codex is one Docker image run as three long-lived parts plus your database:

- **app**: serves the web app on port 3000. Sign-in, editing, publishing,
  uploads, and Site admin.
- **worker**: runs background jobs. Mention indexing, outgoing email,
  publishing exports, scheduled backups, and the account and universe purges.
  Nothing in the app sends email or takes a backup directly; the worker does.
  A writer who moves to the desktop app gets a library file: the worker first
  writes their text, History included, to its temporary folder.
- **db**: PostgreSQL 18 with the pgvector extension. Holds everything.
- Optional: **caddy** for TLS, and **rustfs** as a local S3 bucket for testing.

Run both the app and the worker. Without the worker, mentions never index (the
Reference panel stays empty), no email is sent, and no backups are taken.

## Requirements

- A host with Docker and Docker Compose.
- A PostgreSQL 18 database with the pgvector extension available (the
  bundled `db` service, or your own). Managed databases usually offer it as
  the `vector` extension.
- A public hostname and a TLS certificate for any real deployment, served by
  the bundled Caddy or a reverse proxy of your own.
- Optional but recommended: an S3-compatible bucket for off-site backups, and
  a separate one for uploaded images.

## First run

From a clean host:

```bash
git clone https://github.com/mtaanquist/Codex.git
cd Codex
cp .env.example .env
# Edit .env: set POSTGRES_PASSWORD, ORIGIN, and APP_SECRET at minimum.
docker compose up -d
```

The app and worker containers apply pending database migrations on every start
(one at a time, so each migration runs once), so there is no separate migration
step. Watch for it to come up:

```bash
docker compose logs -f app   # wait for "Migrations applied." then the server
```

Then create the first admin (see below) and sign in at your `ORIGIN`.

The repository's `compose.yaml` builds the image from source and wires up every
optional service. To run released images instead of building, use the minimal
compose file in the README, which pulls `ghcr.io/mtaanquist/codex`.

### Create the first admin

New accounts wait behind an approval gate, so the first one is made from the
command line. With the stack running:

```bash
docker compose exec -it app node scripts/seed-admin.ts you@example.com "Your Name"
```

You are asked for a password, which is not echoed. For unattended provisioning,
pass it as `ADMIN_PASSWORD` in the environment instead. This account is
pre-verified and pre-approved, signs in immediately, and approves everyone who
signs up after. Once any admin exists the command refuses; manage further
admins from Site admin.

## Environment variables

Two things read `.env`: the dev tooling, and Docker Compose for variable
substitution in `compose.yaml`. Start a deployment from `.env.example` and a
development checkout from `.env.dev.example`. The app and worker receive the values Compose
passes through. Settings saved in Site admin (SMTP, asset storage, backup
storage) win over the matching environment variables, which act as the initial
seed.

### Core

| Variable            | Required         | Default                 | Notes                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------- | ---------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`      | yes              | dev local db            | PostgreSQL connection string. The bundled stack builds it from `POSTGRES_PASSWORD`.                                                                                                                                                                                                                                                                                                                                 |
| `POSTGRES_PASSWORD` | yes (bundled db) | `codex`                 | Database password for the bundled `db` service. Set something strong.                                                                                                                                                                                                                                                                                                                                               |
| `ORIGIN`            | yes (prod)       | `http://localhost:3000` | The public URL, scheme and any non-standard port included. Form posts that do not match it are rejected, and emailed links use it. The app and worker will not start without it (the bundled compose file sets the default for both). The app takes its address from `ORIGIN` alone: adapter-node's `PROTOCOL_HEADER`, `HOST_HEADER` and `PORT_HEADER` are set by the image's `server.js` and cannot be overridden. |
| `APP_SECRET`        | recommended      | unset                   | Encrypts secrets at rest (SMTP password, two-factor secrets) and signs two-factor, passkey and sign-in provider challenges. Use a long random value and keep it stable; changing it makes stored secrets unreadable and breaks two-factor until re-enrolled. Without it, two-factor, passkeys and sign-in through a provider are unavailable and the panel cannot store an SMTP password.                           |
| `APP_PORT`          | no               | `3000`                  | Host port the app publishes. The container always listens on 3000.                                                                                                                                                                                                                                                                                                                                                  |
| `APP_BIND`          | no               | `127.0.0.1`             | Host address the app port is published on. Loopback lets only a proxy on the same host reach it. Change it only for a proxy on another machine, to an address that proxy alone can reach. Never publish the app port to the internet while `ADDRESS_HEADER` is set.                                                                                                                                                 |
| `BODY_SIZE_LIMIT`   | no               | `15M`                   | Upload cap for the Node adapter. Images are capped at 10 MB and imported Word, OpenDocument and EPUB files at 25 MB regardless.                                                                                                                                                                                                                                                                                     |
| `WORKER_MEM_LIMIT`  | no               | `2g`                    | Memory cap for the worker container, which renders PDF exports. Raise it if PDF exports of long stories fail.                                                                                                                                                                                                                                                                                                       |
| `APP_MEM_LIMIT`     | no               | `4g`                    | Memory cap for the app container. Lower it on a small server; large manuscript imports then get less room.                                                                                                                                                                                                                                                                                                          |

### Reverse proxy

| Variable         | Default           | Notes                                                                                                                                                                                            |
| ---------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ADDRESS_HEADER` | `x-forwarded-for` | Header to read the client address from, for rate limiting. Only safe when clients cannot reach the app except through the proxy. Set empty if no proxy is in front, so a client cannot spoof it. |
| `XFF_DEPTH`      | `1`               | Number of proxies in front of the app. With one proxy, the default is correct.                                                                                                                   |

### Email (SMTP)

| Variable        | Default                      | Notes                                                                 |
| --------------- | ---------------------------- | --------------------------------------------------------------------- |
| `SMTP_HOST`     | unset                        | With nothing set, email is written to the worker log instead of sent. |
| `SMTP_PORT`     | `587`                        | `465` for implicit TLS, `587` for STARTTLS.                           |
| `SMTP_SECURE`   | `false`                      | `true` for port 465.                                                  |
| `SMTP_USER`     | empty                        | SMTP username.                                                        |
| `SMTP_PASSWORD` | unset                        | Stored encrypted when set from Site admin.                            |
| `SMTP_FROM`     | `Codex <no-reply@localhost>` | The From header.                                                      |

### Sign-in provider (OpenID Connect)

Environment only; there is no Site admin setting. See
[Sign-in through an OpenID Connect provider](#sign-in-through-an-openid-connect-provider)
for the setup.

| Variable                         | Default           | Notes                                                                                                                                                      |
| -------------------------------- | ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OIDC_ISSUER`                    | unset             | The provider's issuer URL. `https://` only, except a loopback address (`localhost`, `127.x.x.x` or `[::1]`).                                               |
| `OIDC_CLIENT_ID`                 | unset             | The client ID the provider gave Codex. Sign-in through the provider is off until this and the issuer are set.                                              |
| `OIDC_CLIENT_SECRET`             | unset             | The client secret, for a confidential client. Leave unset for a public client.                                                                             |
| `OIDC_NAME`                      | the issuer's host | The provider's name on the "Sign in with ..." button and the account page, such as `Pocket ID`.                                                            |
| `OIDC_VERIFY_ID_TOKEN_SIGNATURE` | `true`            | Set to `false` to skip the ID token signature check, for a provider whose tokens cannot be checked. See [the ID token signature](#the-id-token-signature). |
| `OIDC_LINK_BY_EMAIL`             | `false`           | Set to `true` to connect a provider sign-in to the account with the same verified email. See below.                                                        |
| `OIDC_PROVIDER_LOGOUT`           | `false`           | Set to `true` so that signing out of Codex also signs out at the provider. See [Signing out at the provider](#signing-out-at-the-provider).                |

The three on/off variables take `true`, `yes`, `on` or `1` for on, and `false`,
`no`, `off` or `0` for off, in upper or lower case. Any other value is ignored:
`OIDC_LINK_BY_EMAIL` and `OIDC_PROVIDER_LOGOUT` stay off and
`OIDC_VERIFY_ID_TOKEN_SIGNATURE` stays on,
and the app logs `oidc.config_switch_unrecognised` once, naming the variable.

### Image storage (assets)

Uploaded images go to an S3-compatible bucket and are served back through the
app. Off until the bucket and both keys are set, here or in Site admin's
Usage and storage section. **Use a different bucket from the
backups** (see the warning below).

| Variable                     | Default        | Notes                                       |
| ---------------------------- | -------------- | ------------------------------------------- |
| `ASSET_S3_ENDPOINT`          | unset          | Include the scheme. Leave empty for AWS S3. |
| `ASSET_S3_REGION`            | `auto`         |                                             |
| `ASSET_S3_BUCKET`            | unset          | Required.                                   |
| `ASSET_S3_PREFIX`            | `codex-assets` | Key prefix inside the bucket.               |
| `ASSET_S3_ACCESS_KEY_ID`     | unset          | Required.                                   |
| `ASSET_S3_SECRET_ACCESS_KEY` | unset          | Required.                                   |

### Off-site backups

Scheduled database dumps to any S3-compatible bucket. Off until the bucket and
both keys are set. The schedule and retention are below; the bucket
details can also be set in Site admin's Backups section.

| Variable                      | Default         | Notes                                       |
| ----------------------------- | --------------- | ------------------------------------------- |
| `BACKUP_S3_ENDPOINT`          | unset           | Include the scheme. Leave empty for AWS S3. |
| `BACKUP_S3_REGION`            | `auto`          |                                             |
| `BACKUP_S3_BUCKET`            | unset           | Required.                                   |
| `BACKUP_S3_PREFIX`            | `codex-backups` | Key prefix inside the bucket.               |
| `BACKUP_S3_ACCESS_KEY_ID`     | unset           | Required.                                   |
| `BACKUP_S3_SECRET_ACCESS_KEY` | unset           | Required.                                   |
| `BACKUP_CRON`                 | `0 * * * *`     | Schedule in UTC. Environment only.          |
| `BACKUP_KEEP_RECENT_HOURS`    | `48`            | Keep every dump from the last N hours.      |
| `BACKUP_KEEP_DAYS`            | `30`            | Then keep the newest per day, back N days.  |

### Optional bundled services

| Variable            | Default               | Notes                                                                                                         |
| ------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------- |
| `COMPOSE_PROFILES`  | empty                 | `caddy` runs the bundled TLS proxy; `rustfs` runs a local bucket. Combine with a comma.                       |
| `SITE_ADDRESS`      | `:80`                 | Caddy: a bare domain obtains TLS; `:80` serves plain HTTP. Set `ORIGIN` to match (`https://your.domain`).     |
| `HTTP_PORT`         | `80`                  | Caddy HTTP port.                                                                                              |
| `HTTPS_PORT`        | `443`                 | Caddy HTTPS port.                                                                                             |
| `RUSTFS_ACCESS_KEY` | `codex-rustfs`        | Credentials for the bundled RustFS; it creates the `codex-assets` and `codex-backups` buckets on first start. |
| `RUSTFS_SECRET_KEY` | `codex-rustfs-secret` |                                                                                                               |

To store images in the bundled RustFS, add `rustfs` to `COMPOSE_PROFILES` and
set `ASSET_S3_ENDPOINT=http://rustfs:9000`, `ASSET_S3_BUCKET=codex-assets`, and
the two `ASSET_S3_*` keys to the `RUSTFS_*` values. It keeps images on the same
host, so use an external bucket for a real deployment.

> **Keep assets and backups in separate buckets.** A restore writes the whole
> database back, including the rows that point at uploaded images. If the
> backup and asset buckets were the same, a restore could overwrite or prune
> your images. Use distinct buckets (or at least distinct prefixes on
> different lifecycle rules), and never point both at the same bundled RustFS in
> production. The bundled RustFS keeps data on the same host, so it is for
> testing, not disaster recovery; use an external provider (S3, B2, R2) for a
> real deployment.

### Development only

`compose.dev.yaml` reads these; they are in `.env.dev.example`. The test suites
need nothing in `.env`; the README's Develop section lists their command-line
overrides.

| Variable                  | Default | Notes                                                                       |
| ------------------------- | ------- | --------------------------------------------------------------------------- |
| `DEV_DB_PORT`             | `5432`  | Host port of the dev database. If you change it, update `DATABASE_URL` too. |
| `DEV_RUSTFS_PORT`         | `9000`  | Host port of the dev RustFS API. Update `ASSET_S3_ENDPOINT` to match.       |
| `DEV_RUSTFS_CONSOLE_PORT` | `9001`  | Host port of the dev RustFS web console.                                    |

## Reverse proxy and TLS

Codex serves plain HTTP on port 3000 and expects TLS to be terminated in front
of it. Set `ORIGIN` to the exact public URL the browser sees (scheme, host, and
any non-standard port). A mismatch rejects every form submission, so this is the
first thing to check if sign-in or saving fails with a 403.

Opening Codex with no connection needs HTTPS: browsers only run the app's
service worker on `https://` addresses (and on `localhost`). On plain HTTP
everything else works the same, but with no connection the browser shows its
own error page instead of Codex, and writers cannot open their stories
offline. Unsaved text is still kept in the browser and sent once the
connection is back. Plain HTTP also lacks Web Locks, which keep one tab from sending
another open tab's unsaved text, so two tabs can send the same text twice
(nothing is lost; the scene, note or entry may show a matching conflict copy). Browsers also
ignore the `Clear-Site-Data` header on plain HTTP, so signing out there does not
clear pages the browser cached; the copies Codex keeps on the device are still
removed. Nothing needs configuring either way.

Behind any proxy, set `ADDRESS_HEADER` to the header carrying the client
address (`x-forwarded-for` by default) and `XFF_DEPTH` to the number of proxies.
Without it, every request looks like it comes from the proxy, and the per-address
sign-in rate limit collapses into one shared counter that enough failed
attempts can trip for everyone at once.

Trusting that header is only safe when the proxy is the one thing that can
reach the app. Anyone who can connect to the app port directly can send their
own `X-Forwarded-For` and get a fresh address on every request, which slips
past the per-address limits on sign-in, sign-up, and password reset. The
bundled `compose.yaml` publishes the app port on `127.0.0.1` only (`APP_BIND`),
so a proxy on the same host reaches it and nothing else does; the bundled Caddy
and a Traefik on the same Docker network reach the app over that network
instead. If the proxy runs on another machine, set `APP_BIND` to an address only
it can reach, or firewall the port. If you run the app with no proxy at all,
set `APP_BIND=0.0.0.0` and `ADDRESS_HEADER` empty.

The app sets its own security headers (`Content-Security-Policy`,
`X-Frame-Options`, `X-Content-Type-Options`, `Referrer-Policy`), so the proxy
does not need to add them. A 502, 503 or 504 without the app's
`X-Codex-App` header is read as the proxy saying the app is down: an open page
then switches to the offline app. When `ORIGIN` starts with `https://` it also sends
`Strict-Transport-Security` for one year, after which browsers refuse plain
HTTP for that host.

### Bundled Caddy

Set `COMPOSE_PROFILES=caddy` and `SITE_ADDRESS` to your domain. Caddy obtains
and renews a certificate automatically and forwards to the app. Its config is
the whole `Caddyfile`:

```
{$SITE_ADDRESS}

reverse_proxy app:3000
```

Remember to set `ORIGIN=https://your.domain` to match.

### nginx

```nginx
server {
    listen 443 ssl;
    server_name codex.example.com;
    ssl_certificate     /etc/letsencrypt/live/codex.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/codex.example.com/privkey.pem;

    # nginx refuses anything over 1 MB by default. Match BODY_SIZE_LIMIT.
    client_max_body_size 15m;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host $host;
    }
}
```

With `ORIGIN=https://codex.example.com`, the default `ADDRESS_HEADER` and
`XFF_DEPTH=1` are correct.

### Traefik (labels)

```yaml
labels:
  - traefik.enable=true
  - traefik.http.routers.codex.rule=Host(`codex.example.com`)
  - traefik.http.routers.codex.entrypoints=websecure
  - traefik.http.routers.codex.tls.certresolver=letsencrypt
  - traefik.http.services.codex.loadbalancer.server.port=3000
```

Traefik forwards `X-Forwarded-For` by default. Keep `ADDRESS_HEADER=x-forwarded-for`
and set `ORIGIN` to the HTTPS URL.

## Connected apps (MCP)

An account holder can connect an AI app to their account from Account,
Connected apps. Codex is the OAuth authorization server and serves an MCP
endpoint at `/api/mcp`; there is nothing to install or configure for it. It is
on by default and can be turned off for the whole site in Site admin,
after which these routes answer 404.

What a deployment needs for it to work:

- **claude.ai and Claude Desktop need the site reachable over public
  HTTPS.** Both connect to a custom connector from Anthropic's servers, not
  from the user's machine, so a site on `localhost`, on a private
  network, or behind a VPN cannot be reached by them. The same holds for any
  other app that connects from its vendor's servers. A tool that runs on the
  same machine or network as Codex can connect to a private site.
- `ORIGIN` must be the public URL. The discovery documents, the consent page
  and the address shown to the user are all built from it.
- The proxy must pass these paths through to the app unchanged, with the
  `Authorization` header: `/api/mcp`, `/oauth/*` and `/.well-known/oauth-*`.
  The bundled Caddy and the nginx and Traefik examples above already do.
- Requests to `/api/mcp` are short and each gets a complete answer; no
  long-lived connection or sticky routing is needed.

## Sign-in through an OpenID Connect provider

Codex can let people sign in with an account at one OpenID Connect provider
that you run or use, such as Pocket ID, Authentik, Keycloak, Authelia or
Zitadel. Any provider that publishes a discovery document
(`/.well-known/openid-configuration`) and supports the authorization code flow
with PKCE works the same way. Passwords, passkeys and sign-in links keep
working alongside it.

### Register Codex with the provider

Create a client (sometimes called an application or relying party) at the
provider with these settings:

- **Redirect URI (callback URL):** `${ORIGIN}/login/oidc/callback`, for
  example `https://codex.example.com/login/oidc/callback`. It must match
  exactly, so use the same scheme, host and port as `ORIGIN`.
- **Grant type:** authorization code, with PKCE (`S256`). Codex always sends a
  PKCE challenge, a `state` and a `nonce`.
- **Scopes:** `openid email profile`. Codex reads `sub`, `email`,
  `email_verified`, `name`, `preferred_username` and `auth_time` from the ID
  token. When the ID token has no `email`, Codex asks the provider's userinfo
  endpoint for `email` and `email_verified`, and uses the answer only when its
  `sub` matches the ID token's, waiting at most two seconds for it. Without an
  email from either, new accounts cannot be made.
- **Fresh sign-in:** to connect the provider to an account and to confirm
  sensitive changes, Codex sends `prompt=login` and `max_age=0` and checks
  `auth_time`. The provider must honour these and return `auth_time` (OpenID
  Connect requires it when `max_age` is sent), or both connecting and confirming
  fail; the app logs `oidc.link_failed` or `reauth.failed` with the reason
  `no_auth_time` when the claim is missing, and `stale` when the sign-in was
  not fresh.
- **Client type:** confidential (with a client secret) is the usual choice;
  Codex sends the secret with HTTP Basic authentication
  (`client_secret_basic`) at the token endpoint. A public client (no secret,
  PKCE only) works too: leave `OIDC_CLIENT_SECRET` unset.

Then set the variables in `.env` and restart the app. `APP_SECRET` must be set
as well (see the table above): it seals the cookie that carries a sign-in to
the provider and back, so without it the provider is turned off and
`oidc.config_invalid` is logged.

```
OIDC_ISSUER=https://id.example.com
OIDC_CLIENT_ID=the-client-id
OIDC_CLIENT_SECRET=the-client-secret
OIDC_NAME=Pocket ID
```

`OIDC_ISSUER` is the issuer the provider names in its discovery document, the
URL before `/.well-known/openid-configuration`. It must be `https://`; plain
`http://` is accepted only for a loopback address (`localhost`, `127.x.x.x` or
`[::1]`), for trying it out on one machine. The bundled `compose.yaml` passes
these variables to the app; with a compose file of your own, add them to the
app service's `environment`. The worker does not need them.

The app fetches the provider's discovery document the first time someone
opens the sign-in page, and the "Sign in with ..." button appears once it
answers. The app talks to the provider directly (discovery, keys, the token
exchange), so the provider must be reachable from the app container, not only
from people's browsers. If the provider cannot be reached, the button stays
hidden, a `oidc.discovery_failed` warning goes to the app log, and the app
tries again a minute later; a half-set or invalid configuration logs
`oidc.config_invalid` once. Settings are read at start, so restart the app
after changing them.

#### The ID token signature

Codex checks the signature of every ID token:

- A token signed with the provider's own keys (RS256, ES256, EdDSA and the
  like) is checked against the key list at the discovery document's
  `jwks_uri`. That address must be reachable from the app, must be `https://`
  (plain `http://` only when both it and `OIDC_ISSUER` are loopback
  addresses), and must answer `200` directly, without a redirect. The keys are cached for ten
  minutes and fetched again when a token names a key Codex has not seen. If
  the key list cannot be fetched, Codex keeps using the keys from the last
  fetch that worked for up to an hour after that fetch, and asks for the list
  again at most every 30 seconds. Past that hour, sign-ins through the
  provider are refused until it answers again.
- Codex takes public RSA keys of 2048 bits or more, EC keys on P-256, P-384
  or P-521, and Ed25519 keys. Ed448 and secp256k1 (ES256K) keys are not
  supported, and a shorter RSA key is refused.
- A token signed with the client secret (HS256, HS384 or HS512) needs
  `OIDC_CLIENT_SECRET` set to the same secret. Some providers sign HS256
  tokens with a key of their own rather than the client secret (Keycloak
  does); give such a provider an RS256 signing key instead.
- Only the algorithms the provider lists in
  `id_token_signing_alg_values_supported` are accepted (RS256 when it lists
  none).

When the check fails, the sign-in is refused and the app logs `login.failed`
(`oidc.link_failed` when connecting an account) with `code` set to
`bad_signature`, `jwks_unavailable` (the key list cannot be read),
`unusable_key` (the key list was read, but the key the token names cannot be
used, such as an RSA key under 2048 bits), `alg_not_allowed` or `invalid_claims`, and a `hint` saying what to
change. The app also logs `oidc.id_token_uncheckable` once, when it first
reads the discovery document (the first time someone opens the sign-in page
after a start), when it can tell the check will fail: with
`reason` set to `no_client_secret` when the provider lists only HS algorithms
and `OIDC_CLIENT_SECRET` is unset, and to `no_key_list` when the provider
lists a public-key algorithm but its `jwks_uri` is missing or is a plain
`http://` address Codex will not use.

If the provider's tokens cannot be checked (it signs with a secret Codex does
not have, or publishes no key list), set `OIDC_VERIFY_ID_TOKEN_SIGNATURE=false`
and restart the app. The token still comes straight from the provider over
TLS, and every other check (issuer, audience, expiry, nonce, PKCE, state)
stays on. Prefer fixing the provider's signing setup where you can.

People whose account was made through the provider have no Codex password,
so while sign-in through the provider is refused they cannot get in that way.
They can use "Forgot your password?" on the sign-in page to set a password by
email (without SMTP, the link is written to the worker log; find it there and
pass it on), or you can turn the check off as above while you fix the
provider.

### Signing out at the provider

With `OIDC_PROVIDER_LOGOUT=true`, signing out of Codex also signs the person
out at the provider, using OpenID Connect RP-Initiated Logout 1.0. Off by
default, since some people want to stay signed in at the provider for other
apps.

- Only a Codex session that signed in through the provider goes on to the
  provider. Signing out of a session that signed in with a password, a
  passkey or an emailed link ends the Codex session only. Sessions from before
  4.3.x do not record how they signed in, so they also end at Codex only.
- Codex sends the browser to the provider's `end_session_endpoint` from its
  discovery document, with Codex's `client_id` and a
  `post_logout_redirect_uri` of `${ORIGIN}/login`, for example
  `https://codex.example.com/login`. Register that address with the provider
  as a **post-logout redirect URI** (some providers call it a sign-out
  redirect URL), or the provider may refuse to send the person back.
- Codex does not keep ID tokens, so it sends no `id_token_hint`. Some
  providers then ask the person to confirm the sign-out on their own page.
- If the provider's discovery document has no `end_session_endpoint`, or
  discovery is not answering, the sign-out ends at Codex only.

### Signing out from the provider (back-channel logout)

Codex can sign people out when their session at the provider ends, using
OpenID Connect Back-Channel Logout 1.0. At the provider, set the client's
**back-channel logout URI** to `${ORIGIN}/login/oidc/backchannel-logout`, for
example `https://codex.example.com/login/oidc/backchannel-logout`. Nothing
needs setting in Codex; the address answers once sign-in through the provider
is on. While it is off (the provider variables or `APP_SECRET` unset, or an
invalid setting), the address answers `404`.

- The provider calls this address from its own server, so the app must be
  reachable from the provider, not only from people's browsers.
- When a logout arrives, Codex signs that account out of **every** browser
  where it signed in before the provider issued the logout, not just the one
  that signed in through the provider: Codex does not record which provider
  session a Codex session came from. A sign-in after that is left alone, so a
  logout that arrives late does not end it, even one sent seconds after
  someone signs in again. Keep the provider's clock and this server's in
  step: with the provider's clock behind, a session made just before the
  logout can be left signed in, and with it ahead, a sign-in just after the
  logout can be ended. Connected apps and personal access tokens keep
  working, as they do when someone signs out.
- The logout token must include the person's `sub` (most providers send it).
  A token with only a `sid` is refused with `400`, so the provider can show
  the logout as failed. A "session required" (`backchannel_logout_session_required`)
  setting at the provider can stay either way; Codex ignores the `sid`.
- Codex checks the token's signature as it checks ID tokens (the key list or
  the client secret, see above), always, even with
  `OIDC_VERIFY_ID_TOKEN_SIGNATURE=false`. A provider whose tokens Codex cannot
  check (no key list, or signed with a secret Codex does not have) has every
  logout refused. Codex also checks the issuer, the audience (with several
  audiences, `azp` must be Codex's client ID), the logout event, and that the
  token is at most five minutes old (from `iat`).
- A token that comes again within that time (the same `jti`) gets `200` and
  nothing more is done, since the logout already happened. That memory is per
  app process, so with several app replicas a repeated token may be acted on
  once per replica, which only signs the same account out again.
- Each logout is logged as `oidc.backchannel_logout` with an `outcome`:
  `ended` (with the account id, how many sessions ended, and the token's
  `iat`),
  `unknown_subject` (no account here is connected to that provider account;
  the answer is still `200`), `replayed` (also `200`), or a refusal
  (`invalid_token` with a `code`, `no_subject`, `invalid_request`,
  `unavailable`). Anyone can post to this address, so a refusal is logged at
  `warn` level only the first time in a minute for each kind, and at `info`
  after that.

Signing out of Codex signs the person out of the provider only with
`OIDC_PROVIDER_LOGOUT` on; see [Signing out at the provider](#signing-out-at-the-provider).

### How accounts are matched and made

- An account is found by the provider's issuer and subject (`sub`), not by
  email (unless `OIDC_LINK_BY_EMAIL` is on, see below). Someone with an
  existing account connects the provider from Account > Security (after
  entering their password, and their authenticator code when two-factor is
  on), and can then sign in with it.
- An unknown provider account follows the sign-up setting in Site admin
  (Users): **Open** makes the account and signs the person in, **Require
  approval** makes it and waits for an admin to approve it, **Invite only** and
  **No one** refuse it (there is no invite code entry on this path; such a
  person signs up with their code first and connects the provider after).
- An account made this way has no Codex password. Its owner can set one from
  Account > Security, or with a password reset email. Until they do, they
  cannot disconnect the provider, since it is the account's only way to
  confirm changes. If you change or remove `OIDC_ISSUER`, identities at the old
  issuer no longer sign in or confirm anything; owners of accounts with no
  password then need a password reset link to get back in. Without SMTP set
  up, the link is written to the worker log instead of sent, so find it there
  and pass it on. Changes that normally ask
  for the password (email, password, two-factor, passkeys, deletion and the
  like) can be confirmed by signing in again at the provider instead.
- A new account is made only when the ID token carries an email address with
  `email_verified: true`. Without an email, or with an unverified one, the
  person is told why and no account is made; they can confirm the address at
  the provider and try again, or sign up with a password and connect the
  provider afterwards. An email that already belongs to an account here is
  not connected automatically unless `OIDC_LINK_BY_EMAIL` is on.
- **Codex trusts the provider's `email_verified`.** Use only a provider where
  people cannot mark an address verified without proving they own it (an
  admin-run directory, or a provider that sends a confirmation email).
  Otherwise someone could claim another person's address there first and hold
  the Codex account made for it.
- **Connecting existing accounts by email (`OIDC_LINK_BY_EMAIL=true`).** Off
  by default, and only an on value (`true`, `yes`, `on` or `1`, see above)
  turns it on. When on,
  a provider sign-in that no account is connected to, and whose email the
  provider marks verified (`email_verified: true`), is connected to the
  account here with the same email (compared without regard to case; an
  address with characters outside plain ASCII is never matched), and the
  person is signed in. Every other session of that account, its connected apps
  and personal access tokens, and any sign-in links are ended at the same
  moment, and a pending email change is dropped. This saves each existing
  member connecting the provider by hand. It never matches on a user name.
  Accounts that cannot sign in (waiting for approval, unconfirmed, suspended
  or scheduled for deletion) and accounts that already have an identity at
  this provider are left alone: their owners still connect by hand from
  Account > Security, and the sign-in page tells them so. When mail is set up, the account's owner
  gets an email saying the provider was connected, and the app logs
  `oidc.linked` with `"via":"email"` (or `oidc.email_link_skipped` with the
  reason when an account matched but was left alone). The sign-up setting does
  not apply, since no account is made.
- **Admin accounts and accounts with two-factor on are asked to confirm.**
  Their first sign-in through the provider stops at a page that asks for the
  account's Codex password, and its authenticator code as well when
  two-factor is on. The right answers connect the provider and sign the
  person in, as connecting it from Account > Security does: nothing else is
  signed out. When mail is set up, the owner gets an email saying the provider
  was connected. Five wrong answers end this attempt: the person goes back to
  the sign-in page, and the owner gets an email saying someone tried (at most
  one an hour for each provider account). A new provider sign-in starts a new attempt.
  Attempts also count against the sign-in form's limits, and codes against
  the same per-account code limit as the sign-in code page. The page works
  for ten minutes after the provider sign-in, and stops working if
  `OIDC_LINK_BY_EMAIL` is turned off or the provider is changed in the
  meantime. The app logs
  `oidc.link_confirm_asked`, then `oidc.linked` with `"via":"confirm"`, or
  `oidc.link_confirm_failed` with a reason (`oidc.link_confirm_locked` at the
  fifth wrong answer). An account with no password (passkeys only, or made
  through a provider) still connects by hand, as does one that already has an
  identity at this provider. Only the admin role and two-factor make an
  account confirm: passkeys and the moderator role do not.
- **Turn `OIDC_LINK_BY_EMAIL` on only with a provider where people cannot set a
  verified address they do not own**, such as a directory you run yourself.
  Connecting this way skips the account's Codex password and two-factor, so
  anyone who can get a verified address at the provider can sign in to the
  Codex account with that address.
- **An address you approved or confirmed by hand counts as verified here.**
  Approving an account in Site admin, or confirming its email there,
  marks the address confirmed without any proof that it belongs to the person.
  With `OIDC_LINK_BY_EMAIL` on, the owner of that address at the provider is
  then connected to that account. Ending the account's other sessions does not
  take it back from whoever registered it: their password and passkeys keep
  working. The only protection is to approve or confirm only addresses you
  know belong to the person who signed up.
- Codex does not ask for its own authenticator code after a provider sign-in,
  as with a passkey; set up multi-factor sign-in at the provider if you want
  it.
- Roles are not read from the provider: the first admin still comes from
  `scripts/seed-admin.ts`, and other roles are set in Site admin.

### Example: Pocket ID

[Pocket ID](https://pocket-id.org) is a small self-hosted provider that signs
people in with passkeys. With Pocket ID at `https://id.example.com` and Codex
at `https://codex.example.com`:

1. Sign in to Pocket ID as an admin and open the OIDC clients page in the
   administration area. Add a client.
2. Name it `Codex`, and add the callback URL
   `https://codex.example.com/login/oidc/callback`.
3. Leave it a confidential client (not public). Turning on PKCE is fine;
   Codex always uses it.
4. Save, then copy the client ID and the client secret. The secret is shown
   only once.
5. In Codex's `.env`, set `OIDC_ISSUER=https://id.example.com`, the client ID
   and secret, and `OIDC_NAME=Pocket ID`, then restart the app.
6. To sign people out of Pocket ID when they sign out of Codex, also add
   `https://codex.example.com/login` as a logout callback URL on the client
   and set `OIDC_PROVIDER_LOGOUT=true`.

New Codex accounts need Pocket ID to report the person's email as verified,
so check how your Pocket ID marks addresses verified before opening sign-ups.
To let only some Pocket ID users into Codex, limit the client to a user group
in Pocket ID. The menu names in Pocket ID can change between versions; the
settings above are what matter. Authentik, Keycloak, Authelia and similar
providers follow the same steps under their own names.

## Email

With no SMTP configured, the worker writes the body of every message it would
send to its log, which is enough to grab a verification or reset link during
setup. For real use, set the `SMTP_*` variables, or fill in Site admin's
Email relay section and send yourself a test message from there. The panel
stores the password encrypted (this needs `APP_SECRET`), and its settings win
over the environment seed.

## Settings in Site admin

- **Who can sign up:** Users & access. Open to anyone, with approval, by
  invitation only, or closed.
- **The front page:** Site settings, Site type. It is short by default;
  "Public service" shows the full introduction to signed-out visitors.
- **Limits:** set the number of universes and stories, image storage, and the
  size of one image (never more than 10 MB) on a plan under Plans, then pick
  the plan for an account under Usage & storage.
- **Saved audio:** Usage & storage. Paragraphs read by a voice service are
  saved in the image storage. Leave the limit empty for no limit, or enter 0 to
  save none. A nightly job deletes audio nobody has played for 90 days, and
  after a week when the paragraph has changed or the voice is no longer used.
- **Connected apps:** AI, "Access for other apps".

### Model and voice servers on your network

Codex refuses connections to private and local addresses, so that it cannot be
used to reach other machines on your network. To let writers use a model or
voice server there, such as Ollama, open AI in Site admin and change Outbound
connections:

- **Only allow the hosts listed below:** list each host name or address, such as
  `kokoro.lan` or `192.168.1.20`. Codex then reaches nothing else, so also list
  the public services your writers use, such as `api.openai.com`.
- **Allow any address:** only if you trust everyone with an account.

When a writer is refused, the message names the host to add.

## Backups and restore

With the `BACKUP_S3_*` variables set, the worker dumps the database on the
`BACKUP_CRON` schedule (hourly by default, in UTC). A dump that is identical to
the last one is not re-uploaded. Retention is tiered: every dump from the last
`BACKUP_KEEP_RECENT_HOURS` hours, then the newest per day back `BACKUP_KEEP_DAYS`
days. The admin sees recent runs and a "Back up now"
button in Site admin, Backups.

To take one immediately from the command line:

```bash
docker compose exec app node scripts/run-backup.ts
```

A manual dump also deletes old dumps by the same retention rules, using the
retention saved in Site admin or else `BACKUP_KEEP_RECENT_HOURS` and
`BACKUP_KEEP_DAYS`. Give the app service the same `BACKUP_*` variables as the
worker, as the repository's `compose.yaml` does; if the app has no
`BACKUP_KEEP_*` values, the manual dump uses the defaults (48 hours and 30
days) and can delete dumps you meant to keep.

### Restore drill

Practice this before you need it. The restore replaces the current database, so
take a fresh dump first if there is anything live worth keeping.

Roll the database back this way, not with a snapshot of its volume or disk.
The restore tells every device that keeps an offline copy to fetch it again;
after a snapshot rollback, a device that synced since the snapshot was taken
can miss that changes it saw are gone. If you already rolled back from a
snapshot, run this once before you start the app again (with the bundled
database; adjust the user and database names to yours):

```bash
docker compose exec db psql -U codex -d codex -c "INSERT INTO app_settings (key, value) VALUES ('sync_epoch', to_jsonb(gen_random_uuid()::text)) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();"
```

Promoting a standby (a failover) or a point-in-time recovery starts a new
database timeline. Every device then fetches its offline copy again once, a
little after the switch (the timeline is read from the latest checkpoint);
nothing is lost and nothing needs doing.

Restore into another database server with `scripts/restore-backup.ts` (below),
not a plain `pg_restore`: the script clears the offline-sync marks the old
server's transaction numbers left on each row. After a plain `pg_restore` into
another server nothing is lost, but every device downloads its whole offline
copy on each sync until the new server's transaction numbers pass the old ones.

1. Stop the app and worker so nothing writes during the restore:

   ```bash
   docker compose stop app worker
   ```

2. Restore the newest dump (or pass a specific object key instead of `latest`):

   ```bash
   docker compose run --rm app node scripts/restore-backup.ts latest
   ```

   The script reads the bucket from the backup settings saved in the admin
   panel, or from the `BACKUP_S3_*` variables when the panel has none (or
   the database cannot be reached). It prints the bucket and prefix it reads
   before it looks for dumps; check that line names the bucket you expect.
   To read a different bucket or prefix, such as the old server's bucket
   when restoring onto a new server, pass `--from-env`: the script then
   ignores the panel settings and uses only the `BACKUP_S3_*` variables,
   which you can set for this one run. A bare `-e NAME` passes the value
   from your shell, so the secret key stays out of your shell history. The
   snippet is for bash or zsh. The
   parentheses run it all in a subshell, so the key is gone from your shell
   afterwards: Compose prefers a shell variable over `.env`, and a later
   `docker compose up -d` in the same shell would otherwise give the app and
   worker the old bucket's secret key, and every backup would fail.

   ```bash
   (
     read -rs BACKUP_S3_SECRET_ACCESS_KEY  # type the secret key, then Enter
     export BACKUP_S3_SECRET_ACCESS_KEY
     docker compose run --rm \
       -e BACKUP_S3_ENDPOINT=https://s3.example.com -e BACKUP_S3_REGION=auto \
       -e BACKUP_S3_BUCKET=old-bucket -e BACKUP_S3_PREFIX=codex-backups \
       -e BACKUP_S3_ACCESS_KEY_ID=old-key-id -e BACKUP_S3_SECRET_ACCESS_KEY \
       app node scripts/restore-backup.ts --from-env latest
   )
   ```

   With the repository's `compose.yaml`, any `BACKUP_S3_*` variable you leave
   out comes from your `.env`; if your compose file does not pass them to the
   app (the minimal file in the README does not), pass all of them.

   The restore also replaces the backup settings saved in Site admin
   with those of the server the dump came from. If that server set none in
   its panel, settings saved only in this server's panel are gone, and
   backups stay off unless the `BACKUP_S3_*` variables are set. After
   restoring another server's dump, start the app without the worker
   (`docker compose up -d app caddy` if you use the bundled Caddy, or
   `docker compose up -d app` and your own proxy), open **Site admin > Backups**
   at your `ORIGIN`, and set this server's own bucket and prefix again if it
   shows the old server's, or none. The app alone
   listens only on `127.0.0.1:3000`, and signing in there fails the `ORIGIN`
   check, so go through the proxy. Then start the worker.

   This downloads the dump from the bucket, then replaces the application
   data in `DATABASE_URL` with it in one transaction: if anything fails, the
   database is left as it was. Tables from a newer version of Codex than the
   dump are removed too, so the app's migrations bring the schema up to date
   on the next start. The backup
   history on the admin page starts empty after a restore, and the next
   backup uploads in full. The database user in `DATABASE_URL` must own the
   tables in the `public` schema and may create objects in it (the bundled
   Postgres does both); on a managed database where it may not, the restore
   stops with a "must be owner of" or "permission denied for schema public"
   error and changes nothing. A dump from 4.0.0 or later also needs the pgvector extension: when
   you restore into a new, empty database as a user that is not a superuser,
   connect to it as a superuser and run `CREATE EXTENSION vector;` first.
   The current image restores a dump from any release. A dump from before
   4.4.0 is then too old for its next start, which stops and says so: set the
   image tag to 4.4.0, start it once so its migrations bring the database up
   to date, then go back to the current tag. If the database was first
   created by the old database image, that 4.4.0 start also rebuilds its
   indexes and can take a while.

3. Bring the stack back:

   ```bash
   docker compose up -d
   ```

The dump excludes the job-queue tables, so any jobs that were pending at dump
time are not restored; the worker simply carries on with new ones.

Uploaded images live in the asset bucket, not the database, and **the backups
do not copy them**. Replacing or clearing a cover, avatar or badge, taking an
image out of the text, and deleting a story or universe for good delete no
image at once. A worker job at 03:00 UTC each night deletes the images that
nothing has used for 30 days and that were uploaded more than 30 days ago.
Each deletion is logged as `assets.unused_deleted` with the image row, except
its original filename. The worker removes a stored file only once it is older
than the oldest kept backup: one day longer than `BACKUP_KEEP_DAYS` or
`BACKUP_KEEP_RECENT_HOURS`, whichever reaches further back, or one day when
backups are off. Restoring any kept dump therefore still finds every image it
points at. Files freed by the nightly job wait 30 days more on top of that, so
an image deleted by mistake can be put back by inserting its logged row again
with any filename; run **Site admin > Usage & storage > Recount images** afterwards
so the account's storage total counts it. If you switch backups off later, the
dumps already in the bucket stay there but the wait drops to one day, so
images deleted after that are missing if you restore one of those older dumps.
If the asset bucket itself is lost, though, the images are gone: turn on
versioning or replication for that bucket at your storage provider, or copy it
somewhere else on a schedule. The bundled RustFS bucket lives in a Docker
volume on the same host, so back that volume up too. Deleting an account
removes its images straight away, without the wait, including the files of
images and editions it had already deleted that are still waiting; their log
lines keep the image ids and the account id, so keep log retention short if
that matters to you.

Images count toward the storage limit of the account's plan until they are
deleted. Plans and their limits (universes, stories, image storage, and the
size of one image) are set in **Site admin > Plans** and assigned per account in
**Site admin > Usage & storage**; the default plan has no limits.

### Moving to a new server

To move Codex to another host, prepare a fresh install on the new server and
restore a dump from the old server's backup bucket into it. Do not run
`docker compose up -d` on the new server until step 5.

1. On the old server, stop the app and worker, then take a last dump so
   nothing written since the previous one is lost. Run it in a service that
   has your `BACKUP_*` variables, so the dump keeps your retention when it
   deletes old dumps. In the repository's `compose.yaml` the app and the
   worker both have them, so either works:

   ```bash
   docker compose stop app worker
   docker compose run --rm worker node scripts/run-backup.ts
   ```

2. Keep the old worker stopped for good once the new server is live. Its
   database still holds the old backup settings, so it would back up to, and
   delete old dumps from, the same bucket and prefix, and `latest` would name
   whichever server wrote last, so a later restore could bring back the wrong
   one. It also runs the nightly image sweeps and account deletions against
   its out-of-date database: with a shared asset bucket it can delete images
   that are in use again on the new server, and delete accounts whose
   deletion was cancelled there. It also sends digest emails from the old
   data. If the old app must keep running, give it its own asset and backup
   buckets, or run it without a worker.

3. Clone or copy your compose file and the old `.env` to the new server, and
   keep `APP_SECRET` exactly the same. The database holds secrets encrypted
   with it: S3 keys and the SMTP password saved in Site admin, writers'
   saved Assistant API keys, and two-factor secrets. With a different value
   those cannot be read: images fail to load and backups fail when their
   bucket was set in the panel, the panel's email relay stops sending,
   writers' Assistant keys stop working, and people with two-factor turned on
   cannot sign in. Links in emails already sent, such as digest opt-out
   links, also stop working. Keep `ORIGIN` the same too: passkeys belong to
   the domain, so a new domain means everyone signs in another way and adds
   their passkeys again, and a sign-in provider needs the new redirect URI
   (and back-channel logout URI, if you set one) registered.

4. Move the images. They live in the asset bucket, not in the dump. An
   external bucket (S3, B2, R2) needs no copy: point the new server at the
   same bucket. If the old server used the bundled RustFS (`rustfs-data`
   volume), stop it after step 1 and copy the volume across. It holds the
   bundled backup bucket too. With the bundled compose file the volume is
   `codex_rustfs-data`; on the old server:

   ```bash
   docker compose stop rustfs
   docker run --rm -v codex_rustfs-data:/data -v "$PWD":/backup alpine \
     tar -C /data -czf /backup/codex-rustfs.tgz .
   ```

   Copy `codex-rustfs.tgz` to the new server, then, in the folder with its
   compose file:

   ```bash
   docker volume create codex_rustfs-data
   docker run --rm -v codex_rustfs-data:/data -v "$PWD":/backup alpine \
     tar -C /data -xzpf /backup/codex-rustfs.tgz
   ```

   A 3.x server on 3.19.0 or earlier bundled MinIO instead (`codex_minio-data`
   volume). Its files do not work in RustFS, so do not copy that volume: on
   the old server, first follow the MinIO to RustFS steps under "Updating"
   below, or copy the buckets to an external bucket with `rclone`.

5. On the new server, start only the database, restore, then start the app
   without the worker:

   ```bash
   docker compose up -d db
   docker compose run --rm app node scripts/restore-backup.ts latest
   docker compose up -d app caddy
   ```

   Leave out `caddy` if you do not use the bundled Caddy, and start your own
   proxy instead: the app alone listens only on `127.0.0.1:3000`, and signing
   in there fails the `ORIGIN` check.

   If your backups are in the bundled bucket, start it with the database
   (`docker compose up -d db rustfs`). On a database the app has not started
   on yet, the script first prints "Could not read configuration from the
   database (...); falling back to the BACKUP_S3_* environment variables."
   That is expected: the tables do not exist until the app starts.

   Then, as at the end of the restore drill, open **Site admin > Backups** and set
   this server's own bucket and prefix again if it shows the old server's, or
   none (the restore replaced this server's panel settings with the old
   server's, so backups can be off). Only then start everything else with
   `docker compose up -d`.

   If you already started the new server, run `docker compose stop app worker`
   first. A running worker with the old `BACKUP_S3_*` values can back up the
   empty database into the old server's bucket on its next hourly run, and
   `latest` would then pick that dump. The script reads the bucket from
   `BACKUP_S3_*` here. If the old server's backups were set in the admin
   panel instead, or the new server is already set up with its own backup
   bucket in the panel, pass the old bucket's `BACKUP_S3_*` values and
   `--from-env` as shown in the restore drill. Check that the bucket and
   prefix the script prints are the old server's.

A dump holds the data, not the database files, so moving from a 3.x install
this way skips the database image and locale steps of "Updating to 4.0.0":
restore the 3.x dump into a fresh 4.4.0 install and it is brought up to date
on the next start, then update to the current release.

## Health checks and monitoring

`GET /healthz` is public and runs a `select 1`. It returns `200` with
`{"status":"ok"}` when the database is reachable and `503` with
`{"status":"error"}` when it is not, or when the check takes longer than 3
seconds. Point an uptime monitor or an orchestrator liveness and readiness
probe at it.

The README example and `compose.yaml` give the app service a healthcheck that
calls `/healthz` every 30 seconds, so `docker compose ps` shows the app as
`healthy` or `unhealthy`, and the bundled Caddy waits for a healthy app before
it starts. If you use your own compose file, copy the app's `healthcheck`
block into it. The worker has no web port, so it has no healthcheck. Docker
Compose does not restart a container just because it is unhealthy; use an
orchestrator or a watchdog if you want that.

If the database restarts, the app and worker log a `db.pool_error` line and
reconnect on their own. A single database query that runs longer than 30
seconds in the app (5 minutes in the worker) is cancelled and that request or
job fails instead of holding a connection.

The worker logs one line per job to stdout; collect those if you want
visibility into indexing, email, exports, and backups. A failed backup is
logged there and shown in Site admin's run history.

## Updating

Updating from 3.x to 4.0.0? Follow "Updating to 4.0.0" below first. Updating
to 4.2.1 or later with sign-in through a provider? Read "Updating to 4.2.x"
below first.

Updating to 5.0.0 from a release older than 4.4.0? Update to 4.4.0 first,
then update to 5.0.0. Whichever way you reached 4.4.0, let it run for at
least fifteen minutes before updating to 5.0.0 (its migrations apply and its
worker sends email digests older releases queued, some of them due ten
minutes after they were queued). 5.0.0 refuses to start on a database older
than 4.4.0 and says so. If the 5.0.0 worker logs `worker.legacy_queue_jobs`
when it first starts, some of those digests were still waiting and will not
be sent; the notifications they list are still in Codex. The worker then
deletes those old queues. Do not start 4.4.x again to send them (see below).

Change the image tag (or pull `latest`) and run `docker compose up -d`. Pending
migrations apply when the app or worker container starts. Migrations are
forward-only, so take a dump right before updating
(`docker compose exec app node scripts/run-backup.ts`) and note the object key
it prints; when it says nothing changed, note the key of the newest dump in the
bucket instead. Restoring that dump by its key is the only way back to an
earlier release: follow "Restore drill" above with that key, and set the image tag
back to the earlier release (4.4.1 when going back from 5.x, see below) before its step 3 (bringing the stack back), so the
earlier release starts on the restored database. Do not restore `latest` for this: after the update the newest
dump may be an hourly one of the updated database. Retention can delete the
dump you noted (past `BACKUP_KEEP_RECENT_HOURS` only the newest dump of each
day stays), so copy it out of the bucket if you may need it later. A 5.x release refuses to start on a database a later release
updated and says so, but 4.4.x does not notice a 5.0 database, so do not
start 4.4.0 or 4.4.1 on one.

Going back from 5.x to 4.4 means 4.4.1, not 4.4.0 (the image tag, or the
v4.4.1 tag if you build from source). 4.4.x patch releases never add
migrations, so 4.4.1 runs on the same database as 4.4.0 and a later 5.x
accepts it. On each browser's next visit, 4.4.1 removes the offline app 5.x
installed (its service worker and cached app files). It leaves the stories and
unsent text 5.x kept on the device: they stay in the browser, pages loaded from
4.4.1 do not open or send them, and signing out on 4.4.1 does not remove them.
A 5.x tab left open across the rollback can still send its unsent text: it
lands only where the text it was based on is still the server's, and is kept
as a conflict copy otherwise. So writers must copy out what they wrote since the
update before you go back, then close and reopen their Codex tabs. On a shared computer, ask them to clear this
site's data afterwards (the browser's site settings, "Clear data" or "Delete
data"). If you already went back to 4.4.0, switch to 4.4.1: 4.4.0 leaves the
offline app in place.

Without off-site backups (no `BACKUP_S3_*` settings) `run-backup.ts` has
nowhere to put a dump. Take one on the host instead, right before updating:

```sh
docker compose exec -T db pg_dump -U codex -Fc codex > codex-before-update.dump
```

To go back with it, set the image tag to the earlier release (4.4.1 when going
back from 5.x), then restore it
into an empty database:

```sh
docker compose stop app worker
docker compose exec db dropdb -U codex codex
docker compose exec db createdb -U codex codex
docker compose exec -T db pg_restore -U codex -d codex --no-owner < codex-before-update.dump
docker compose up -d
```

Going back loses everything written after the dump, including text a device
kept offline on 5.0 and has not sent yet: the earlier release cannot take it.
Before going back, ask writers to copy out what they wrote since the update,
and go back before anyone works offline on 5.0.
Updating to 5.0.0 again later needs nothing extra: every device that kept
an offline copy fetches it again once.

After updating to the release that adds plans and storage limits, run
**Site admin > Usage & storage > Recount images** once if anyone uploaded images
while the update was rolling out, so each account's storage total includes
them. The same release builds new indexes on the image table and on the badge
columns of characters, places and lore entries (migrations 0110 and 0111) with
a plain `CREATE INDEX`, so writes to those tables wait while the indexes are
built; on a large database, update at a quiet time.

The nightly unused-image job (03:00 UTC) reads every table in the database,
one table at a time. On a large database a single table's read can take a
while (it is cut off after 2 hours 24 minutes), and while it runs Postgres
cannot clean out rows deleted since it began, so tables can grow a little
until the next vacuum. An update that changes the database cancels the job if
it is running, and the job runs again the next night.

The bundled `db` service now uses `pgvector/pgvector:1.0.0-pg18-trixie` (was
`0.8.7`). Change the tag in your compose file when you update; the data carries
over and nothing else is needed. Codex keeps working whether or not you then run
`ALTER EXTENSION vector UPDATE;`.

If you used the bundled `minio` profile: it is now `rustfs`, with
`RUSTFS_ACCESS_KEY` and `RUSTFS_SECRET_KEY` in place of `MINIO_ROOT_USER` and
`MINIO_ROOT_PASSWORD`. RustFS starts with empty buckets in a new volume, so copy
your objects across before switching, or uploaded images will not load:

1. Pull the new version, set `COMPOSE_PROFILES=rustfs`, and start only the new
   bucket with `docker compose up -d rustfs rustfs-init`. The old MinIO
   container keeps running beside it.
2. Copy both buckets over the compose network (replace `codex_default` with
   your project's network, shown by `docker network ls`):

   ```
   docker run --rm --network codex_default \
     -e RCLONE_CONFIG_OLD_TYPE=s3 -e RCLONE_CONFIG_OLD_PROVIDER=Minio \
     -e RCLONE_CONFIG_OLD_ENDPOINT=http://minio:9000 \
     -e RCLONE_CONFIG_OLD_ACCESS_KEY_ID=codex-minio \
     -e RCLONE_CONFIG_OLD_SECRET_ACCESS_KEY=codex-minio-secret \
     -e RCLONE_CONFIG_NEW_TYPE=s3 -e RCLONE_CONFIG_NEW_PROVIDER=Other \
     -e RCLONE_CONFIG_NEW_ENDPOINT=http://rustfs:9000 \
     -e RCLONE_CONFIG_NEW_ACCESS_KEY_ID=codex-rustfs \
     -e RCLONE_CONFIG_NEW_SECRET_ACCESS_KEY=codex-rustfs-secret \
     rclone/rclone sync old:codex-assets new:codex-assets
   ```

   Run it again with `codex-backups` in place of `codex-assets`, and use your
   own credentials if you changed the defaults.

3. Point `ASSET_S3_ENDPOINT` and `BACKUP_S3_ENDPOINT` at `http://rustfs:9000`
   with the new keys, in `.env` or Site admin, then run
   `docker compose up -d --remove-orphans` to stop MinIO.
4. Once images load, remove the old volume with
   `docker volume rm codex_minio-data`.

### Updating to 4.2.x: ID token signatures are checked

From 4.2.1, Codex checks the signature of the ID token the provider sends at
every sign-in (see [the ID token signature](#the-id-token-signature)). This is
on by default. Most providers pass the check with no change, but two setups
that worked on 4.2.0 are refused:

- a public client (no `OIDC_CLIENT_SECRET`) whose provider signs ID tokens
  with HS256, and
- a provider that signs HS256 ID tokens with a key of its own rather than the
  client secret, as Keycloak does with a realm HMAC key.

Sign-in is also refused when the provider signs ID tokens with a key type
Codex does not take: an RSA key shorter than 2048 bits, or an Ed448 or
secp256k1 (ES256K) key.

People whose account was made through the provider have no password, so
check this before you update: at the provider, look up which algorithm it
signs ID tokens with for this client (RS256, ES256, HS256 and so on) and,
for a public-key algorithm, which key it uses and that the key is one listed
above. After updating, sign in once through the provider. If it is refused,
the app logs `login.failed` with a `code` and a `hint`, and the first time
someone opens the sign-in page it may log `oidc.id_token_uncheckable`. Give the provider an
RS256 signing key (or set `OIDC_CLIENT_SECRET` when the provider signs with
the client secret), or set `OIDC_VERIFY_ID_TOKEN_SIGNATURE=false` while you
fix it.

4.2.1 also adds `OIDC_LINK_BY_EMAIL` (off unless set) and back-channel logout.
4.3.x adds `OIDC_PROVIDER_LOGOUT` (off unless set).
The repository's `compose.yaml` passes the new variables to the app. With a
compose file of your own, such as the minimal one in the README, add the ones
you set to the app service's `environment`:

```yaml
OIDC_VERIFY_ID_TOKEN_SIGNATURE: ${OIDC_VERIFY_ID_TOKEN_SIGNATURE:-}
OIDC_LINK_BY_EMAIL: ${OIDC_LINK_BY_EMAIL:-}
OIDC_PROVIDER_LOGOUT: ${OIDC_PROVIDER_LOGOUT:-}
```

### Updating to 4.0.0: change the database image first

From 4.0.0, Codex needs the pgvector extension in its database. The bundled
`db` service now uses `pgvector/pgvector:1.0.0-pg18-trixie` instead of
`postgres:18.6-alpine3.24`. Change the database image before you start the new
version of the app, or the app and worker stop with a message saying pgvector
is missing (nothing is changed when that happens).

Before you start, check which locale the database was created with:

```bash
docker compose exec db psql -U codex -d codex -tAc "SELECT datcollate, datctype FROM pg_database WHERE datname = 'codex';"
```

The new image has only the `en_US.utf8`, `C` and `C.UTF-8` locales
(`en_US.utf8` and `en_US.UTF-8` are the same one). If either value is
anything else, the new image cannot open the database: build your
own image from `pgvector/pgvector:1.0.0-pg18-trixie` that adds that locale
(the image's documentation shows how, under "Locale Customization") and use
it in step 3 instead.

1. Stop Codex, including the database: `docker compose stop`.
2. Copy the database volume to a file, so you can go back. With the bundled
   compose file the volume is `codex_db-data` (`docker volume ls` lists it):

   ```bash
   docker run --rm -v codex_db-data:/data -v "$PWD":/backup postgres:18.6-alpine3.24 \
     tar -C /data -czf /backup/codex-db-before-4.0.tgz .
   ```

3. In your compose file, set the `db` service's image to
   `pgvector/pgvector:1.0.0-pg18-trixie` and, in the same edit, the Codex
   image tag to a release from 4.0.0 to 4.4.0, not 5.x (see the 5.0.0 note
   under "Updating"). Keep the same volume; the data carries over.
   Do not run an older Codex against the new database image, even briefly:
   until 4.0.0 has rebuilt the indexes, it can write rows the indexes miss.
   If you build Codex from source, checking out the 4.4.0 tag makes both
   changes (a plain `git pull` brings 5.x), so do it only now, after step 2.
4. Run `docker compose pull` and then `docker compose up -d`. If you build
   Codex from source, run `docker compose up -d --build` instead.

The first start of the new database image takes over the data files, and the
first start of the new version rebuilds the database's indexes if the data
was created by the old image, because the new image sorts text slightly
differently. Both run once and take a while on a large database. Watch
`docker compose logs -f app worker` and wait for "Migrations applied." after
"Applying migrations." (whichever of the two starts first runs them); do not
restart either meanwhile, as that starts the rebuild over. If `docker compose up -d`
reports `db` or `app` as unhealthy meanwhile, run it again once they are done.

To go back to the earlier version, put the copy from step 2 back. Everything
written since the update is lost.

1. Stop Codex: `docker compose stop`.
2. Replace the volume's contents with the copy:

   ```bash
   docker run --rm -v codex_db-data:/data -v "$PWD":/backup postgres:18.6-alpine3.24 \
     sh -c 'find /data -mindepth 1 -delete && tar -C /data -xzpf /backup/codex-db-before-4.0.tgz'
   ```

3. Set the `db` image and the Codex image tag back to what they were, and run
   `docker compose up -d`. If you build Codex from source, check out the
   release you had before and run `docker compose up -d --build`.

Switching the image back without the copy leaves the indexes out of order.
Keep the `-trixie` tag of the database image pinned: a new Debian release can
change the sort order again, and Postgres does not warn about it for a
database first created by the old image. If you move to another Debian base,
stop the app and worker first, start only the new database, rebuild the
indexes, then bring the stack back:

```bash
docker compose stop app worker
docker compose up -d --wait db
docker compose exec db psql -U codex -d codex -c 'REINDEX DATABASE codex;'
docker compose up -d
```

For a database first created by the new image, also run
`ALTER DATABASE codex REFRESH COLLATION VERSION;` the same way, so Postgres
stops warning about the change. A database first created by the old image
refuses that command; leave it out there.

If you run your own PostgreSQL 18 server, install pgvector on it (the
`postgresql-18-pgvector` package on Debian and Ubuntu) before updating. Only
a superuser can create the extension, so if the database user in
`DATABASE_URL` is not one, connect to the Codex database as a superuser and
run `CREATE EXTENSION vector;` first.

## Scaling and replicas

Run a single app replica and a single worker. Two pieces of state are
per-process today:

- **Rate limiting** is held in memory, so each app replica would keep its own
  counters and the limits would not hold across them.
- **The worker's scheduled jobs** (backups, purges, the reconcile sweep) would
  run once per worker instance, so more than one worker means duplicate runs.

Scale the app vertically (a bigger host) rather than horizontally for now. A
shared rate-limit store is a prerequisite for multiple app replicas and is not
in place yet.

## Troubleshooting

- **Form submissions rejected (403), sign-in or saving fails.** `ORIGIN` does
  not match the URL the browser uses. Set it to the exact public URL, scheme
  and port included.
- **Sign-in rate limit seems global, or locks everyone out.** A proxy is in
  front but `ADDRESS_HEADER` is unset or wrong, so every request shares the
  proxy's address. Set it (`x-forwarded-for` for most proxies) and `XFF_DEPTH`.
  The same goes for the per-address limits at the password step (50 tries per
  5 minutes) and the two-factor code step (30 codes per 5 minutes): everyone
  behind one proxy address shares them until the header is set.
- **The app port does not answer from another machine.** It is published on
  `127.0.0.1` only. Point a proxy on the same host at it, or see
  `APP_BIND` under Reverse proxy and TLS.
- **An AI app cannot connect, or says the server cannot be reached.** The app
  connects from its vendor's servers, so the site must answer on a public
  HTTPS address and `ORIGIN` must be that address. Open
  `<ORIGIN>/.well-known/oauth-protected-resource/api/mcp` from outside your
  network; it should return a small JSON document. A 404 there means connected
  apps are turned off in Site admin.
- **No emails arrive.** SMTP is not configured; check the worker log for the
  message body, then set the `SMTP_*` variables or the admin Email relay
  section and send a test.
- **Image upload is missing from the UI.** Asset storage is not configured. Set
  the `ASSET_S3_*` variables or the admin Usage and storage section.
- **Two-factor or passkeys unavailable, or SMTP password will not save.**
  `APP_SECRET` is unset. Set a long random value and keep it stable.
- **"Too many wrong codes" at the two-factor step.** An account takes ten
  wrong codes in a day: the first wrong code opens a 24-hour window, the
  fifth in it emails the owner a warning, and the tenth pauses code entry for
  24 hours and emails the owner again. A right code or a password reset does
  not reopen the window, so neither buys more guesses.
  Someone who knows the password can keep an account paused this way. The
  owner can still sign in with a recovery code, which neither the pause nor
  the per-account limit on codes blocks. Without SMTP no email goes out, so
  an admin can turn off two-factor for the account in Site admin's Accounts
  section, and the owner sets it up again.
- **A worker feature (email, backups, exports, mentions) does nothing.** The
  worker may be down. Check `docker compose ps` and the worker log.
- **The unused-image job fails with "could not resize shared memory
  segment".** Docker gives the Postgres container 64 MB of shared memory by
  default, too little for the job's large reads on a big database. The bundled
  `compose.yaml` sets `shm_size: 1g` on the `db` service; if you use your own
  compose file, add the same line there.
