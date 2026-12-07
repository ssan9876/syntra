# Sign in to VPNs and network devices with RADIUS

VPN gateways, firewalls and switch management logins often check a password
against a RADIUS server. Syntra can answer them. It runs a RADIUS listener
(RFC 2865): authentication only, PAP only, over UDP.

**You need:**

- The RADIUS listener running (step 1).
- `access.manage` to add the application, and `token.manage` for a service
  account's app password.

**Not supported:**

- **CHAP, MS-CHAP and EAP.** A request using one is rejected. EAP is what
  802.1X Wi-Fi and wired port authentication (WPA2/WPA3-Enterprise) use, so
  Syntra cannot be the RADIUS server for those.
- **RadSec** (RADIUS over TLS) and RADIUS over TCP.
- **Accounting** (port 1813). Accounting-Request packets are ignored.

## Security

RADIUS over UDP hides the password with MD5 and the shared secret. That is
weak against someone who can record the traffic. Keep the network path
between the clients and the listener trusted: the same site or a VPN, never
the open internet. The listener logs this as a warning on every start.

Every request must carry a **Message-Authenticator** (Blast-RADIUS,
CVE-2024-3596), and every response carries one first. A request without one
is dropped. Turn it on in the client: on most devices it is called
*Message-Authenticator*, *require-message-authenticator* or *RFC 3579*.

## How it fits together

- **One RADIUS application per service** (the VPN, the firewall admin login).
  People must be assigned to it.
- **Clients.** Each application lists the devices allowed to ask (the
  NAS), each with a name, an address or range (`192.0.2.10`,
  `10.20.0.0/24`, `2001:db8::/64`) and its own shared secret. A request from
  an address that matches no client is dropped without a reply. If two
  clients' ranges overlap, the most specific range is tried first, and the
  first whose secret verifies the request is used.
- **Shared secrets** are 40 random characters, made by Syntra, sealed in the
  vault and shown once. **Replace secret** makes a new one; the old one stops
  working within 30 seconds.
- **User name** is the login. **Password** is an app password made for the
  application. The primary password is refused unless **Accept the primary
  password** is on for the application, and also while the person's
  second-factor verification is locked.
- **Every request** goes through the sign-in policy and is audited as
  `radius.auth`, with the client name, NAS-Identifier, NAS-IP-Address and
  Calling-Station-Id. The password is never recorded.
- **Failed sign-ins** are throttled per login on each application (5 in 15
  minutes) and per client address (20), shared with the LDAP listener. A
  throttled login or address is rejected for 1 minute, doubling on each repeat
  up to an hour; the first refusal of each block is audited as
  `radius.auth_throttled`. An app password is still checked during a block.
  Account lockout is respected: a locked login is rejected.
- **All requests** are limited to 600 a minute from one client address and
  6,000 a minute for the tenant. Over the limit a request is rejected.
- **Retransmissions** (same client, identifier and authenticator within 30
  seconds) get the first answer again and are not counted twice.
- **Status-Server** (RFC 5997) is answered with Access-Accept.

## Authenticator codes

Turn on **Ask for an authenticator code** to require TOTP after the password:

1. The client sends the user name and password.
2. Syntra answers **Access-Challenge** with a State and the Reply-Message
   *Enter the code from your authenticator app.*
3. The client asks the person for the code and sends it as the password, with
   the State.

The State is accepted once, from the same client, for the same login, within
2 minutes. Wrong codes count towards the second-factor lockout, as at portal
sign-in. A person without an authenticator app enrolled is rejected. Do not
put the code after the password (`password,123456`): Syntra does not split
passwords.

The client must support Access-Challenge. Most VPN gateways do; many switches
and firewall admin logins do not. With the setting off, a sign-in policy rule
that asks for a second factor rejects the request.

The pending challenge is held by the listener process that sent it. Run one
listener replica when this is on.

## Reply attributes

An Access-Accept carries only the attributes you configure, nothing else:

| Attribute | Value | Per group |
|---|---|---|
| Class | text | yes |
| Filter-Id | text | yes |
| Session-Timeout | seconds | no |
| Idle-Timeout | seconds | no |

**Sent to** a group sends the attribute only to its members; **Everyone**
sends it to all. Use Class or Filter-Id to map Syntra groups to VPN profiles
or firewall roles.

## 1. Run the listener

The listener is its own process. It needs the API's environment (database,
session secret, master key, mail).

| Variable | Default | |
|---|---|---|
| `RADIUS_PORT` | `1812` | UDP. |
| `RADIUS_HOST` | `0.0.0.0` | |
| `RADIUS_HEALTH_PORT` | off | TCP port that accepts connections while the RADIUS socket is bound. |
| `RADIUS_RATE_LIMIT_MAX` | `600` | Requests a minute from one address. |
| `RADIUS_RATE_LIMIT_TENANT_MAX` | ten times the above | Requests a minute for one tenant. |

**Docker Compose:** `docker compose --profile radius up -d`. To keep it
running across updates, add `radius` to `COMPOSE_PROFILES` in `.env`
(`COMPOSE_PROFILES=radius`, or `ldap,radius` with both). Clients are matched by
source address: if the host rewrites it (a userland proxy, a NAT in front),
every request looks like it comes from that address.

**Helm:** set `radius.enabled: true`. Set `radius.service.type` to
`LoadBalancer` or `NodePort` to reach it from outside the cluster (the Service
uses `externalTrafficPolicy: Local` to keep the source address), and
`radius.allowFrom` to limit who can send.

**Release layout or a checkout:** `pnpm start:radius`.

## 2. Add the application

1. **Applications → Add application → By hand**. Name it, choose **Sign-in:
   RADIUS**, and **Save**.
2. Open it. In the **RADIUS** panel, choose the settings and reply attributes,
   and **Save RADIUS settings**.
3. Under **Clients**, enter a **Name** and an **Address or range** and **Add
   client**. Copy the shared secret into the device now: it is shown once.
4. **Assignments**: add the people, groups or org units who may sign in.

## 3. Make passwords

- **A person**: in the portal, **Security → App passwords**, choose the
  application, name it and **Create app password**. The password and the user
  name are shown once.
- **A service account** (a monitoring probe): **Accounts →** the service
  account **→ App passwords**.

## Test it

With FreeRADIUS's `radclient` (the `-x` output shows the reply attributes):

```
echo 'User-Name = "jane", User-Password = "sap_...", Message-Authenticator = 0x00' \
  | radclient -x idm.example.com:1812 auth '<shared secret>'
```

## When a sign-in is rejected

The client sees Access-Reject. The cause is in **Activity** (event
`radius.auth`, or `radius.auth_denied` when the sign-in policy refused it
after the password was accepted) and in the listener's log:

| Log line | What to do |
|---|---|
| `radius request dropped: unknown client address` | Add a client for the address, or check that nothing rewrites the source address. |
| `radius request dropped: no Message-Authenticator. Turn it on in the client` | Turn it on in the device's RADIUS settings. |
| `radius request dropped: Message-Authenticator does not verify, shared secret differs` | Enter the shared secret again, or **Replace secret**. |
| `radius auth failed: CHAP is not supported, use PAP` | Set the device to PAP. The same for MS-CHAP and EAP. |
| `radius auth failed: wrong password or unknown login` | Check the user name and the app password. |
| `radius auth failed: app password expired` | Make a new app password. |
| `radius auth failed: person is not assigned to the application` | Assign them on the application. |
| `radius auth failed: login is locked out` | Unlock the account, or wait for the lock to lift. |
| `radius auth failed: too many failed sign-ins for this login or address` | Wait for the block to lift, or sign in with an app password. |
| `radius auth failed: wrong authenticator code` | Try again with a new code. |
| `radius auth failed: State is unknown, expired or from another client or login` | Sign in again; the code must follow within 2 minutes. |
| `radius auth failed: sign-in policy requires a second factor the application does not ask for` | Turn on **Ask for an authenticator code**, or exclude the application from that rule. |
| `radius auth failed: rate limit reached` | Wait a minute. `RADIUS_RATE_LIMIT_MAX` sets the limit for one address, `RADIUS_RATE_LIMIT_TENANT_MAX` for the tenant. |

Dropped-request lines are logged at most once a minute per client address.
