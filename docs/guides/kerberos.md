# Windows sign-in (Kerberos)

People on a domain-joined Windows PC, in the office, open the sign-in page
and are signed in with their Windows account, without typing a password.
The browser sends a Kerberos ticket (SPNEGO, the `Negotiate` scheme);
Syntra checks it with a keytab from Active Directory and maps it to the
account Directory Sync made for that person.

**You need:**

- An Active Directory domain, and a directory source that syncs it into
  Syntra with **Login** mapped from `sAMAccountName` (the default) or
  `userPrincipalName`.
- Syntra on HTTPS, at a host name in DNS as an A record
  (`sso.corp.example.com` below).
- A domain administrator for steps 1 and 2.
- `access.manage` for step 3 and `policy.manage` for step 4.

## How it behaves

- **Off by default**, and asked only where a policy rule says so (step 4).
  People outside the office never see a browser credential prompt.
- **One automatic attempt.** The sign-in page asks once per browser tab, and
  not again for 10 minutes. If the browser has no ticket, or the ticket is
  refused, the normal sign-in page stays. After signing out, the tab does not
  sign in again by itself.
- **A first factor, like a password.** The authentication policy then decides
  whether a second factor is needed, exactly as for a password sign-in.
- **Existing accounts only.** The ticket's `user@REALM` must match exactly one
  active account that came from the configured directory source. A local
  account with the same login is never used. No account is created.
- **The PAC is not read.** Group membership comes from Directory Sync, never
  from the ticket.
- **AES only.** Tickets encrypted with RC4 or DES are refused. NTLM is
  refused.
- **Mutual authentication.** Syntra answers with a signed reply the browser
  can check.

## 1. Create the service account

On a domain controller, in PowerShell:

```powershell
New-ADUser -Name svc-syntra -SamAccountName svc-syntra `
  -AccountPassword (Read-Host -AsSecureString 'Password') `
  -Enabled $true -PasswordNeverExpires $true -CannotChangePassword $true
Set-ADUser svc-syntra -KerberosEncryptionType AES256,AES128
```

The second line sets **This account supports Kerberos AES 256 bit
encryption** (and 128). Without it, the domain controller issues RC4 tickets
for the service and every sign-in is refused with `unsupported_enctype`.

## 2. Register the name and export a keytab

Register the host name people type, with the `HTTP` service class (it covers
HTTPS too):

```powershell
setspn -S HTTP/sso.corp.example.com CORP\svc-syntra
```

Export a keytab with an AES key:

```powershell
ktpass /princ HTTP/sso.corp.example.com@CORP.EXAMPLE.COM `
  /mapuser CORP\svc-syntra /crypto AES256-SHA1 `
  /ptype KRB5_NT_PRINCIPAL /pass * /out syntra.keytab
```

`ktpass` sets the account's password and raises its key version number
(kvno). Upload the new keytab every time you run it.

On a Samba domain controller:

```sh
samba-tool spn add HTTP/sso.corp.example.com svc-syntra
samba-tool domain exportkeytab syntra.keytab --principal=HTTP/sso.corp.example.com
```

The keytab is a password: keep it off shared drives and delete it once
uploaded.

## 3. Turn it on in Syntra

In the console, **Access → Identity providers → Windows sign-in**:

1. **Realm**: `CORP.EXAMPLE.COM`. **Service principal**:
   `HTTP/sso.corp.example.com`, without the realm.
2. **Directory source**: the source that syncs this domain. **Match accounts
   by**: what that source maps to **Login**. Syntra refuses a source that maps
   another attribute.
3. **Save**, then **Upload keytab**. Syntra keeps the AES keys only, sealed in
   the vault, and lists each by principal, version and enctype. Keys it left
   out (RC4, DES) are named. The keys are never shown again.
4. Tick **Turn on Windows sign-in** and **Save**. This is refused until the
   keytab has a key for the service principal.

**Rotating the key:** run `ktpass` with `/in old.keytab` so the new keytab
holds the old and the new version, and upload it. Every version in the
keytab is accepted, so tickets issued before the change keep working until
they expire (10 hours by default). Later, upload a keytab with the new
version only. An upload replaces the whole keytab.

## 4. Choose where browsers are asked

In **Access → Authentication policy**, **Add a rule**:

- **Outcome**: **Ask for Windows sign-in**.
- **Source addresses**: your office networks, for example `10.0.0.0/8`.
- **Devices**: **Windows**, if Macs and phones share those networks.

Without such a rule nobody is asked. A rule with no conditions asks every
browser everywhere, which shows a credential prompt to people outside the
domain.

These rules are evaluated before anybody is known, so they cannot match on
groups or contract attributes, and an application condition never matches on
the sign-in page.

## 5. Let browsers send the ticket

Browsers send a ticket only to sites they trust for it.

**Edge and Chrome on Windows** use the Windows **Local intranet** zone. In a
Group Policy object: **Computer Configuration → Administrative Templates →
Windows Components → Internet Explorer → Internet Control Panel → Security
Page → Site to Zone Assignment List**, add `https://sso.corp.example.com` with
value `1`. The Edge and Chrome policy **AuthServerAllowlist**
(`sso.corp.example.com`) works as well and also covers macOS and Linux.

Chrome and Edge resolve a CNAME and ask for a ticket for the name it points
to, unless the **DisableAuthNegotiateCnameLookup** policy is set. Use an A
record, or register the SPN for the canonical name.

**Firefox**: set `network.negotiate-auth.trusted-uris` to
`https://sso.corp.example.com`, or in `policies.json`:

```json
{ "policies": { "Authentication": { "SPNEGO": ["https://sso.corp.example.com"] } } }
```

## 6. Test it

On a domain-joined PC on an office network, signed in to Windows as a synced
user, open `https://sso.corp.example.com/login` in a fresh window.

- **Signed in, or asked for a second factor**: it works. `klist` lists a
  ticket for `HTTP/sso.corp.example.com`. **Activity** shows `auth.login` with
  `method: kerberos` and the principal.
- **The sign-in page stays**: open **Activity** and filter on `auth.login`
  failures. The `reason` says what happened:

| Reason | What to do |
|---|---|
| no event at all | The browser sent nothing. Check step 5, and that a step 4 rule matches this address. |
| `ntlm` | The browser fell back to NTLM: it found no ticket for the name. Check the SPN with `setspn -Q HTTP/sso.corp.example.com`, and that the PC can reach a domain controller. |
| `unsupported_enctype` | The ticket is RC4 or DES. Run step 1's `Set-ADUser` line, then `klist purge` on the PC. |
| `no_key` | The keytab has no key for the ticket's version or enctype. Upload a keytab from the latest `ktpass`. |
| `decrypt_failed` | The key does not match the account's password. Run `ktpass` again and upload that keytab. |
| `wrong_service` / `wrong_realm` | The ticket is for another name or realm than the settings. |
| `clock_skew` / `ticket_expired` | The PC's or Syntra's clock is more than 5 minutes off. |
| `replay` | The same ticket was sent twice. Retry once; repeated, look for a proxy replaying requests. |
| `no_match` / `ambiguous` | No account, or more than one, has that login. |
| `local_account` / `other_source` | The account with that login was not made by the configured directory source. |
| `inactive` | The account is not active. |
| `source_unusable` | The directory source no longer maps the matched attribute to **Login**. |
| `unsupported_name` | A computer or service principal, or an enterprise name with `sAMAccountName` matching. |

No ticket bytes are ever recorded.

## Limits

- **Header size.** Syntra accepts request headers up to 16 KiB in total
  (the Node.js default). People in many groups carry large tickets, and a
  larger request is refused before Syntra sees it. A reverse proxy in front of
  Syntra needs room too (nginx: `large_client_header_buffers 4 32k;`).
- **Behind a proxy**, the source address a step 4 rule checks is the one
  Syntra trusts from the proxy ([`TRUST_PROXY`](../configure.md#trust_proxy-and-proxy-notes)). Without it,
  every request comes from the proxy's address.
- **Channel bindings** a browser sends are not checked against the TLS
  connection, because TLS usually ends at a proxy in front of Syntra.
- **One realm** per tenant. Cross-realm trusts work only when the user's
  realm is the configured realm.
- **No delegation.** Syntra does not use forwarded tickets.

The audit events for the settings are `kerberos.settings_changed`,
`kerberos.keytab_uploaded` (principals, versions and enctypes, never keys) and
`kerberos.keytab_removed`. They are in the **Configuration changes** webhook
group.
