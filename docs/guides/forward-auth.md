# Put Syntra sign-in in front of an application with a reverse proxy

Some applications have no SAML, no OpenID Connect and no LDAP, but can take
the signed-in person from a request header: Grafana's auth proxy, Gitea's
reverse-proxy sign-in, many wikis and dashboards, or a page with no sign-in
at all. Syntra can sit in front of them. The reverse proxy that serves the
application (nginx, Traefik or Caddy) asks Syntra about each request, and
Syntra answers: let it through with these headers, send the browser to sign
in, or refuse.

**You need:**

- nginx with `auth_request` (in the standard build), Traefik 2 or 3, or
  Caddy 2, serving the application on its own hostname.
- `access.manage` in Syntra.

## How it fits together

- **A Proxy application** has an **External URL**: the scheme, host and port
  people open it at, such as `https://wiki.example.com`, with no path. It
  cannot be Syntra's own address.
- **The check.** For every request, the proxy calls the application's check
  URL on Syntra with its **proxy secret** in `X-Syntra-Proxy-Secret`. Syntra
  answers:

  | Answer | When |
  |---|---|
  | `200`, with the identity headers | Signed in to this application and assigned to it |
  | `401` with `Location` (nginx), or `302` (Traefik, Caddy) | Not signed in. The address is the sign-in start on the application's host |
  | `403` | Signed in and not assigned, or the proxy secret or forwarded host is wrong |
  | `404` | No active Proxy application with that id |

  The Traefik and Caddy check URL (`…/verify/redirect`) answers `302` only to
  a page load (`GET` or `HEAD`, `Accept: text/html`, and `Sec-Fetch-Mode`
  absent or `navigate`); a script's request gets `401`.
- **Signing in.** The application's host never sees Syntra's session cookie,
  so a sign-in goes through Syntra and back:
  1. The browser opens `<External URL>/api/forward-auth/<tenant>/<app>/start`,
     which the proxy routes to Syntra. It sets a state cookie on the
     application's host and sends the browser to Syntra.
  2. On Syntra's host, the person signs in if they have to. Syntra checks the
     assignment and the [sign-in policy](../configure.md), so a rule that
     names the application (a second factor, a network) applies. It records
     `application.launch` with `type: proxy` and `flow: forward-auth`.
  3. Syntra sends the browser back to `…/callback` on the application's host
     with a code that lives 1 minute and only works with that browser's state
     cookie. The callback sets the session cookie and returns to the page the
     person asked for.
- **The session cookie** on the application's host is signed by Syntra (HMAC
  with a key derived from `SESSION_SECRET`), names one application and one
  Syntra session, and is `HttpOnly` and `SameSite=Lax`. On `https` it is
  `Secure` and named `__Host-syntra_proxy_<id>`, so another host under the
  same domain cannot plant one. It lasts **Sign-in lasts (minutes)**, 60 by
  default (5 to 1440); after that the browser goes through Syntra again,
  usually without being asked anything.
- **Returning after sign-in** is always to a path on the application's host,
  taken from `X-Forwarded-Uri`. Anything that is not a plain path on that
  host returns to `/` instead.

### What ends a proxy session

Each answer from the check is kept for **30 seconds** in each Syntra API
process. Within 30 seconds of any of these, the check stops letting the
person through:

- signing out of Syntra, or the Syntra session being revoked, expiring or
  timing out idle;
- the account being deactivated;
- the person no longer being assigned the application (then the check answers
  `403`);
- the application being made inactive, deleted, or changed to another
  sign-in type (then `404`);
- a new proxy secret (the old one gets `403`).

Requests through the proxy count as activity on the Syntra session, at most
once a minute, so a person working in the application is not timed out of
Syntra.

**Sign-out URL** (`<External URL>/api/forward-auth/<tenant>/<app>/sign-out`)
removes the cookie from the application's host and opens Syntra. It does not
end the Syntra session; signing out of Syntra does, and that ends every proxy
session within 30 seconds. Point the application's own sign-out link at
either.

### What the application receives

| Header (default name) | Value |
|---|---|
| `Remote-User` | Login |
| `Remote-Email` | Email |
| `Remote-Name` | Display name |
| `Remote-Groups` | Names of the person's active groups, sorted, joined with `,`. A comma in a group name becomes a space |

All four are on every `200`, empty ones included, so the proxy replaces
anything a client sent under those names. Values are UTF-8 bytes; control
characters become spaces. Rename them in the application's **Proxy** panel.
A name is letters, digits and hyphens, and cannot be one HTTP or the proxy
already uses (`Cookie`, `Host`, `Authorization`, `X-Forwarded-*` and similar).

## Who may call the check

Treat the check URL as reachable by anyone who can reach Syntra. What makes
the proxy the only caller that gets an answer:

- **The proxy secret.** The check answers `403` to a request without the
  application's secret, compared in constant time. Syntra keeps only its
  SHA-256. It is shown once, on the first save and on **Issue a new proxy
  secret**. Keep it in the proxy's configuration only; the configurations
  below send it to Syntra and not to the application.
- **`X-Forwarded-Host`** must be the External URL's host and port, as one
  value. A list (`a, b`), another host or a missing header is `403`. It is a
  check that the proxy configuration belongs to this application; it chooses
  nothing. The application the check is for comes from the URL path the
  proxy was configured with.
- **`X-Forwarded-Uri`** chooses only where the browser returns after
  signing in, and is checked as above. `X-Forwarded-Method`, `Accept` and
  `Sec-Fetch-Mode` choose only between `302` and `401`.
- **Your proxy must set these headers itself.** nginx (the configuration
  below), Traefik (unless `forwardedHeaders.trustedIPs` or `insecure` is set
  on the entry point) and Caddy (unless `trusted_proxies` is set) replace
  what a client sent. If you trust forwarded headers from another proxy in
  front, that proxy must replace them too.
- **Keep the application unreachable except through the proxy.** Anyone who
  can reach the application directly can send `Remote-User` themselves.
  Bind it to `127.0.0.1`, a container network or a firewall rule.
- **Optionally, keep the check URL off the internet.** The proxy can call
  Syntra at an internal address (`http://syntra:3000/api/forward-auth/…`);
  the tenant is in the path, so any address that reaches Syntra works.

Applications that read headers as CGI variables (PHP, Python WSGI, Ruby Rack)
see `Remote-User` and `Remote_User` as the same variable. nginx drops headers
with an underscore by default (`underscores_in_headers off`; keep it). The
Traefik and Caddy configurations below remove the underscore spellings.

## 1. Add the application

1. **Applications → Add application → By hand**. Name it, choose **Sign-in:
   Proxy (forward-auth)**, enter the **External URL**, and **Save
   application**.
2. Copy the **Proxy secret**. It is shown once. The configuration under it
   has the secret filled in; choose nginx, Traefik or Caddy and **Copy
   configuration**.
3. **Assignments**: add the people, groups or org units who may use it.

The tile in the portal opens the External URL.

The application's page has the same configuration in its **Proxy
(forward-auth)** panel, with `<proxy secret>` in place of the secret. Change
the header names or **Sign-in lasts (minutes)** there and **Save proxy
settings**; the configuration follows.

The administration API is `PUT /api/admin/applications/{id}/proxy` and `GET`
on the same path. Saving is audited as `access.proxy_configured`, never with
the secret.

## 2. Configure the proxy

The configuration has three parts, whatever the proxy:

- the check, on every request, with the secret;
- the path `/api/forward-auth/<tenant>/<app>/` on the application's host,
  routed to Syntra **without** the check (sign-in start, callback and
  sign-out live there);
- the identity headers from the check's answer, set on the request to the
  application.

Replace `<application address>` with where the proxy reaches the
application, and `<proxy secret>` with the secret. The examples use
`https://wiki.example.com` for the application and `https://idm.example.com`
for Syntra; the console fills in your own addresses and ids.

### nginx

In the `server` block for the application's host:

```nginx
location = /_syntra_verify {
    internal;
    proxy_pass https://idm.example.com/api/forward-auth/<tenant-id>/<application-id>/verify;
    proxy_ssl_server_name on;
    proxy_pass_request_body off;
    proxy_set_header Content-Length "";
    proxy_set_header X-Syntra-Proxy-Secret "<proxy secret>";
    proxy_set_header X-Forwarded-Host $http_host;
    proxy_set_header X-Forwarded-Uri $request_uri;
    proxy_set_header X-Forwarded-Method $request_method;
}

location /api/forward-auth/<tenant-id>/<application-id>/ {
    proxy_pass https://idm.example.com;
    proxy_redirect off;
    proxy_ssl_server_name on;
}

location / {
    auth_request /_syntra_verify;
    auth_request_set $syntra_signin $upstream_http_location;
    error_page 401 =302 $syntra_signin;
    auth_request_set $syntra_remote_user $upstream_http_remote_user;
    auth_request_set $syntra_remote_email $upstream_http_remote_email;
    auth_request_set $syntra_remote_name $upstream_http_remote_name;
    auth_request_set $syntra_remote_groups $upstream_http_remote_groups;
    proxy_set_header Remote-User $syntra_remote_user;
    proxy_set_header Remote-Email $syntra_remote_email;
    proxy_set_header Remote-Name $syntra_remote_name;
    proxy_set_header Remote-Groups $syntra_remote_groups;
    proxy_pass <application address>;
}
```

nginx's `auth_request` accepts only `2xx`, `401` and `403` from the check,
which is why nginx uses `…/verify` (always `401`) and turns it into a
redirect with `error_page`.

Keep `proxy_redirect off` on the sign-in path. Without it nginx rewrites
Syntra's redirect to the application's host, and the sign-in loops.

### Traefik

File provider, dynamic configuration. Add the router's usual `entryPoints`
and `tls` to both routers.

```yaml
http:
  middlewares:
    syntra-wiki-secret:
      headers:
        customRequestHeaders:
          X-Syntra-Proxy-Secret: "<proxy secret>"
    syntra-wiki-auth:
      forwardAuth:
        address: "https://idm.example.com/api/forward-auth/<tenant-id>/<application-id>/verify/redirect"
        authResponseHeaders:
          - "Remote-User"
          - "Remote-Email"
          - "Remote-Name"
          - "Remote-Groups"
    syntra-wiki-strip:
      headers:
        customRequestHeaders:
          X-Syntra-Proxy-Secret: ""
          Remote_User: ""
          Remote_Email: ""
          Remote_Name: ""
          Remote_Groups: ""
  routers:
    wiki:
      rule: "Host(`wiki.example.com`)"
      middlewares: [syntra-wiki-secret, syntra-wiki-auth, syntra-wiki-strip]
      service: wiki
    syntra-wiki:
      rule: "Host(`wiki.example.com`) && PathPrefix(`/api/forward-auth/<tenant-id>/<application-id>/`)"
      service: syntra-wiki
  services:
    wiki:
      loadBalancer:
        servers:
          - url: "<application address>"
    syntra-wiki:
      loadBalancer:
        passHostHeader: false
        servers:
          - url: "https://idm.example.com"
```

Traefik's `forwardAuth` cannot add a header to the check by itself. The
`-secret` middleware adds the secret to the request before the check, and
`-strip` removes it again before the application sees the request. Keep the
three in that order. The longer `syntra-wiki` rule wins over `wiki` for the
Syntra path.

With Docker labels the same settings go on the application's container:
`traefik.http.middlewares.syntra-wiki-auth.forwardauth.address=…`,
`…forwardauth.authResponseHeaders=Remote-User,Remote-Email,Remote-Name,Remote-Groups`,
and so on.

### Caddy

```caddyfile
https://wiki.example.com {
	handle /api/forward-auth/<tenant-id>/<application-id>/* {
		reverse_proxy https://idm.example.com {
			header_up Host {upstream_hostport}
		}
	}
	handle {
		request_header -Remote_User
		request_header -Remote_Email
		request_header -Remote_Name
		request_header -Remote_Groups
		forward_auth https://idm.example.com {
			uri /api/forward-auth/<tenant-id>/<application-id>/verify/redirect
			header_up Host {upstream_hostport}
			header_up X-Syntra-Proxy-Secret "<proxy secret>"
			copy_headers Remote-User Remote-Email Remote-Name Remote-Groups
		}
		reverse_proxy <application address>
	}
}
```

`header_up` inside `forward_auth` goes to Syntra only, so the application
never receives the secret.

## 3. Check it works

1. In a private window, open the External URL. The browser goes to Syntra's
   sign-in, then back to the page you opened.
2. In the application, check who you are signed in as.
3. As someone who is not assigned, the proxy answers `403`.
4. Sign out of Syntra. Within 30 seconds the application sends you to sign
   in again.

## When it does not work

| What you see | Cause and what to do |
|---|---|
| `403` for everyone, and Syntra's log has `forward-auth check refused: proxy secret missing or wrong` | The proxy sends no secret or an old one. Copy the secret again, or issue a new one and update the proxy. For Traefik, check the `-secret` middleware comes first. |
| `403` for everyone, and `forward-auth check refused: X-Forwarded-Host is not the external URL host` | The External URL's host or port differs from the one people open, or something in front of the proxy sends its own `X-Forwarded-Host`. Fix the External URL, or make the front proxy replace the header. |
| `404` from the check | The application is inactive, deleted, not a Proxy application, or not saved yet. Or the proxy calls another tenant's path. |
| A sign-in loop | The proxy does not route `/api/forward-auth/<tenant>/<app>/` to Syntra, or it runs the check on that path too. Route it to Syntra before the check. nginx: `proxy_redirect off` is missing from that location. |
| `Sign-in not completed` after signing in | The sign-in took longer than 1 minute between Syntra and the callback, or the browser refused the state cookie. Open the application again. |
| `Not available to you` | The person is not assigned the application, or a sign-in policy rule refuses it. Check **Assignments** and **Activity**. |
| The application sees no headers | nginx: the `auth_request_set` lines are missing, or a header was renamed in Syntra without updating them. Traefik: `authResponseHeaders`. Caddy: `copy_headers`. Copy the configuration again. |

## Limits

- One External URL per application, an origin with no path. To protect two
  hosts, add two Proxy applications.
- The person's identity reaches the application only in request headers. No
  tokens, no claims mapping, no per-application claim sets.
- Not yet run against real nginx, Traefik or Caddy; see
  [Compatibility](../compatibility.md).
