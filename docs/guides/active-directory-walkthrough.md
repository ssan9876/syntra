# Walkthrough: from `read ECONNRESET` to a working AD target

A real setup, start to finish, with every command and every screen. It starts
where many people start: an Active Directory target saved in Syntra, and
**Test connection** answering only `Error: read ECONNRESET`. It ends with a
verified LDAPS connection, a service account that holds no admin rights, an
account profile, a business rule, and a checklist for the first run.

The two task guides give the short version:
[Prepare Active Directory for Syntra](prepare-active-directory.md) and
[Provision accounts into Active Directory](provision-active-directory.md).
This page shows *why* each step is there, what we checked before changing
anything, and what went wrong on the way.

**The example environment.** Replace these with your own:

| | Value |
|---|---|
| Domain | `example.local` (NetBIOS `EXAMPLE`), DN `DC=example,DC=local` |
| Domain controller | `DC-01.example.local`, 192.0.2.20. A Windows Server VM, here on Proxmox VE |
| Syntra | Docker Compose install in `/opt/syntra` (the Proxmox LXC helper's layout) |
| Existing OU | `OU=Staff`, holding only the `svc-syntra` account |

## 1. The starting point

The target had been saved with:

| Field | Value as found |
|---|---|
| URL | `ldaps://example.local:389/DC=example,DC=local` |
| Transport | LDAPS |
| Bind DN | `CN=svc-syntra,OU=Staff,DC=example,DC=local` |
| Base DN | `OU=Users,OU=Staff,DC=example,DC=local` |
| Entitlement search base | `OU=Groups,OU=Staff,DC=example,DC=local` |
| Archive container | `OU=Leavers,OU=Staff,DC=example,DC=local` |

**Test connection** said `Error: read ECONNRESET`, and the API log said
nothing more. Three things in that table turned out to be wrong, and none of
them shows up in the error message.

## 2. Diagnose before changing anything

Every check in this section only reads. Run them from the Syntra host, inside
the API container, because the container's view of DNS and trust is the one
that counts.

**Does the name resolve, and does TLS work at all?** This tries a TLS
handshake on both ports with verification off, so a trust problem can't hide
a transport problem:

```bash
cd /opt/syntra
docker compose exec api node -e "
const tls = require('tls');
require('dns').lookup('example.local', { all: true }, (e, a) => console.log('dns', e ? e.code : a));
for (const port of [389, 636]) {
  const s = tls.connect({ host: 'example.local', port, rejectUnauthorized: false, timeout: 5000 }, () => {
    const c = s.getPeerCertificate();
    console.log(port, 'TLS ok', c.subject?.CN, c.subjectaltname); s.end();
  });
  s.on('error', (e) => console.log(port, 'TLS error', e.code || e.message));
}"
```

The answer was `dns 192.0.2.20`, then `389 TLS error ECONNRESET` and
`636 TLS error ECONNRESET`. DNS works, and both ports accept a TCP connection
and then hang up as soon as TLS starts.

**Ask the DC directly with StartTLS.** A domain controller answers a StartTLS
request with a proper LDAP result code, which says far more than a reset
does. This sends the raw StartTLS request on 389:

```bash
docker compose exec api node -e "
const net = require('net');
const s = net.connect(389, 'example.local', () => {
  const oid = Buffer.from('1.3.6.1.4.1.1466.20037');
  s.write(Buffer.concat([Buffer.from([0x30,0x1d,0x02,0x01,0x01,0x77,0x18,0x80,0x16]), oid]));
});
s.on('data', (d) => { const i = d.indexOf(Buffer.from([0x0a,0x01])); console.log('resultCode', d[i+2], d.toString('latin1').match(/[ -~]{12,}/g)); s.destroy(); });"
```

It returned result code **52** (`unavailable`) with the text
*Error initializing SSL/TLS*. That is the domain controller saying it has no
certificate to offer. Nothing on the Syntra side can fix that.

**What was wrong, then:**

1. **The DC had no Server Authentication certificate**, so every TLS
   handshake was reset. This was the cause of `ECONNRESET`.
2. **`ldaps://` on port 389.** LDAPS is port 636. TLS sent to the plaintext
   port is reset too, so this would have failed even with a certificate.
3. **A DN in the URL.** The URL takes only the server. Base DNs have their
   own fields.

## 3. Get to the domain controller

You need an elevated PowerShell on the DC, as a Domain Admin. RDP is the
easiest way in. If the DC is a VM, the hypervisor's console works too. On
Proxmox VE that's **VM → Console** (noVNC).

- The noVNC console is fine for typing by hand. Text pasted or typed
  automatically through it can lose **Shift**: `$` arrives as `4`, `|` as
  `\`, and capitals come out lowercase. If you automate input, check each
  line on screen before pressing Enter.
- Sign in at the lock screen with **Ctrl+Alt+Del** from noVNC's side panel
  (the **A** button), not from your own keyboard.

## 4. Look at the domain first

All of these only read. Run them before changing anything, because the
answers decide what to change.

```powershell
$d = Get-ADDomain
$d.DistinguishedName; $d.NetBIOSName; $d.DNSRoot
(Get-ADDomainController -Filter *).HostName
```

This gave `DC=example,DC=local`, `EXAMPLE`, `example.local` and
`DC-01.example.local`. The last one is the name the Syntra URL needs.

```powershell
# Is there an enterprise CA, and does this DC hold a certificate?
Get-WindowsFeature ADCS-Cert-Authority | Format-Table Name, InstallState
Get-ADObject -SearchBase ("CN=Enrollment Services,CN=Public Key Services,CN=Services," +
  (Get-ADRootDSE).configurationNamingContext) -Filter * | Select-Object -ExpandProperty Name
Get-ChildItem Cert:\LocalMachine\My |
  Format-List Subject, DnsNameList, Issuer, NotAfter, EnhancedKeyUsageList
```

In this walkthrough the CA had just been installed, so these showed:

- an enterprise CA, `example-DC-01-CA`, valid for 10 years;
- a certificate for `CN=DC-01.example.local`, issued by that CA, with
  **Server Authentication** and a `DnsNameList` of **only
  `DC-01.example.local`**.

The certificate doesn't list `example.local`. So the URL must name
`DC-01.example.local`, even though `example.local` resolves to the same
address. If your output shows no CA and no certificate, do
[step 4 of the prep guide](prepare-active-directory.md#4-give-the-domain-controller-a-certificate)
first (`Install-AdcsCertificationAuthority`, then `certutil -pulse`).

```powershell
# What OUs exist, what is in them, and what is the service account?
Get-ADOrganizationalUnit -Filter * -Properties ProtectedFromAccidentalDeletion |
  Format-Table DistinguishedName, ProtectedFromAccidentalDeletion -AutoSize
Get-ADUser -SearchBase "OU=Staff,DC=example,DC=local" -Filter * |
  Format-Table SamAccountName, DistinguishedName -AutoSize
Get-ADUser svc-syntra -Properties MemberOf, PasswordNeverExpires |
  Format-List DistinguishedName, Enabled, PasswordNeverExpires, MemberOf
```

This turned up two more problems:

4. **None of the OUs the target pointed at existed.** There was
   `OU=Domain Controllers` and `OU=Staff`, and `OU=Staff` held only
   `svc-syntra`. `OU=Users`, `OU=Groups` and `OU=Leavers` had never been
   created.
5. **`svc-syntra` was a member of `BUILTIN\Administrators`.** On a domain
   controller that is effectively Domain Admin. If the bind password leaked,
   the whole domain would go with it.

## 5. Trust the CA in Syntra

Do this before reorganising the domain, so you can prove TLS works
separately from rights.

**Check that TLS now works.** Run the handshake test from section 2 again
against `DC-01.example.local` on 636. It should now say `TLS ok
DC-01.example.local … DNS:DC-01.example.local`, with
`UNABLE_TO_VERIFY_LEAF_SIGNATURE` from the verification check. The transport
works, and Syntra just doesn't trust the CA yet.

**Export the CA certificate on the DC**, from the Trusted Root store:

```powershell
$ca = @(Get-ChildItem Cert:\LocalMachine\Root |
  Where-Object Subject -eq 'CN=example-DC-01-CA, DC=example, DC=local')
$ca.Count            # 2 is normal: the same certificate in two stores views
$ca[0].Thumbprint    # write this down
[IO.File]::WriteAllBytes('C:\example-ca.cer', $ca[0].RawData)
```

Two lessons here:

- `certutil -ca.cert C:\example-ca.cer` typed into **PowerShell** writes
  nothing and, piped to `Out-Null`, says nothing. PowerShell splits
  `-ca.cert` into two arguments. Use the store export above, or run
  `certutil` from `cmd.exe`.
- `RawData` is the public certificate only. There is no private key in this
  file, and it is safe to copy anywhere.

**Copy it to the Syntra host** however suits you: the RDP clipboard, a file
share, or the DC's built-in `scp.exe`. The DC sends only its own certificate
during the TLS handshake, not the CA's, and the certificate's AIA link is an
LDAP URL that needs a login. So you can't download the CA certificate from
the Syntra side.

**Check it's the right certificate** before trusting it:

```bash
openssl x509 -inform der -in example-ca.cer -out example-ca.pem
openssl x509 -in example-ca.pem -noout -subject -fingerprint -sha1 -ext basicConstraints
# SHA1 Fingerprint must equal the Thumbprint from the DC; CA:TRUE
openssl s_client -connect DC-01.example.local:636 -showcerts </dev/null 2>/dev/null \
  | openssl x509 > dc.pem
openssl verify -CAfile example-ca.pem dc.pem     # dc.pem: OK
```

**Mount it into the API container.** Node ignores the system CA store, so
the certificate has to be named in `NODE_EXTRA_CA_CERTS`:

```bash
cd /opt/syntra
mkdir -p certs && cp /path/to/example-ca.pem certs/ && chmod 644 certs/example-ca.pem
cp docker-compose.override.yml docker-compose.override.yml.bak-ca-$(date +%F)
```

The Proxmox helper had already written a `services:` key for `web`, so `api`
goes under that same key:

```yaml
# docker-compose.override.yml
services:
  web:
    ports: !override ['8080:8080']
  # Trust the example.local enterprise CA so the AD target can verify
  # DC-01.example.local over LDAPS.
  api:
    environment:
      NODE_EXTRA_CA_CERTS: /etc/syntra/ca/example-ca.pem
    volumes:
      - ./certs/example-ca.pem:/etc/syntra/ca/example-ca.pem:ro
```

```bash
docker compose config --quiet && echo CONFIG_OK
docker compose up -d api                     # recreates only the API container
docker compose exec api node -e "
require('tls').connect({ host: 'DC-01.example.local', port: 636 }, function () {
  console.log('verified:', this.authorized); this.end();
}).on('error', (e) => console.log('failed:', e.code || e.message));"
```

`verified: true` means the certificate, the hostname and the trust all check
out.

## 6. Reorganise the domain

The target layout keeps what Syntra writes in its own subtree, puts the
archive outside it, and keeps the service account out of both:

```
DC=example,DC=local
├── OU=Staff                ← Syntra writes here
│   ├── OU=Users            ← base DN: new accounts
│   └── OU=Groups           ← entitlement search base
├── OU=Leavers              ← archive container (outside OU=Staff)
└── OU=Service Accounts
    └── svc-syntra
```

**Why Leavers sits outside `OU=Staff`:** if you later add a directory source
that reads `OU=Staff`, an archived leaver must drop out of what it reads.
Otherwise the sync still sees them as present, and nothing reports an error.
Nothing reads `OU=Staff` today, but this makes it safe if something does
later.

**Why the service account sits outside `OU=Staff`:** it gets full control of
that OU next, and it shouldn't have full control over itself.

Run these as **short separate commands**, and read each one before pressing
Enter:

```powershell
$r = 'DC=example,DC=local'; $s = "OU=Staff,$r"
New-ADOrganizationalUnit -Name Users  -Path $s
New-ADOrganizationalUnit -Name Groups -Path $s
New-ADOrganizationalUnit -Name Leavers -Path $r
New-ADOrganizationalUnit -Name 'Service Accounts' -Path $r
```

`New-ADOrganizationalUnit` protects each OU from accidental deletion by
default. That doesn't get in Syntra's way: it never deletes an OU.

```powershell
Move-ADObject "CN=svc-syntra,$s" -TargetPath "OU=Service Accounts,$r"
dsacls $s /I:T /G 'EXAMPLE\svc-syntra:GA'                 # full control: OU=Staff and below
dsacls "OU=Leavers,$r" /I:T /G 'EXAMPLE\svc-syntra:GA'    # full control: OU=Leavers and below
```

Both `dsacls` commands should end with *The command completed successfully*.
**Moving the account changes its DN**, so the target's Bind DN has to change
too (next section).

Check:

```powershell
Get-ADOrganizationalUnit -Filter * -Properties ProtectedFromAccidentalDeletion |
  Format-Table DistinguishedName, ProtectedFromAccidentalDeletion -AutoSize
(Get-ADUser svc-syntra).DistinguishedName
# CN=svc-syntra,OU=Service Accounts,DC=example,DC=local
```

Leave `svc-syntra` in Administrators for now. Remove it only after Syntra
connects (section 8), so that if something breaks, you know which change
broke it.

## 7. Point the target at the new layout

In Syntra, open **Target systems → the AD target** and change three fields:

| Field | New value |
|---|---|
| URL | `ldaps://DC-01.example.local:636` |
| Bind DN | `CN=svc-syntra,OU=Service Accounts,DC=example,DC=local` |
| Archive container | `OU=Leavers,DC=example,DC=local` |

Leave **Bind password** blank; the stored one is kept. Base DN and
Entitlement search base are already right now that the OUs exist.

**Save first, then Test connection.** Testing before saving fails with
*a saved credential can only be reused by a target of the same type and
transport*. That's deliberate: the stored password is never sent to a server
URL the target isn't saved with. Either save first or type the password again.

The result should be:

> **Connected** to ldaps://DC-01.example.local:636; 2 of 4 write rights not
> confirmed
>
> - granted — **Create accounts** — user is in allowedChildClassesEffective
>   on OU=Users,OU=Staff,…
> - granted — **Move accounts between containers** — … on OU=Leavers,…
> - Could not check — **Modify accounts** — the target has no accounts yet
> - Could not check — **Change group membership** — the target has no groups
>   yet

The two you can't check yet are expected. The test reads rights from an
existing account and an existing group, and there are none yet. **Modify
accounts** clears after the first run creates an account. **Change group
membership** clears once `OU=Groups` holds a group.

## 8. Take away the admin rights

Up to now, the two granted rights could have come from Administrators
membership rather than the delegation. Remove the membership and test again:

```powershell
Remove-ADGroupMember -Identity Administrators -Members svc-syntra -Confirm:$false
(Get-ADUser svc-syntra -Properties MemberOf).MemberOf      # expect nothing
```

**Test connection** again. It should show the same two **granted**. That
proves the account now works on delegated rights alone. Syntra binds fresh
for each operation, so the change applies immediately.

Optional tidy-up: an account that was ever in a protected group keeps
`adminCount=1` and has inheritance switched off on its own object. That
doesn't affect Syntra. To clear it: `Set-ADUser svc-syntra -Clear adminCount`,
then **Security → Advanced → Enable inheritance** on the account in
**Active Directory Users and Computers** (with **Advanced Features** on).

## 9. The account profile

The target page warns *No account profile. Add one under Account profile.*
Until there is one, every run fails with *Target "…" has no account profile.
Add one before running.* Open **Account profile** from the target page.

| Field | Value | Why |
|---|---|---|
| Account name template | `%person.givenName.first%.%person.familyName%` (the default) | `jane.doe`. Names are cut to 20 characters (the `sAMAccountName` limit) |
| Maximum uniqueness attempts | `20` (the default) | a clash with an existing account gets a number on the end, trying up to 20 |
| Container template | `%baseDn%` | **Change this.** The default, `OU=%contract.department%,OU=Users,%baseDn%`, expects an OU per department to exist already. With `%baseDn%`, everyone goes into `OU=Users,OU=Staff` |
| Fallback container | `OU=Users,OU=Staff,DC=example,DC=local` | used when the template can't be resolved |

Under **Attributes**, **Add attribute** for each row. The form adds one empty
row at a time, so fill each row before adding the next.

| Attribute | Template |
|---|---|
| `displayName` | `%person.givenName% %person.familyName%` (already there) |
| `givenName` | `%person.givenName%` |
| `sn` | `%person.familyName%` |
| `title` | `%contract.jobTitle%` |
| `department` | `%contract.department%` |

We didn't add `mail` or `userPrincipalName`. Both need the email domain
verified under **Settings → Domains** first. Without a UPN, people sign in
as `EXAMPLE\jane.doe`.

Under **Initial password**:

| Field | Value | Why |
|---|---|---|
| Length | `24` | long enough for any default domain policy. If a create fails with `0000052D`, the domain's policy wants more |
| Delivery | **Vault only (not sent)** | nobody has a manager or personal email recorded yet. An administrator reads it from the vault |
| Require a new password at first sign-in | on | the person picks their own on first sign-in |

**Save profile.** Once people exist, pick one under **Preview** to see the
account name and container before any run.

## 10. The business rule

The target page also warns *No rule grants an account.* Open **Business
rules**. A rule says who gets an account on this target, and which groups
they get.

| Field | Value |
|---|---|
| Name | `All active staff` |
| Condition | **Person status** · **is** · `active` |
| Create an account for matched people | on |
| Enabled | on |
| Entitlements granted | none for now |

**Preview impact** showed *0 of 0 people matched*, as expected with nobody
in Syntra yet. **Save rule**. The rules list then reads *All active staff —
Person status is active — grants an account, 0 entitlements*.

For something narrower, use **Department is IT**, or combine conditions with
**Group with AND / OR**. To grant AD groups, create them in
`OU=Groups,OU=Staff`, click **Refresh entitlement catalog**, edit the rule,
and pick them under **Entitlements granted**.

## 11. The first run

Nothing is provisioned yet, because nobody is in Syntra. When you're ready:

1. Add a person with a contract in force (**Users → People → Add someone**,
   or an HR feed).
2. On the account profile, **Preview** that person: you should see
   `jane.doe` in `OU=Users,OU=Staff,…`.
3. On the target, **Run now**, then open the run under **Runs**. The first
   run always says *First run — always needs confirmation.* Read the
   proposed actions, tick **Apply this run despite the numbers above**, then
   **Apply**.
4. In AD the account appears in `OU=Users,OU=Staff`, with Syntra's marker in
   `info`. **Test connection** now confirms **Modify accounts** too.

No schedule is set, so runs happen only when you click **Run now**. Add a
cron schedule under **Schedule and enforcement** once the previews look
right.

## 12. Org units as OUs, and the trap in a blank root

**Mirror org units as OUs** (target page, **Org units**) gives each Syntra
org unit an OU in AD. Each person's account then goes into their unit's OU
instead of the account profile's container. Two things about it aren't
obvious.

**A blank Org-unit root means the base DN**, and the root can never sit
above the base DN. Here, the mirror root is therefore
`OU=Users,OU=Staff,DC=example,DC=local`, and every mirrored OU lands under
`OU=Users`.

**Org units describe your organisation, not your AD tree.** In this
walkthrough the first attempt created org units that copied the AD layout:
`Staff`, with `Users`, `Service Accounts` and `Workstations` under it. The
first applied run faithfully built that copy *under the root*:

```
OU=Users,OU=Staff,DC=example,DC=local        ← mirror root (blank = base DN)
└── OU=Staff                                 ← org unit "Staff"
    ├── OU=Users                             ← org unit "Users"
    ├── OU=Service Accounts
    └── OU=Workstations
```

That's what mirroring is designed to do, just not what was meant. People's
accounts never belong in `Service Accounts` or `Workstations`. The fix:

1. **Delete the four org units** (**Org units → the unit → Delete**, then
   type its name), children first. An org unit with no people in it deletes
   cleanly.
2. **Create the departments as top-level units**: **New org unit** with
   **Parent** left at *No parent — top level*. Here that's `IT`, `Sales`,
   `Finance` and `HR`.
3. **Check the preview** on the target's **Org units** section. Each unit
   shows *Mirrored*, its DN (`OU=IT,OU=Users,OU=Staff,…`) and *the next run
   creates this OU*.
4. **Run now**, and open the run. The **Directory structure** panel lists
   *4 OUs to create, parent first*, and nothing else. **Apply 4 actions.**
5. **Remove the old OUs by hand.** Syntra never deletes an OU, so the
   copied tree stays in AD after its org units are gone. Do this only after
   step 1, or the next run recreates them. Check the branch is empty, then
   remove it in one go:

    ```powershell
    $b = "OU=Staff,OU=Users,OU=Staff,DC=example,DC=local"
    Get-ADObject -SearchBase $b -Filter "objectClass -ne 'organizationalUnit'"   # expect nothing
    Remove-ADOrganizationalUnit $b -Recursive -Confirm:$false
    ```

    OUs created by Syntra aren't protected from accidental deletion, so this
    needs no extra step.

**A person goes into their unit's OU only once they have a unit.** A person
with no org unit keeps the account profile's container (`OU=Users,OU=Staff`).
Set **Org unit** on the person, and the next run moves their account into
`OU=IT,…`. With a unit renamed or moved later, Syntra moves the OU itself
(an LDAP rename), with every account in it, and holds that run for a person
to confirm.

## What changed, in one table

| Where | Before | After |
|---|---|---|
| Domain controller | no certificate | `DC-01.example.local` certificate from `example-DC-01-CA` |
| OUs | `OU=Staff` only | `OU=Staff{Users,Groups}`, `OU=Leavers`, `OU=Service Accounts` |
| `svc-syntra` | in `OU=Staff`, member of Administrators | in `OU=Service Accounts`, no groups, full control on `OU=Staff` and `OU=Leavers` only |
| Syntra host | trusted public CAs only | trusts `example-DC-01-CA` via `NODE_EXTRA_CA_CERTS` in the compose override |
| Target URL | `ldaps://example.local:389/DC=…` | `ldaps://DC-01.example.local:636` |
| Target archive | `OU=Leavers,OU=Staff,…` (didn't exist) | `OU=Leavers,DC=example,DC=local` |
| Account profile | none | `jane.doe` in `OU=Users,OU=Staff`, 5 attributes, vault-only password |
| Business rule | none | *All active staff* → an account |
| Org units | none | `IT`, `Sales`, `Finance`, `HR`, mirrored as `OU=<unit>,OU=Users,OU=Staff` |

## Undoing it

- **Trust:** remove the `api:` block from `docker-compose.override.yml` (or
  restore the `.bak-ca-*` copy), then run `docker compose up -d api`.
- **Admin rights back** (not recommended):
  `Add-ADGroupMember Administrators svc-syntra`.
- **Delegation:**
  `dsacls "OU=Staff,DC=example,DC=local" /R EXAMPLE\svc-syntra`, and the same
  for `OU=Leavers`.
- **OUs:** clear **Protect object from accidental deletion** first, then
  delete. An OU with accounts in it can't be deleted until it's empty.
- **Profile and rule:** **Delete** on the rule. Edit the profile back. A
  target without a profile simply refuses to run.
