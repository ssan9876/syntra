# SSH into Linux servers with short-lived certificates

People get an SSH certificate from the portal, valid for hours, for the
servers they are assigned. The servers trust Syntra's SSH CA, so there are no
`authorized_keys` to hand out or clean up. Access ends when the certificate
expires, when somebody revokes it, or when the person loses the access.

**You need:**

- `access.manage` to add the application and make its server token.
- Root on each server, OpenSSH 6.9 or later (for
  `AuthorizedPrincipalsCommand`).
- `tenant.manage` to rotate the CA.

## How it fits together

- **One SSH CA per tenant**, an Ed25519 key made the first time it is needed
  (or with **Create SSH CA**). Its private key is sealed like the tenant's
  other signing keys, with the configured key provider (local master key,
  Vault Transit or AWS KMS). It is never returned by the API, written to a
  log or an export, and a backup carries it sealed only.
- **One SSH application per group of servers.** Assign it to people, groups
  or org units as usual. Its settings decide what the certificate says:
  - **Principals from the person**: templates such as `{login}@{application}`
    (the default). Placeholders: `{login}`, `{emailLocalPart}`,
    `{externalId}`, `{application}` (the application's slug).
  - **Fixed principals**: written as they are, for example a role account
    `deploy@web`.
  - **Maximum lifetime**: 8 hours by default, 24 at most.
  - **Allowed**: terminal (`permit-pty`) on; port, agent and X11 forwarding
    off unless you turn them on.
  - **Source addresses**: addresses or CIDR blocks the certificate may be used
    from (`source-address`). Empty: any.
  - **Issue only after a second factor in the last 10 minutes**: off by
    default.
- **Why `@{application}`.** Every SSH application in a tenant signs with the
  same CA, so a server trusting the CA would accept a certificate issued for
  another application if the principals matched. With the default template a
  certificate for `web` carries `jane@web`, and the server line
  `AuthorizedPrincipalsCommand /bin/echo %u@web` accepts only that. A
  principal without `@<slug>` is accepted by every server that lists it; the
  console warns about one.
- **Issuing.** In the portal, the person opens the application's tile, pastes
  their **public** key and selects **Get certificate**. Syntra checks the
  assignment and the sign-in policy, as for any other application, and asks
  for a second factor if a rule says so. Ed25519, ECDSA, RSA (2048 bits or
  more) and FIDO (`sk-`) keys are accepted; a pasted private key is refused.
- **Validity** is the lifetime asked for, capped by the application's maximum
  and by the end of the access grant that gives the person the application.
  It starts 5 minutes in the past, for clock drift.
- **Key ID** is `<login>:<issue id>`, so the server log
  (`Accepted publickey ... ID jane:7c1e...`) leads to the issue in Syntra.
  Serial numbers are random and unique per tenant. Every issue is audited as
  `ssh.certificate_issued` with the principals, validity, key fingerprint and
  serial; refusals are audited too.
- **Revoking.** **Revoke** on the account page (console) or on the portal's
  SSH page. A certificate is also revoked when the login is deactivated or
  deleted, the person is no longer assigned, or the grant that gave the access
  ends. Servers learn about it from the revoked-keys file they fetch (step 4).

## 1. Add the application

1. **Administration → Applications → Add application → Add by hand.**
2. **Sign-in**: *SSH certificates*. Give it a name; the slug becomes the
   `@<slug>` in principals.
3. **Save application.** It is created with the default settings.
4. Open it, assign it, and change **SSH certificates** if needed.

## 2. Make the server token

If the application page has no CA yet, open **SSH CA** and select
**Create SSH CA**, so the servers fetch a key in step 3.

Under **Server setup**, select **Make server token** (you may be asked to
confirm it is you). The token is shown once and starts `syntra_ssh_`. Servers
use it to fetch the CA keys and the revoked keys of this application and
nothing else. **Replace server token** stops the old one at once.

## 3. Fetch the files on each server

Both files must exist before `sshd` reads the configuration. A missing or
unreadable `RevokedKeys` file makes `sshd` refuse every public key.

```sh
install -m 0600 /dev/null /etc/ssh/syntra-token
printf '%s\n' 'syntra_ssh_...' > /etc/ssh/syntra-token

cat > /usr/local/sbin/syntra-ssh-fetch <<'EOF'
#!/bin/sh
set -eu
T=$(cat /etc/ssh/syntra-token)
B=https://id.example.com/ssh/applications/<application id>
curl -fsS -H "Authorization: Bearer $T" "$B/ca-keys" -o /etc/ssh/syntra_user_ca.pub.new
curl -fsS -H "Authorization: Bearer $T" "$B/revoked-keys" -o /etc/ssh/syntra_revoked_keys.new
mv /etc/ssh/syntra_user_ca.pub.new /etc/ssh/syntra_user_ca.pub
mv /etc/ssh/syntra_revoked_keys.new /etc/ssh/syntra_revoked_keys
EOF
chmod 0755 /usr/local/sbin/syntra-ssh-fetch
/usr/local/sbin/syntra-ssh-fetch
```

The application page shows both URLs. Run the script every 5 minutes, for
example with a systemd timer:

```ini
# /etc/systemd/system/syntra-ssh-fetch.service
[Service]
Type=oneshot
ExecStart=/usr/local/sbin/syntra-ssh-fetch

# /etc/systemd/system/syntra-ssh-fetch.timer
[Timer]
OnBootSec=1min
OnUnitActiveSec=5min

[Install]
WantedBy=timers.target
```

`systemctl enable --now syntra-ssh-fetch.timer`. `sshd` reads both files on
every connection; it does not need a reload when they change.

A failed fetch leaves the previous files in place. The revoked-keys file
lists the tenant's revoked certificates that have not expired (plus an hour),
for every SSH application, because they share the CA.

## 4. Configure sshd

Add the lines from **Server setup** to `/etc/ssh/sshd_config`. With the
default principal template:

```
TrustedUserCAKeys /etc/ssh/syntra_user_ca.pub
RevokedKeys /etc/ssh/syntra_revoked_keys
AuthorizedPrincipalsCommand /bin/echo %u@<slug>
AuthorizedPrincipalsCommandUser nobody
```

The Linux account must exist on the server: Syntra does not create local
accounts. `jane` logs in as `jane`; the certificate's `jane@<slug>` matches.

With other templates the console shows
`AuthorizedPrincipalsFile /etc/ssh/auth_principals/%u` instead. Put the
principals each Linux account accepts in that file, one per line; for a role
account `deploy` with the fixed principal `deploy@web`:

```sh
echo 'deploy@web' > /etc/ssh/auth_principals/deploy
```

Check with `sshd -t`, then `systemctl reload ssh` (or `sshd`).

## 5. Get a certificate

The person opens the tile in the portal (or goes to `/ssh`), pastes the
contents of `~/.ssh/id_ed25519.pub`, and selects **Get certificate**. They save
the result as `~/.ssh/id_ed25519-cert.pub`, next to the key, and connect as
usual: `ssh jane@server`. `ssh-keygen -L -f ~/.ssh/id_ed25519-cert.pub` shows
the principals and validity.

There is no command-line issuing yet: certificates come from a portal
session.

## Rotate the CA

Open any SSH application, select **SSH CA**, then **Rotate SSH CA**. New certificates
are signed with the new key at once. The old key stays in the CA keys file
for the overlap you choose (7 days by default, 1 to 30), so certificates it
signed keep working while servers fetch the new file. Servers that do not
fetch within the overlap refuse new certificates until they do.

## When something does not work

| Symptom | Cause |
|---|---|
| `Permission denied (publickey)` and the server log says `Certificate invalid: name is not a listed principal` | The certificate's principals do not match the `AuthorizedPrincipalsCommand` or principals file. Compare with `ssh-keygen -L`. |
| Server log: `Authentication key ... revoked by file /etc/ssh/syntra_revoked_keys` | The certificate was revoked. Get a new one. |
| Every key refused after the change | `RevokedKeys` names a file that does not exist or `sshd` cannot read. Run the fetch script first. |
| `401` from the fetch script | Wrong or replaced server token, or the application is inactive. |
| **Get certificate** says the access is not available | The person is not assigned the application, or the sign-in policy refuses it. |
