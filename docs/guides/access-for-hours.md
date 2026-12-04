# Grant access for hours

A catalog product can grant access for a set time: whole days, or hours for
something like *admin on the production AWS role for 4 hours*. When the time is
up the access is removed without anybody doing anything.

**You need:** `automate.manage` to set up the product. Requesters need nothing
extra.

## Set up the product

1. **Requests → Catalog →** the product, or **New product**.
2. In **How long it lasts**, choose **Duration mode**:
   - **Fixed**: every grant lasts **Default duration**.
   - **Chosen by the requester**: the requester picks a duration up to
     **Maximum duration**. **Default duration**, if set, is filled in for them.
   - **Permanent**: no end date.
3. Enter each duration as a number and choose **Hours** or **Days**. The
   shortest is 1 hour, the longest 3650 days.
4. **Save**.

## What the requester sees

- **Request access →** the product: **For how long?** takes a number and
  **Hours** or **Days**, with **Up to** *the maximum* under it.
- An approver can shorten the duration when approving, in hours or days, never
  lengthen it.
- **My access** shows each grant's end and the time left, for example
  `3 hours left`. For a grant of under a day the end includes the time.
- To keep access past its end, **Extend** on **My access** asks for it again.
  When the extension is approved before the end, the access continues without
  a gap: nothing is removed at the target.

## When a grant ends

Every grant ends from the 5-minute background pass, within 5 minutes of its
end, whatever its length and whether or not the tenant has a sweep schedule.
The nightly expiry sweep no longer ends grants by date; it still lapses the
grants of people whose contracts have all ended and flags grants whose holder
left the product audience.

| Grant length | Warning to the holder |
|---|---|
| Under 24 hours | One email about 15 minutes before the end, always sent at once, never in the daily summary |
| 24 hours or more | At each number of days in the Automate setting `expiryWarningDays` |

An extension approved before the end replaces the grant: the old one is not
ended and nothing is removed.

### When many grants end at once

If one pass would end more than **25** grants and they are at least the
sweep threshold (`sweepThresholdPercent`, default 10%) of the grants in
force, the pass ends none of them. The console shows the incident
**Grant expiry held**, and **Requests → Expiry sweeps** shows how many are
held.

1. Check the held grants, for example a product whose durations were set
   wrong.
2. **End held grants** on **Requests → Expiry sweeps**. The next pass, within
   5 minutes, ends every grant past its end at that moment.

The 25 is the Automate setting `grantExpiryHoldMinimum`. It exists because a
percentage alone would hold every expiry in a small tenant: 1 of 8 grants is
12.5%.

### The run that removes it

For a target entitlement, ending the grant starts a provisioning run on that
target at once instead of waiting for its schedule. In that run:

- Removing what an expired grant created is not held for the first-run review
  and does not count toward the target's safety thresholds. The action's
  message on the run says `Access grant expired at <time> UTC. Not counted
  toward the thresholds.`
- Every other change in the same run is measured as before. If one of them
  needs confirmation, the whole run waits for it, the removal included.
- A target without **Apply scheduled runs automatically** stops at the
  preview, as every run does.
- While another run on the target is waiting for review, the run does not
  start. The target stays marked, the incident **Expired access not removed**
  names it after 15 minutes, and the run starts on the first pass after the
  waiting run is applied or cancelled.

An application or local group grant is removed in Syntra directly; only the
assignment or membership the grant itself created is removed.

## API

Durations are minutes, at least 60. Each duration field also takes whole hours:

| Operation | Minutes | Hours |
|---|---|---|
| `POST`/`PUT /api/admin/automate/products` | `defaultDurationMinutes`, `maxDurationMinutes` | `defaultDurationHours`, `maxDurationHours` |
| `POST /api/portal/automate/requests` | `requestedDurationMinutes` | `requestedDurationHours` |
| `POST .../approvals/:id/decide` | `shortenedToMinutes` | `shortenedToHours` |
| `POST /api/portal/automate/managed-resources/:type/:id/grant` | `durationMinutes` | `durationHours` |

The day fields (`defaultDurationDays`, `maxDurationDays`,
`requestedDurationDays`, `shortenedToDays`, `durationDays`) are deprecated
since 2026-12-04 and may be removed after 2027-06-04. They are still accepted.
A request that uses one is answered with `Deprecation`, `Sunset` and
`X-Syntra-Deprecated-Fields` headers. Two fields for the same duration must
agree, or the request is refused with a `400` naming the field.

Responses carry the minutes. The day fields are still returned, holding the
same value where it is a whole number of days and `null` otherwise.
