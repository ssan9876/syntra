# Prepare Active Directory for Syntra

The domain side of an Active Directory target: the OUs Syntra writes to, the
service account it binds as, the rights that account needs, and the
certificate that lets the domain controller serve LDAPS. Do this first, then
[provision accounts into Active Directory](provision-active-directory.md).
For both done end to end on a real domain, with the diagnosis and every
screen, see the
[walkthrough](active-directory-walkthrough.md).

**You need:**

- A Domain Admin, or an Enterprise Admin for step 4 if the domain has no
  certificate authority yet.
- PowerShell with the `ActiveDirectory` module, on a domain controller or a
  machine with RSAT installed.
- Root on the Syntra host.

The examples use the domain `corp.example.com` (NetBIOS name `CORP`) and the
domain controller `dc01.corp.example.com`. Replace them with your own. To find
your values:

```powershell
(Get-ADDomain).DistinguishedName          # DC=corp,DC=example,DC=com
(Get-ADDomain).NetBIOSName                # CORP
(Get-ADDomainController -Filter *).HostName   # dc01.corp.example.com
```

## 1. Create the OUs

Keep what Syntra writes in its own subtree, apart from the people a directory
source reads. A provisioning mistake then cannot touch accounts it did not
create, and a leaver moved to the archive drops out of the sync on its own.

```
DC=corp,DC=example,DC=com
├── OU=Company              ← a directory source reads this (if you sync from AD)
├── OU=Service Accounts
│   └── svc-syntra
└── OU=Syntra               ← the target writes here
    ├── OU=Users            ← base DN: new accounts
    ├── OU=Groups           ← entitlement search base: groups Syntra may grant
    └── OU=Leavers          ← archive container
```

```powershell
$domain = (Get-ADDomain).DistinguishedName
New-ADOrganizationalUnit -Name "Service Accounts" -Path $domain
New-ADOrganizationalUnit -Name "Syntra" -Path $domain
foreach ($ou in "Users", "Groups", "Leavers") {
  New-ADOrganizationalUnit -Name $ou -Path "OU=Syntra,$domain"
}
```

**The archive container must not be inside any directory source's search
base.** If it is, an archived leaver still looks present to the sync, and
nothing reports an error. A source that reads `OU=Company` and a target that
archives to `OU=Leavers,OU=Syntra` are fine. A source that reads the whole
domain is not.

## 2. Create the service account

Put it **outside** `OU=Syntra`. The account gets full control over that
subtree in the next step, and it should not have full control over itself.

```powershell
New-ADUser -Name "svc-syntra" -SamAccountName "svc-syntra" `
  -UserPrincipalName "svc-syntra@corp.example.com" `
  -Path "OU=Service Accounts,$domain" `
  -Description "Syntra provisioning bind account. Do not use interactively." `
  -AccountPassword (Read-Host -AsSecureString "Password for svc-syntra") `
  -Enabled $true -PasswordNeverExpires $true -CannotChangePassword $true `
  -AccountNotDelegated $true
```

- **Password.** Use a long random one, 32 characters or more; nobody types it
  except into Syntra. Store it where you keep other service credentials.
- **Never expires.** An expired bind password stops every run with
  `data 532`. If your policy requires rotation, set a new password in AD, then
  enter it under **Bind password** on the target and **Test connection**.
- **No groups.** Leave it in Domain Users only. It is never a Domain Admin,
  Account Operator or any other privileged group. Check:

  ```powershell
  (Get-ADUser svc-syntra -Properties MemberOf).MemberOf   # expect nothing
  ```

- **Optional:** deny it interactive and Remote Desktop sign-in with a GPO
  (**Deny log on locally**, **Deny log on through Remote Desktop Services**).
  Syntra uses an LDAP simple bind, so neither affects it.

The **Bind DN** Syntra asks for is the account's distinguished name:

```powershell
(Get-ADUser svc-syntra).DistinguishedName
# CN=svc-syntra,OU=Service Accounts,DC=corp,DC=example,DC=com
```

## 3. Delegate rights

Give the account full control over `OU=Syntra` and everything under it:

```powershell
dsacls "OU=Syntra,$domain" /I:T /G "CORP\svc-syntra:GA"
```

That covers everything the target does inside the subtree:

| What Syntra does | Right it uses |
|---|---|
| Create a user in the base DN, set its attributes and initial password | Create child `user`, write property, Reset Password |
| Update, rename, disable and enable an account | Write property (`userAccountControl`, the profile's attributes) |
| Add and remove group members | Write `member` on groups in the entitlement search base |
| Archive a leaver (move to the archive container) | Delete child at the source, create child at the archive |
| Delete a leaver's account (**Delete accounts after N days inactive**) | Delete |
| Create OUs (**Mirror org units as OUs**) | Create child `organizationalUnit` under the org-unit root |
| Set a password (**Sync passwords from Syntra**) | Reset Password |

Grant extra rights only if your setup puts something outside `OU=Syntra`.

**Groups elsewhere.** To let Syntra grant a group that lives outside
`OU=Groups,OU=Syntra`, give the account write access to that group's `member`
attribute and nothing else. Point the entitlement search base at a base that
contains those groups.

```powershell
dsacls "CN=VPN Users,OU=Groups,$domain" /G "CORP\svc-syntra:WP;member"
```

Never point the entitlement search base at `CN=Users` or `CN=Builtin`, which
hold Domain Admins and other privileged groups. AdminSDHolder resets their
permissions every hour, so writes to them fail, and they should never appear
as grantable in the first place.

**An archive container elsewhere.** Let the account create users in it:

```powershell
dsacls "OU=Deactivated,$domain" /I:T /G "CORP\svc-syntra:CC;user"
```

**Write-back to a directory source** (deactivating a user disables their AD
account) needs write access to `userAccountControl` on the OU the *source*
reads. That OU is not the one the target writes to. See
[Active Directory in practice](../operate.md#the-domain-subtrees-and-the-service-account).

Check the delegation took:

```powershell
(Get-Acl "AD:OU=Syntra,$domain").Access |
  Where-Object IdentityReference -like "*svc-syntra*" |
  Format-Table ActiveDirectoryRights, InheritanceType, ObjectType -AutoSize
```

## 4. Give the domain controller a certificate

Syntra connects to the domain controller only over TLS, using LDAPS on port
636 or StartTLS on 389. The target has no plaintext option, because Active
Directory refuses a password write over an unencrypted connection. **A domain
controller serves TLS only once it holds a certificate for Server
Authentication.** Without one, port 636 still accepts connections and then
resets them, so Syntra reports `read ECONNRESET`.

### Check whether it already has one

On the domain controller:

```powershell
Get-ChildItem Cert:\LocalMachine\My |
  Where-Object { $_.EnhancedKeyUsageList.FriendlyName -contains "Server Authentication" } |
  Format-List Subject, DnsNameList, Issuer, NotAfter
```

If this lists a certificate that hasn't expired and whose `DnsNameList`
includes the DC's hostname, skip to [step 5](#5-make-syntra-trust-the-ca). An
existing enterprise CA usually issued one already.

### Install an enterprise CA

If the domain has no CA, install Active Directory Certificate Services as an
**Enterprise Root CA**. Domain controllers then request a certificate from it
by themselves.

```powershell
Install-WindowsFeature ADCS-Cert-Authority -IncludeManagementTools
Install-AdcsCertificationAuthority -CAType EnterpriseRootCa `
  -CACommonName "Corp Root CA" -KeyLength 4096 -HashAlgorithmName SHA256 `
  -ValidityPeriod Years -ValidityPeriodUnits 10 -Force
```

- Installing a CA is a change to the whole forest and is not casually
  reversible. Microsoft recommends a member server rather than a domain
  controller. A DC is common in a small domain or a lab.
- The CA's own certificate lasts 10 years here. The DC certificates it issues
  last a year and renew automatically.

Then, on **each domain controller** Syntra may connect to:

```powershell
certutil -pulse                # request the certificate now instead of waiting
Restart-Service NTDS -Force    # only if port 636 still resets a minute later
```

Run the certificate check above again. Note the names in `DnsNameList`: the
URL in Syntra must use one of them.

### Use the hostname, not the IP address

Connect as `ldaps://dc01.corp.example.com:636`. Certificate verification
checks the name in the URL against the certificate, so an IP address fails,
and so does a name the certificate doesn't list. The bare domain name
(`corp.example.com`) resolves to *any* DC, and may not be in every DC's
certificate. Use a DC's own name unless you've checked.

The Syntra host has to resolve that name. Point its DNS at the domain
controllers, or add a record for the DC on the DNS server it uses. A `.local`
domain needs one more change on Linux hosts; see
[Active Directory in practice](../operate.md#the-host).

### Check from Windows

```powershell
$tcp = New-Object Net.Sockets.TcpClient("dc01.corp.example.com", 636)
$tls = New-Object Net.Security.SslStream($tcp.GetStream())
$tls.AuthenticateAsClient("dc01.corp.example.com")
$tls.RemoteCertificate.Subject      # CN=dc01.corp.example.com
$tcp.Close()
```

If `AuthenticateAsClient` fails, or the System event log on the DC shows
**Schannel event 36886** ("No suitable default server credential exists"),
the DC still has no usable certificate.

## 5. Make Syntra trust the CA

Node, which Syntra runs on, **ignores the system CA store**.
`update-ca-certificates` makes `openssl` and `curl` trust your CA, and does
nothing for Syntra. Hand Node the CA certificate with `NODE_EXTRA_CA_CERTS`.
Never turn off **Verify the directory server's TLS certificate** to get past
this.

Export the CA certificate as PEM, on any domain controller. Every domain
member has it in its Trusted Root store:

```powershell
$ca = Get-ChildItem Cert:\LocalMachine\Root |
  Where-Object Subject -like "CN=Corp Root CA*" | Select-Object -First 1
$ca.Thumbprint                                     # note this
[IO.File]::WriteAllBytes("C:\corp-ca.cer", $ca.RawData)
certutil -encode C:\corp-ca.cer C:\corp-ca.pem
```

`RawData` is the public certificate only, with no private key. Don't use
`certutil -ca.cert` from PowerShell: PowerShell splits `-ca.cert` into two
arguments, and the command quietly writes nothing.

Copy the PEM to the Syntra host and check that it's the same certificate. The
SHA-1 fingerprint must match the thumbprint above:

```bash
openssl x509 -in corp-ca.pem -noout -subject -fingerprint -sha1
```

### Docker Compose (Quickstart, Proxmox LXC, Unraid)

Compose does not pass `NODE_EXTRA_CA_CERTS` through, so mount the file into
the `api` container and set it there, in `docker-compose.override.yml` beside
`docker-compose.yml`:

```bash
cd /opt/syntra                         # wherever docker-compose.yml is
mkdir -p certs && cp /path/to/corp-ca.pem certs/ && chmod 644 certs/corp-ca.pem
```

```yaml
# docker-compose.override.yml
services:
  api:
    environment:
      NODE_EXTRA_CA_CERTS: /etc/syntra/ca/corp-ca.pem
    volumes:
      - ./certs/corp-ca.pem:/etc/syntra/ca/corp-ca.pem:ro
```

- If the file already has a `services:` key (the Proxmox helper writes one for
  `web`), add `api:` under it rather than a second `services:`.
- With Caddy, `.env` sets `COMPOSE_FILE`, which turns off the automatic
  override: append `:docker-compose.override.yml` to that line.

Then recreate the container and check that Node trusts the DC:

```bash
docker compose up -d api
docker compose exec api node -e "
  require('tls').connect({ host: 'dc01.corp.example.com', port: 636 }, function () {
    console.log('ok, verified:', this.authorized); this.end();
  }).on('error', (e) => console.log('failed:', e.code || e.message));"
```

`ok, verified: true` means the certificate, the name and the trust are all
right.

### Built release (systemd)

Put the PEM where the service can read it and set the variable in Syntra's
`.env`, or in a unit drop-in:

```bash
cp corp-ca.pem /usr/local/share/ca-certificates/corp-ca.crt
echo 'NODE_EXTRA_CA_CERTS=/usr/local/share/ca-certificates/corp-ca.crt' >> /srv/syntra/.env
systemctl restart syntra
openssl s_client -connect dc01.corp.example.com:636 -verify_hostname dc01.corp.example.com \
  -CAfile /usr/local/share/ca-certificates/corp-ca.crt -verify_return_error </dev/null | grep Verify
# Verify return code: 0 (ok)
```

`openssl` passing only proves the certificate and the name. Node reads the
variable at startup, so restart Syntra after setting it.

## 6. Connect

Create the target with these values, as in
[Provision accounts into Active Directory](provision-active-directory.md#1-create-the-target):

| Field | Value |
|---|---|
| URL | `ldaps://dc01.corp.example.com:636`, or `ldap://dc01.corp.example.com:389` with Transport StartTLS |
| Transport | LDAPS |
| Bind DN | `CN=svc-syntra,OU=Service Accounts,DC=corp,DC=example,DC=com` |
| Base DN | `OU=Users,OU=Syntra,DC=corp,DC=example,DC=com` |
| Entitlement search base | `OU=Groups,OU=Syntra,DC=corp,DC=example,DC=com` |
| Archive container | `OU=Leavers,OU=Syntra,DC=corp,DC=example,DC=com` |

Put only the server in the URL, with no DN after it; the DNs have their own
fields. LDAPS is port **636**. `ldaps://…:389` sends TLS to the plaintext port
and is reset.

**Test connection** should say *all four write rights confirmed*. With empty
OUs it reports two as *not verified*, because there is no account or group yet
to read those rights from. The account one clears after the first run creates
an account. The group one clears once `OU=Groups` holds a group.

## Troubleshooting

| Syntra shows | Cause | Fix |
|---|---|---|
| `read ECONNRESET`, `socket hang up`, `Client network socket disconnected before secure TLS connection was established` | The DC has no Server Authentication certificate, or the URL sends LDAPS to port 389 | [Step 4](#4-give-the-domain-controller-a-certificate); check the port is 636 |
| StartTLS: result code 52, `Error initializing SSL/TLS` | The DC has no certificate | [Step 4](#4-give-the-domain-controller-a-certificate) |
| `unable to verify the first certificate`, `unable to get local issuer certificate`, `self-signed certificate in certificate chain` | Syntra doesn't trust the CA | [Step 5](#5-make-syntra-trust-the-ca), then restart Syntra |
| `Hostname/IP does not match certificate's altnames` | The URL uses an IP address or a name the certificate doesn't list | Use a name from the certificate's `DnsNameList` |
| `certificate has expired` | Auto-renewal stopped | `certutil -pulse` on the DC; check the CA is running |
| `getaddrinfo ENOTFOUND` | The Syntra host can't resolve the DC's name | DNS, and `.local` on Linux: [The host](../operate.md#the-host) |
| `connect ETIMEDOUT`, `connect ECONNREFUSED` | A firewall between Syntra and the DC, or the wrong host | Allow TCP 636 (or 389) from the Syntra host to the DC |
| `InvalidCredentialsError … data 52e` | Wrong bind DN or password | Copy the DN from `Get-ADUser`; re-enter the **Bind password** |
| `… data 532` / `data 773` / `data 533` / `data 775` | Bind password expired / must be changed / account disabled / locked out | Fix the account in AD |
| `INSUFF_ACCESS_RIGHTS`, or *N of 4 write rights not confirmed: … (denied)* | The delegation is missing or on the wrong OU | [Step 3](#3-delegate-rights); check with `Get-Acl` |
| `0000052D` on a create | The initial password does not meet the domain password policy | Raise **Length** under the account profile's **Initial password** |
| *a saved credential can only be reused by a target of the same type and transport* | You changed the URL, transport or certificate check and tested before saving. The stored bind password is never sent to a server the target isn't saved with. | **Save** first, then **Test connection**, or type the **Bind password** again |

If you move the service account to another OU, its DN changes. Update
**Bind DN** on the target, or every bind fails with `data 52e`.

If the service account was ever in a protected group (Administrators, Domain
Admins, Account Operators and similar), removing it leaves `adminCount=1` and
inheritance switched off on the account. That doesn't affect Syntra, but you
can tidy it with `Set-ADUser svc-syntra -Clear adminCount` and by re-enabling
inheritance on the account's **Security → Advanced** page.

Other pitfalls of a real domain, such as DNS resolvers, proxies, write-back
and leavers, are in
[Active Directory in practice](../operate.md#active-directory-in-practice).
