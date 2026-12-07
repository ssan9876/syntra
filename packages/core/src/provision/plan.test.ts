import { describe, expect, it } from 'vitest';
import { ACTION_ORDER, addDays, planActions } from './plan.js';
import { movesContainer } from './guard.js';
import type { ActualState, ContractFacts, DesiredState, LadderSettings } from './types.js';

const NOW = new Date('2026-06-15T00:00:00Z');
const day = (iso: string) => new Date(`${iso}T00:00:00Z`);

const ladder: LadderSettings = {
  entitlementRevocationDelayDays: 0,
  disableGraceDays: 0,
  archiveAfterDays: null,
  deleteAfterDays: null,
  reenableWithoutConfirmationDays: 7,
  renameEnabled: false,
};

const contract = (over: Partial<ContractFacts> = {}): ContractFacts => ({
  id: 'contract-1',
  sequence: 1,
  isPrimary: true,
  startDate: day('2020-01-01'),
  endDate: null,
  department: 'Finance',
  jobTitle: 'Analyst',
  costCentre: null,
  employer: null,
  location: null,
  fte: 1,
  ...over,
});

const desired = (over: Partial<DesiredState> = {}): DesiredState => ({
  personId: 'person-1',
  account: {
    required: true,
    attributes: { displayName: ['Anna Novak'] },
    container: 'OU=Finance,OU=Users,DC=acme,DC=test',
    enabledNow: true,
    correlationKey: 'anna.novak',
  },
  entitlements: new Set(['ent-finance']),
  grantAttribution: new Map(),
  grantExceptions: [],
  attribution: new Map([
    [
      'ent-finance',
      [{ ruleId: 'rule-finance', ruleName: 'Finance staff', contractId: 'contract-1' }],
    ],
  ]),
  notYetStarted: false,
  unprocessable: null,
  ...over,
});

const actual = (over: Partial<ActualState> = {}): ActualState => ({
  personId: 'person-1',
  accountId: 'account-1',
  anchor: 'anchor-1',
  correlationKey: 'anna.novak',
  status: 'active',
  existsAtTarget: true,
  enabledAtTarget: true,
  disabledAt: null,
  dn: 'CN=Anna Novak,OU=Finance,OU=Users,DC=acme,DC=test',
  attributes: { displayName: ['Anna Novak'] },
  heldEntitlements: new Set(['ent-finance']),
  heldWithinRemit: new Set(['ent-finance']),
  ...over,
});

const plan = (over: Partial<Parameters<typeof planActions>[0]> = {}) =>
  planActions({
    desired: [desired()],
    actual: new Map([['person-1', actual()]]),
    containersToCreate: new Map(),
    contractsByPerson: new Map([['person-1', [contract()]]]),
    departureOverrideByPerson: new Map(),
    syntraUserByPerson: new Map(),
    pairedDirectorySource: false,
    ladder,
    revocationOrders: [],
    now: NOW,
    ...over,
  });

const types = (actions: ReturnType<typeof plan>) => actions.map((a) => a.actionType);

describe('addDays', () => {
  it('adds whole days without drifting across a daylight-saving boundary', () => {
    expect(addDays(day('2026-03-28'), 3)).toEqual(day('2026-03-31'));
    expect(addDays(day('2026-06-15'), 0)).toEqual(day('2026-06-15'));
  });
});

describe('planActions — a run with nothing to do', () => {
  it('proposes nothing when desired and actual agree', () => {
    expect(plan()).toEqual([]);
  });
});

describe('planActions — the joiner', () => {
  it('creates the account before granting entitlements', () => {
    const actions = plan({
      actual: new Map([
        [
          'person-1',
          actual({
            accountId: null,
            anchor: null,
            status: 'absent',
            existsAtTarget: false,
            enabledAtTarget: false,
            dn: null,
            attributes: {},
            heldEntitlements: new Set(),
            heldWithinRemit: new Set(),
          }),
        ],
      ]),
    });
    // Account before entitlements, always, because a grant needs an anchor.
    expect(types(actions)).toEqual(['create_account', 'grant_entitlement']);
    expect(actions[0]!.after).toEqual({
      correlationKey: 'anna.novak',
      container: 'OU=Finance,OU=Users,DC=acme,DC=test',
      attributes: { displayName: ['Anna Novak'] },
      enabled: true,
    });
    expect(actions[1]!.attributedRuleIds).toEqual(['rule-finance']);
  });

  it('creates a pre-hire account disabled and grants nothing', () => {
    const actions = plan({
      desired: [
        desired({
          account: {
            required: true,
            attributes: { displayName: ['Anna Novak'] },
            container: 'OU=Finance,OU=Users,DC=acme,DC=test',
            enabledNow: false,
            correlationKey: 'anna.novak',
          },
          entitlements: new Set(),
          attribution: new Map(),
        }),
      ],
      actual: new Map([
        [
          'person-1',
          actual({
            accountId: null,
            anchor: null,
            status: 'absent',
            existsAtTarget: false,
            enabledAtTarget: false,
            heldEntitlements: new Set(),
            heldWithinRemit: new Set(),
          }),
        ],
      ]),
    });
    expect(types(actions)).toEqual(['create_account']);
    expect(actions[0]!.after).toMatchObject({ enabled: false });
  });
});

describe('planActions — the mover', () => {
  it('updates attributes, grants what is newly required and revokes what is not, immediately', () => {
    const actions = plan({
      desired: [
        desired({
          account: {
            required: true,
            attributes: { displayName: ['Anna Novak'], department: ['Facilities'] },
            container: 'OU=Facilities,OU=Users,DC=acme,DC=test',
            enabledNow: true,
            correlationKey: 'anna.novak',
          },
          entitlements: new Set(['ent-facilities']),
          attribution: new Map([
            [
              'ent-facilities',
              [{ ruleId: 'rule-fac', ruleName: 'Facilities', contractId: 'contract-1' }],
            ],
          ]),
        }),
      ],
    });
    // Mover revocations are immediate: the person is still present, the
    // least-privilege answer is to take the old department's access away now,
    // and if it was a mistake they are there to say so.
    expect(types(actions)).toEqual([
      'update_account',
      'grant_entitlement',
      'revoke_entitlement',
    ]);
    expect(actions[0]!.before).toEqual({
      attributes: { displayName: ['Anna Novak'] },
      container: 'OU=Finance,OU=Users,DC=acme,DC=test',
    });
    expect(actions[0]!.after).toEqual({
      // The COMPLETE managed set, not a delta: the connector writes desired
      // state, so the same update twice leaves the same result.
      attributes: { displayName: ['Anna Novak'], department: ['Facilities'] },
      container: 'OU=Facilities,OU=Users,DC=acme,DC=test',
    });
  });

  it('treats a container change as an update, leaving the anchor alone', () => {
    const actions = plan({
      desired: [
        desired({
          account: {
            required: true,
            attributes: { displayName: ['Anna Novak'] },
            container: 'OU=Facilities,OU=Users,DC=acme,DC=test',
            enabledNow: true,
            correlationKey: 'anna.novak',
          },
        }),
      ],
    });
    expect(types(actions)).toEqual(['update_account']);
    expect(actions[0]!.accountId).toBe('account-1');
  });

  it('disables immediately with no grace when the account is no longer required but the person is still employed', () => {
    // A mover, not a leaver. The leaver grace timers are anchored to a
    // contract end date, and this person does not have one; inventing a
    // departure date for them would be inventing data.
    const actions = plan({
      desired: [
        desired({
          account: {
            required: false,
            attributes: {},
            container: '',
            enabledNow: false,
            correlationKey: null,
          },
          entitlements: new Set(),
          attribution: new Map(),
        }),
      ],
      ladder: { ...ladder, disableGraceDays: 30, entitlementRevocationDelayDays: 14 },
    });
    // Revocations precede disable, and neither waits.
    expect(types(actions)).toEqual(['revoke_entitlement', 'disable_account']);
    expect(actions[1]!.message).toContain('still employed');
  });
});

describe('planActions — the leaver and the grace ladder', () => {
  const leaver = (endDate: string, over: Partial<LadderSettings> = {}) =>
    plan({
      desired: [
        desired({
          account: {
            required: false,
            attributes: {},
            container: '',
            enabledNow: false,
            correlationKey: null,
          },
          entitlements: new Set(),
          attribution: new Map(),
        }),
      ],
      contractsByPerson: new Map([['person-1', [contract({ endDate: day(endDate) })]]]),
      ladder: { ...ladder, ...over },
    });

  it('revokes and disables on the day the contract ends with the default zero grace', () => {
    expect(types(leaver('2026-06-15'))).toEqual([
      'revoke_entitlement',
      'disable_account',
    ]);
  });

  it('proposes nothing the day before a timer is due', () => {
    expect(types(leaver('2026-06-16', { disableGraceDays: 0 }))).toEqual([]);
  });

  it('proposes the disable exactly on the day it falls due', () => {
    expect(types(leaver('2026-06-08', { disableGraceDays: 7 }))).toEqual([
      'revoke_entitlement',
      'disable_account',
    ]);
  });

  it('proposes nothing the day before the disable falls due', () => {
    // The revocation delay has to move with the disable grace, or this case
    // proposes `revoke_entitlement`: the delay defaults to 0, so a contract
    // ending on the 9th makes the revocation due on the 9th and the run on the
    // 15th proposes it. "Nothing is due yet" means nothing on the whole
    // ladder, not just the rung being tested.
    expect(
      types(
        leaver('2026-06-09', {
          entitlementRevocationDelayDays: 7,
          disableGraceDays: 7,
        }),
      ),
    ).toEqual([]);
  });

  it('holds entitlements until their own delay elapses, then revokes', () => {
    expect(
      types(leaver('2026-06-12', { entitlementRevocationDelayDays: 3, disableGraceDays: 7 })),
    ).toEqual(['revoke_entitlement']);
  });

  it('archives once archiveAfterDays elapses, after the disable', () => {
    const actions = leaver('2026-03-15', { disableGraceDays: 7, archiveAfterDays: 90 });
    expect(types(actions)).toEqual([
      'revoke_entitlement',
      'disable_account',
      'archive_account',
    ]);
  });

  it('never archives when archiveAfterDays is null', () => {
    const actions = leaver('2020-01-01', { disableGraceDays: 7, archiveAfterDays: null });
    expect(types(actions)).not.toContain('archive_account');
  });

  it('runs the timers from the end of the contract that ENDED, across a gap', () => {
    /**
     * The gap between two fixed-term contracts, and the reason the ladder does
     * not ask for "the last date on any contract".
     *
     * A person holds a contract that ended on 31 January and another running
     * from 1 June to 31 May the following year; today is 1 March, in the gap.
     * Nothing is open-ended, so the maximum end date across every contract is
     * 2027-05-31 — fifteen months in the FUTURE. Read that way the person is
     * departed and every timer measures from a date that has not arrived, so
     * not one rung of the ladder ever fires: no revocation, no disable, no
     * archive. `planActions` proposes nothing and `reconcile` reports nothing,
     * so they keep an enabled account and every entitlement for the whole gap,
     * silently, on both halves. Route nine to access outliving employment.
     */
    const actions = planActions({
      departureOverrideByPerson: new Map(),
      containersToCreate: new Map(),
      desired: [
        desired({
          account: {
            required: false,
            attributes: {},
            container: '',
            enabledNow: false,
            correlationKey: null,
          },
          entitlements: new Set(),
          attribution: new Map(),
        }),
      ],
      actual: new Map([['person-1', actual()]]),
      contractsByPerson: new Map([
        [
          'person-1',
          [
            contract({ id: 'ended', endDate: day('2026-01-31') }),
            contract({
              id: 'future',
              sequence: 2,
              startDate: day('2026-06-01'),
              endDate: day('2027-05-31'),
            }),
          ],
        ],
      ]),
      syntraUserByPerson: new Map(),
      pairedDirectorySource: false,
      ladder,
      revocationOrders: [],
      now: day('2026-03-01'),
    });
    expect(types(actions)).toEqual(['revoke_entitlement', 'disable_account']);
    // Anchored to the contract that ended, so the lateness is measured from
    // 31 January rather than reported as "not due for another year".
    expect(actions[1]!.message).toContain('2026-01-31');
  });

  it('runs the timers from the LATER of two contract end dates', () => {
    // A person whose second contract ran three months longer left three
    // months later. Anchoring to the first deprovisions somebody still employed.
    const actions = plan({
      desired: [
        desired({
          account: {
            required: false,
            attributes: {},
            container: '',
            enabledNow: false,
            correlationKey: null,
          },
          entitlements: new Set(),
          attribution: new Map(),
        }),
      ],
      contractsByPerson: new Map([
        [
          'person-1',
          [
            contract({ id: 'a', endDate: day('2026-03-31') }),
            contract({ id: 'b', sequence: 2, endDate: day('2026-06-30') }),
          ],
        ],
      ]),
      ladder: { ...ladder, disableGraceDays: 0 },
    });
    expect(types(actions)).toEqual([]);
  });

  it('produces every due action at once for a departure observed late', () => {
    // A retroactive contract end whose grace had already elapsed before the
    // run first observed it produces its deprovisioning actions on that same
    // run. The grace runs from the contract end date; there is no second,
    // hidden clock that starts at observation.
    const actions = leaver('2026-01-01', {
      entitlementRevocationDelayDays: 0,
      disableGraceDays: 7,
      archiveAfterDays: 30,
    });
    expect(types(actions)).toEqual([
      'revoke_entitlement',
      'disable_account',
      'archive_account',
    ]);
    expect(actions[1]!.message).toContain('observed late');
  });
});

describe('planActions — the rehire', () => {
  const rehire = (disabledAt: string) =>
    plan({
      actual: new Map([
        [
          'person-1',
          actual({
            status: 'disabled',
            enabledAtTarget: false,
            disabledAt: day(disabledAt),
            heldEntitlements: new Set(),
            heldWithinRemit: new Set(),
          }),
        ],
      ]),
    });

  it('enables the existing account rather than creating a second one', () => {
    // Keying the account on (personId, targetSystemId) is what makes this
    // automatic rather than a special case. They get their old login and their
    // old files back.
    const actions = rehire('2026-06-12');
    expect(types(actions)).toEqual(['enable_account', 'grant_entitlement']);
    expect(actions[0]!.accountId).toBe('account-1');
  });

  it('auto-applies a re-enable inside the window', () => {
    expect(rehire('2026-06-12')[0]!.requiresConfirmation).toBe(false);
  });

  it('requires confirmation for a re-enable outside the window', () => {
    // Months of accumulated entitlements are about to come back to life along
    // with the login, and an account reappearing after six months is also the
    // shape of a bad rule.
    const actions = rehire('2026-01-01');
    expect(actions[0]!.requiresConfirmation).toBe(true);
    expect(actions[0]!.message).toContain('disabled for 165 days');
  });

  it('treats exactly the boundary day as inside the window', () => {
    expect(rehire('2026-06-08')[0]!.requiresConfirmation).toBe(false);
  });
});

describe('planActions — rename', () => {
  it('proposes no rename when renameEnabled is off, even if the key changed', () => {
    const actions = plan({
      desired: [
        desired({
          account: {
            required: true,
            attributes: { displayName: ['Anna Novak'] },
            container: 'OU=Finance,OU=Users,DC=acme,DC=test',
            enabledNow: true,
            correlationKey: 'anna.marsh',
          },
        }),
      ],
    });
    expect(types(actions)).not.toContain('rename_account');
  });

  it('proposes a confirmable rename when renameEnabled is on', () => {
    const actions = plan({
      desired: [
        desired({
          account: {
            required: true,
            attributes: { displayName: ['Anna Novak'] },
            container: 'OU=Finance,OU=Users,DC=acme,DC=test',
            enabledNow: true,
            correlationKey: 'anna.marsh',
          },
        }),
      ],
      ladder: { ...ladder, renameEnabled: true },
    });
    expect(types(actions)).toContain('rename_account');
    expect(actions.find((a) => a.actionType === 'rename_account')!.requiresConfirmation).toBe(
      true,
    );
  });
});

describe('planActions — an account that vanished', () => {
  it('proposes a confirmable re-create and nothing else', () => {
    // An account that vanished usually vanished because somebody deleted it
    // deliberately, and an engine that silently puts it back the same night
    // is in an argument with an administrator, at nightly resolution, that
    // the administrator loses.
    const actions = plan({
      actual: new Map([
        [
          'person-1',
          actual({
            status: 'missing_at_target',
            existsAtTarget: false,
            enabledAtTarget: false,
            heldEntitlements: new Set(),
            heldWithinRemit: new Set(),
          }),
        ],
      ]),
    });
    expect(types(actions)).toEqual(['create_account']);
    expect(actions[0]!.requiresConfirmation).toBe(true);
    expect(actions[0]!.message).toContain('missing from the target');
  });
});

describe('planActions — the Syntra user', () => {
  it('deactivates the paired Syntra user alongside a disable', () => {
    // Without this, a leaver whose AD account Provision has just disabled
    // still holds a live Syntra login with a Syntra-held password.
    const actions = plan({
      desired: [
        desired({
          account: {
            required: false,
            attributes: {},
            container: '',
            enabledNow: false,
            correlationKey: null,
          },
          entitlements: new Set(),
          attribution: new Map(),
        }),
      ],
      contractsByPerson: new Map([['person-1', [contract({ endDate: day('2026-06-15') })]]]),
      syntraUserByPerson: new Map([['person-1', [{ id: 'user-1', status: 'active' }]]]),
      pairedDirectorySource: true,
    });
    expect(types(actions)).toEqual([
      'revoke_entitlement',
      'disable_account',
      'deactivate_syntra_user',
    ]);
  });

  it('proposes nothing for the Syntra user when the target has no paired source', () => {
    const actions = plan({
      desired: [
        desired({
          account: {
            required: false,
            attributes: {},
            container: '',
            enabledNow: false,
            correlationKey: null,
          },
          entitlements: new Set(),
          attribution: new Map(),
        }),
      ],
      contractsByPerson: new Map([['person-1', [contract({ endDate: day('2026-06-15') })]]]),
      syntraUserByPerson: new Map([['person-1', [{ id: 'user-1', status: 'active' }]]]),
      pairedDirectorySource: false,
    });
    expect(types(actions)).not.toContain('deactivate_syntra_user');
  });

  it('reactivates the paired Syntra user alongside an enable', () => {
    const actions = plan({
      actual: new Map([
        [
          'person-1',
          actual({
            status: 'disabled',
            enabledAtTarget: false,
            disabledAt: day('2026-06-12'),
            heldEntitlements: new Set(),
            heldWithinRemit: new Set(),
          }),
        ],
      ]),
      syntraUserByPerson: new Map([['person-1', [{ id: 'user-1', status: 'inactive' }]]]),
      pairedDirectorySource: true,
    });
    expect(types(actions)).toEqual([
      'enable_account',
      'reactivate_syntra_user',
      'grant_entitlement',
    ]);
  });
});

describe('planActions — the login comes back with employment, not with a write', () => {
  const rehired = (over: Partial<ReturnType<typeof actual>>) =>
    plan({
      actual: new Map([
        [
          'person-1',
          actual({ heldEntitlements: new Set(), heldWithinRemit: new Set(), ...over }),
        ],
      ]),
      syntraUserByPerson: new Map([['person-1', [{ id: 'user-1', status: 'inactive' }]]]),
      pairedDirectorySource: true,
    });

  it('reactivates the login of a rehire whose account vanished from the target', () => {
    /**
     * `reactivate_syntra_user` lived inside the `enable_account` branch, which
     * is inside the `existsAtTarget` arm. A rehire whose target object had
     * been deleted takes the CREATE arm instead — a confirmable recreate — and
     * their logins were never reactivated at all.
     *
     * It does not self-correct either: once the account is recreated the next
     * run finds it enabled at the target, so the enable branch is never
     * re-entered, and the login stays `inactive` for ever with nothing that
     * ever looks at it again. A departed person's login being handed back late
     * is an inconvenience; a returning person's login never coming back is a
     * support call nobody can close.
     */
    const actions = rehired({
      status: 'missing_at_target',
      existsAtTarget: false,
      enabledAtTarget: false,
    });
    expect(types(actions)).toEqual(['create_account', 'reactivate_syntra_user']);
    expect(actions[1]!.after).toEqual({ status: 'active', userId: 'user-1' });
  });

  it('reactivates the login of a rehire whose account row is still pending', () => {
    // The other arm with no object at the target: a reserved row with a null
    // anchor. Also a create, also never re-entered.
    const actions = rehired({
      accountId: 'account-1',
      anchor: null,
      status: 'pending',
      existsAtTarget: false,
      enabledAtTarget: false,
      dn: null,
      attributes: {},
    });
    // The grant rides along because the reserved row holds nothing yet, which
    // is the ordinary joiner shape and not what this case is about.
    expect(types(actions)).toEqual([
      'create_account',
      'reactivate_syntra_user',
      'grant_entitlement',
    ]);
  });

  it('reactivates a login left inactive beside an account somebody re-enabled by hand', () => {
    // No enable action is proposed, because the account is already enabled at
    // the target — and under the old placement that meant the login was never
    // given back. The person is employed and their account is required; that
    // is the whole condition.
    const actions = rehired({ status: 'active', enabledAtTarget: true });
    expect(types(actions)).toEqual(['reactivate_syntra_user', 'grant_entitlement']);
  });

  it('does not hand a login back to a pre-hire whose account is not yet enabled', () => {
    // `enabledNow` is the gate, so a pre-hire created disabled ahead of their
    // start date gets nothing back early.
    const actions = plan({
      desired: [
        desired({
          account: {
            required: true,
            attributes: { displayName: ['Anna Novak'] },
            container: 'OU=Finance,OU=Users,DC=acme,DC=test',
            enabledNow: false,
            correlationKey: 'anna.novak',
          },
          entitlements: new Set(),
          attribution: new Map(),
        }),
      ],
      actual: new Map([
        [
          'person-1',
          actual({
            status: 'disabled',
            enabledAtTarget: false,
            disabledAt: day('2026-06-12'),
            heldEntitlements: new Set(),
            heldWithinRemit: new Set(),
          }),
        ],
      ]),
      syntraUserByPerson: new Map([['person-1', [{ id: 'user-1', status: 'inactive' }]]]),
      pairedDirectorySource: true,
    });
    expect(types(actions)).toEqual([]);
  });
});

describe('planActions — taking a distinguished name apart', () => {
  it('does not propose a move for an account whose CN contains an escaped comma', () => {
    /**
     * `CN=Novak\, Anna,OU=Finance,…` is an ordinary Active Directory account,
     * and one Provision meets constantly because it correlates accounts
     * administrators created by hand. Split at the first comma — which is the
     * ESCAPED one — the container reads ` Anna,OU=Finance,…`, differs from the
     * container the profile renders, and an `update_account` is proposed
     * carrying a move. `toWriteOperation` then hands the connector
     * `CN=<sAMAccountName>,<container>`, `modifyDN` fires, and the object is
     * silently RENAMED from `Novak\, Anna` — the unconfirmed rename that
     * `rename_account` is opt-in and always-confirmable to prevent, arriving
     * from underneath it, on every run forever because the real container
     * never comes to match.
     *
     * The attributes are left equal to the desired ones so that the ONLY thing
     * that could propose an `update_account` here is the container comparison.
     */
    const actions = plan({
      actual: new Map([
        [
          'person-1',
          actual({
            dn: 'CN=Novak\\, Anna,OU=Finance,OU=Users,DC=acme,DC=test',
          }),
        ],
      ]),
    });
    expect(types(actions)).toEqual([]);
  });

  it('still proposes the move when the container genuinely differs', () => {
    // The other direction, so the case above is not passing because the
    // comparison was switched off.
    const actions = plan({
      actual: new Map([
        [
          'person-1',
          actual({ dn: 'CN=Novak\\, Anna,OU=Facilities,OU=Users,DC=acme,DC=test' }),
        ],
      ]),
    });
    expect(types(actions)).toEqual(['update_account']);
    expect(actions[0]!.before).toMatchObject({
      container: 'OU=Facilities,OU=Users,DC=acme,DC=test',
    });
  });
});

describe('planActions — the person who has not started', () => {
  it('proposes nothing at all for a future joiner who already holds an account', () => {
    // The case that made this a Ruling. None of their contracts has started,
    // so `departureDate` is null, so `departed` is false, so the mover branch
    // takes `disableDue = true` unconditionally: an immediate revoke of
    // everything they hold and an immediate disable, carrying the message "the
    // person is still employed, so there is no departure date to measure a
    // grace period from" -- about somebody who starts in September.
    //
    // Spec section 8 requires the opposite: leave it exactly as it is and
    // report it as drift (reconcile does that). This asserts the plan is
    // EMPTY, which is the only assertion that distinguishes it from a leaver;
    // `account?.required === false` is equally true of both.
    const actions = plan({
      desired: [
        desired({
          account: {
            required: false,
            attributes: {},
            container: '',
            enabledNow: false,
            correlationKey: null,
          },
          entitlements: new Set(),
          attribution: new Map(),
          notYetStarted: true,
        }),
      ],
      contractsByPerson: new Map([
        ['person-1', [contract({ startDate: day('2026-09-01') })]],
      ]),
    });
    expect(actions).toEqual([]);
  });

  it('still deprovisions a leaver, who reaches the same required: false by another route', () => {
    // The guard against over-correcting: `notYetStarted` must gate on itself
    // and not on `required === false`, or nobody is ever deprovisioned again.
    const actions = plan({
      desired: [
        desired({
          account: {
            required: false,
            attributes: {},
            container: '',
            enabledNow: false,
            correlationKey: null,
          },
          entitlements: new Set(),
          attribution: new Map(),
          notYetStarted: false,
        }),
      ],
      contractsByPerson: new Map([
        ['person-1', [contract({ endDate: day('2026-06-15') })]],
      ]),
    });
    expect(types(actions)).toEqual(['revoke_entitlement', 'disable_account']);
  });
});

describe('planActions — persons excluded from the plan', () => {
  it('proposes nothing at all for an unprocessable person', () => {
    const actions = plan({
      desired: [
        desired({
          account: null,
          entitlements: new Set(),
          unprocessable: { kind: 'no_contracts', message: 'no contracts' },
        }),
      ],
    });
    expect(actions).toEqual([]);
  });
});

describe('ACTION_ORDER', () => {
  it('puts revocations before disable and archive last', () => {
    // Revocations precede disable so that a leaver's access is gone before
    // the account stops being writable in the way archiving makes it.
    const index = (t: string) => ACTION_ORDER.indexOf(t as never);
    expect(index('create_account')).toBeLessThan(index('update_account'));
    expect(index('update_account')).toBeLessThan(index('grant_entitlement'));
    expect(index('grant_entitlement')).toBeLessThan(index('revoke_entitlement'));
    expect(index('revoke_entitlement')).toBeLessThan(index('disable_account'));
    expect(index('disable_account')).toBeLessThan(index('archive_account'));
    expect(index('archive_account')).toBeLessThan(index('delete_account'));
    expect(ACTION_ORDER[ACTION_ORDER.length - 1]).toBe('delete_account');
  });
});

// ---------------------------------------------------------------------------
// Beyond the brief.
//
// Every test below this line exists because a branch that SKIPS a
// deprovisioning action was asked the dispatch's question: what happens to
// somebody who left last month? Six of them failed against the code as the
// brief wrote it.
// ---------------------------------------------------------------------------

describe('planActions — Ruling P23: an unresolvable rule must not keep a leaver alive', () => {
  const poisoned = (over: Partial<Parameters<typeof planActions>[0]> = {}) =>
    plan({
      desired: [
        desired({
          // `desiredState` returns its empty base for an unprocessable person,
          // so the account is null rather than a `required: false` account.
          // The planner cannot read a requirement out of it at all.
          account: null,
          entitlements: new Set(),
          attribution: new Map(),
          unprocessable: {
            kind: 'unresolvable_rule',
            message: 'the rule "Finance staff" names an entitlement missing from the catalog',
          },
        }),
      ],
      actual: new Map([
        [
          'person-1',
          actual({
            // `reconcile` freezes the remit at `grants` scope, so there is
            // nothing revocable. The account is still reconciled normally.
            heldEntitlements: new Set(['ent-finance']),
            heldWithinRemit: new Set(),
          }),
        ],
      ]),
      contractsByPerson: new Map([['person-1', [contract({ endDate: day('2026-01-01') })]]]),
      ladder: { ...ladder, disableGraceDays: 7, archiveAfterDays: 30 },
      ...over,
    });

  it('still disables and archives a leaver whose rule could not be resolved', () => {
    // The brief skipped every unprocessable person outright, which is the
    // defect P23 names: access outlives employment because a rule references
    // an entitlement that no longer exists. A disabled account cannot use the
    // membership we failed to resolve, so proceeding is strictly safer than
    // waiting.
    expect(types(poisoned())).toEqual(['disable_account', 'archive_account']);
  });

  it('deactivates the paired Syntra user for that same leaver', () => {
    expect(
      types(
        poisoned({
          syntraUserByPerson: new Map([['person-1', [{ id: 'user-1', status: 'active' }]]]),
          pairedDirectorySource: true,
        }),
      ),
    ).toEqual(['disable_account', 'deactivate_syntra_user', 'archive_account']);
  });

  it('proposes nothing for somebody still employed whose rule could not be resolved', () => {
    // The other direction, and the one that makes the scoping safe: with the
    // account decision unanswerable, the ONLY decision that does not depend on
    // the missing datum is deprovisioning somebody whose contracts have all
    // ended. An employed person is left exactly as they are.
    expect(
      types(poisoned({ contractsByPerson: new Map([['person-1', [contract()]]]) })),
    ).toEqual([]);
  });

  it('proposes nothing for a leaver whose whole record is unprocessable', () => {
    // Scope `all`, not `grants`: a template that cannot be rendered makes the
    // account decision itself unanswerable, so there is nothing to scope.
    expect(
      types(
        poisoned({
          desired: [
            desired({
              account: null,
              entitlements: new Set(),
              attribution: new Map(),
              unprocessable: {
                kind: 'template_unresolvable',
                message: 'the container template resolves to nothing',
              },
            }),
          ],
        }),
      ),
    ).toEqual([]);
  });
});

describe('planActions — the paired Syntra user follows the departure, not the write', () => {
  const departedWith = (over: Partial<ActualState>) =>
    plan({
      desired: [
        desired({
          account: {
            required: false,
            attributes: {},
            container: '',
            enabledNow: false,
            correlationKey: null,
          },
          entitlements: new Set(),
          attribution: new Map(),
        }),
      ],
      actual: new Map([
        [
          'person-1',
          actual({ heldEntitlements: new Set(), heldWithinRemit: new Set(), ...over }),
        ],
      ]),
      contractsByPerson: new Map([['person-1', [contract({ endDate: day('2026-06-01') })]]]),
      syntraUserByPerson: new Map([['person-1', [{ id: 'user-1', status: 'active' }]]]),
      pairedDirectorySource: true,
    });

  it('deactivates the Syntra user of a leaver whose account is already disabled at the target', () => {
    // The likeliest shape of all: an administrator disabled the account by
    // hand on the leaver's last day. The brief nested the deactivation inside
    // `disableDue && current.enabledAtTarget`, so the one write that was
    // already done silently cancelled the one that was not, and the leaver
    // kept a live Syntra login with a Syntra-held password forever.
    const actions = departedWith({
      status: 'disabled',
      enabledAtTarget: false,
      disabledAt: day('2026-06-01'),
    });
    expect(types(actions)).toEqual(['deactivate_syntra_user']);
    expect(actions[0]!.after).toEqual({ status: 'inactive', userId: 'user-1' });
  });

  it('deactivates the Syntra user of a leaver whose account vanished from the target', () => {
    expect(
      types(
        departedWith({
          status: 'missing_at_target',
          existsAtTarget: false,
          enabledAtTarget: false,
        }),
      ),
    ).toEqual(['deactivate_syntra_user']);
  });

  it('proposes nothing for a leaver who never had an account at this target', () => {
    // The boundary the fix must not cross: with no account row and nothing at
    // the target, this target has no relationship with the person to end.
    expect(
      types(
        departedWith({
          accountId: null,
          anchor: null,
          correlationKey: null,
          status: 'absent',
          existsAtTarget: false,
          enabledAtTarget: false,
          dn: null,
          attributes: {},
        }),
      ),
    ).toEqual([]);
  });

  it('leaves an already-inactive Syntra user alone', () => {
    expect(
      types(
        plan({
          desired: [
            desired({
              account: {
                required: false,
                attributes: {},
                container: '',
                enabledNow: false,
                correlationKey: null,
              },
              entitlements: new Set(),
              attribution: new Map(),
            }),
          ],
          contractsByPerson: new Map([['person-1', [contract({ endDate: day('2026-06-01') })]]]),
          syntraUserByPerson: new Map([['person-1', [{ id: 'user-1', status: 'inactive' }]]]),
          pairedDirectorySource: true,
        }),
      ),
    ).toEqual(['revoke_entitlement', 'disable_account']);
  });
});

describe('planActions — a person with two Syntra logins (Ruling P29)', () => {
  // "One person may hold several accounts: an everyday login and an admin
  // one" — `identity/person-service.ts`, in as many words. `syntraUserByPerson`
  // was a Map keyed on personId, which holds one value per key, so the second
  // login was silently dropped on the way into the planner and was never
  // proposed for deactivation on any run, ever.
  const everyday = { id: 'user-everyday', status: 'active' };
  const admin = { id: 'user-admin', status: 'active' };

  const departedWith = (logins: { id: string; status: string }[]) =>
    plan({
      desired: [
        desired({
          account: {
            required: false,
            attributes: {},
            container: '',
            enabledNow: false,
            correlationKey: null,
          },
          entitlements: new Set(),
          attribution: new Map(),
        }),
      ],
      actual: new Map([
        ['person-1', actual({ heldEntitlements: new Set(), heldWithinRemit: new Set() })],
      ]),
      contractsByPerson: new Map([['person-1', [contract({ endDate: day('2026-06-01') })]]]),
      syntraUserByPerson: new Map([['person-1', logins]]),
      pairedDirectorySource: true,
    });

  const userIds = (actions: ReturnType<typeof plan>, type: string) =>
    actions
      .filter((a) => a.actionType === type)
      .map((a) => (a.after as { userId: string }).userId);

  it('proposes a deactivation for BOTH logins on departure', () => {
    // The defect, stated as an assertion: against a Map-valued input this
    // returns one deactivation, and the login it leaves behind stays live
    // forever, because nothing re-examines a login no action ever names.
    const actions = departedWith([everyday, admin]);
    expect(types(actions)).toEqual([
      'disable_account',
      'deactivate_syntra_user',
      'deactivate_syntra_user',
    ]);
  });

  it('names WHICH login each deactivation is for', () => {
    // `applySyntraUserAction` takes an action id and resolves exactly one user
    // from `after.userId`, so two actions carrying the same id would deactivate
    // one login twice and the other never — the defect with an extra row.
    const actions = departedWith([everyday, admin]);
    expect(userIds(actions, 'deactivate_syntra_user')).toEqual([
      'user-everyday',
      'user-admin',
    ]);
    expect(
      actions
        .filter((a) => a.actionType === 'deactivate_syntra_user')
        .map((a) => a.before),
    ).toEqual([{ status: 'active' }, { status: 'active' }]);
  });

  it('does not lose the admin login when it is read first', () => {
    // Order-independent. The Map kept the LAST value written, so a fixture that
    // only ever listed the admin login second could not tell a fix from the bug.
    expect(userIds(departedWith([admin, everyday]), 'deactivate_syntra_user')).toEqual([
      'user-admin',
      'user-everyday',
    ]);
  });

  it('keeps the caller order, because the index becomes ProvisionAction.sequence', () => {
    expect(userIds(departedWith([admin, everyday]), 'deactivate_syntra_user')).not.toEqual(
      userIds(departedWith([everyday, admin]), 'deactivate_syntra_user'),
    );
  });

  it('proposes a deactivation for each of five logins', () => {
    const many = ['a', 'b', 'c', 'd', 'e'].map((n) => ({
      id: `user-${n}`,
      status: 'active',
    }));
    expect(userIds(departedWith(many), 'deactivate_syntra_user')).toEqual(
      many.map((u) => u.id),
    );
  });

  it('deactivates only the live logins, leaving an already-inactive one alone', () => {
    const actions = departedWith([everyday, { id: 'user-admin', status: 'inactive' }]);
    expect(userIds(actions, 'deactivate_syntra_user')).toEqual(['user-everyday']);
  });

  it('proposes nothing for a person with NO linked login', () => {
    // The empty case is the universal case: at a target whose paired source has
    // not run yet nobody has a Syntra login, and an empty list must behave
    // exactly like an absent key.
    expect(types(departedWith([]))).toEqual(['disable_account']);
  });

  it('proposes nothing for a person absent from the map entirely', () => {
    expect(
      types(
        plan({
          desired: [
            desired({
              account: {
                required: false,
                attributes: {},
                container: '',
                enabledNow: false,
                correlationKey: null,
              },
              entitlements: new Set(),
              attribution: new Map(),
            }),
          ],
          actual: new Map([
            [
              'person-1',
              actual({ heldEntitlements: new Set(), heldWithinRemit: new Set() }),
            ],
          ]),
          contractsByPerson: new Map([
            ['person-1', [contract({ endDate: day('2026-06-01') })]],
          ]),
          syntraUserByPerson: new Map(),
          pairedDirectorySource: true,
        }),
      ),
    ).toEqual(['disable_account']);
  });

  it('proposes nothing for either login when the target has no paired source', () => {
    expect(
      types(
        plan({
          desired: [
            desired({
              account: {
                required: false,
                attributes: {},
                container: '',
                enabledNow: false,
                correlationKey: null,
              },
              entitlements: new Set(),
              attribution: new Map(),
            }),
          ],
          actual: new Map([
            [
              'person-1',
              actual({ heldEntitlements: new Set(), heldWithinRemit: new Set() }),
            ],
          ]),
          contractsByPerson: new Map([
            ['person-1', [contract({ endDate: day('2026-06-01') })]],
          ]),
          syntraUserByPerson: new Map([['person-1', [everyday, admin]]]),
          pairedDirectorySource: false,
        }),
      ),
    ).toEqual(['disable_account']);
  });

  it('takes both logins from a leaver whose account was already disabled by hand', () => {
    // Route three and Ruling P29 in one fixture: the deactivations follow the
    // departure rather than the disable write, and there are two of them.
    const actions = plan({
      desired: [
        desired({
          account: {
            required: false,
            attributes: {},
            container: '',
            enabledNow: false,
            correlationKey: null,
          },
          entitlements: new Set(),
          attribution: new Map(),
        }),
      ],
      actual: new Map([
        [
          'person-1',
          actual({
            status: 'disabled',
            enabledAtTarget: false,
            disabledAt: day('2026-06-01'),
            heldEntitlements: new Set(),
            heldWithinRemit: new Set(),
          }),
        ],
      ]),
      contractsByPerson: new Map([['person-1', [contract({ endDate: day('2026-06-01') })]]]),
      syntraUserByPerson: new Map([['person-1', [everyday, admin]]]),
      pairedDirectorySource: true,
    });
    expect(types(actions)).toEqual([
      'deactivate_syntra_user',
      'deactivate_syntra_user',
    ]);
    expect(userIds(actions, 'deactivate_syntra_user')).toEqual([
      'user-everyday',
      'user-admin',
    ]);
  });

  it('gives a returner every one of their logins back', () => {
    // The other direction of the same list. Reactivating only one would strand
    // the other inactive with nothing that ever looks at it again — the same
    // never-re-examined shape, pointed the harmless way.
    const actions = plan({
      actual: new Map([
        [
          'person-1',
          actual({
            status: 'disabled',
            enabledAtTarget: false,
            disabledAt: day('2026-06-12'),
            heldEntitlements: new Set(),
            heldWithinRemit: new Set(),
          }),
        ],
      ]),
      syntraUserByPerson: new Map([
        [
          'person-1',
          [
            { id: 'user-everyday', status: 'inactive' },
            { id: 'user-admin', status: 'inactive' },
          ],
        ],
      ]),
      pairedDirectorySource: true,
    });
    expect(types(actions)).toEqual([
      'enable_account',
      'reactivate_syntra_user',
      'reactivate_syntra_user',
      'grant_entitlement',
    ]);
    expect(userIds(actions, 'reactivate_syntra_user')).toEqual([
      'user-everyday',
      'user-admin',
    ]);
  });

  it('gives back only the login that is not already active', () => {
    const actions = plan({
      actual: new Map([
        [
          'person-1',
          actual({
            status: 'disabled',
            enabledAtTarget: false,
            disabledAt: day('2026-06-12'),
            heldEntitlements: new Set(),
            heldWithinRemit: new Set(),
          }),
        ],
      ]),
      syntraUserByPerson: new Map([
        [
          'person-1',
          [
            { id: 'user-everyday', status: 'active' },
            { id: 'user-admin', status: 'inactive' },
          ],
        ],
      ]),
      pairedDirectorySource: true,
    });
    expect(userIds(actions, 'reactivate_syntra_user')).toEqual(['user-admin']);
  });

  it('keeps one person’s logins away from another’s', () => {
    // Two leavers, one of them holding two logins. A grouping that appended to
    // the wrong bucket would deactivate a stranger’s login, which is the
    // failure `claimSyntraUsers` refuses to create in the first place.
    const leaver = (id: string) =>
      desired({
        personId: id,
        account: {
          required: false,
          attributes: {},
          container: '',
          enabledNow: false,
          correlationKey: null,
        },
        entitlements: new Set(),
        attribution: new Map(),
      });
    const actions = plan({
      desired: [leaver('person-1'), leaver('person-2')],
      actual: new Map([
        ['person-1', actual({ heldEntitlements: new Set(), heldWithinRemit: new Set() })],
        [
          'person-2',
          actual({
            personId: 'person-2',
            accountId: 'account-2',
            heldEntitlements: new Set(),
            heldWithinRemit: new Set(),
          }),
        ],
      ]),
      contractsByPerson: new Map([
        ['person-1', [contract({ endDate: day('2026-06-01') })]],
        ['person-2', [contract({ endDate: day('2026-06-01') })]],
      ]),
      syntraUserByPerson: new Map([
        ['person-1', [everyday, admin]],
        ['person-2', [{ id: 'user-bo', status: 'active' }]],
      ]),
      pairedDirectorySource: true,
    });
    expect(userIds(actions, 'deactivate_syntra_user')).toEqual([
      'user-everyday',
      'user-admin',
      'user-bo',
    ]);
  });
});

describe('planActions — case, which AD folds and PostgreSQL does not', () => {
  const withKeys = (desiredKey: string, currentKey: string) =>
    plan({
      desired: [
        desired({
          account: {
            required: true,
            attributes: { displayName: ['Anna Novak'] },
            container: 'OU=Finance,OU=Users,DC=acme,DC=test',
            enabledNow: true,
            correlationKey: desiredKey,
          },
        }),
      ],
      actual: new Map([['person-1', actual({ correlationKey: currentKey })]]),
      ladder: { ...ladder, renameEnabled: true },
    });

  it('proposes no rename when the key differs only in case', () => {
    // `sAMAccountName` is case-insensitive at the target and the generator
    // emits lowercase, so a key correlated from a pre-existing AD account
    // carries the directory's casing and differs from the generated one by
    // case alone. The brief compared with `!==`, which proposes a rename that
    // changes nothing -- every run, forever, each one asking an administrator
    // to confirm an operation documented as breaking certificate subjects,
    // profile paths, file ownership and mailbox aliases.
    expect(types(withKeys('anna.novak', 'Anna.Novak'))).toEqual([]);
  });

  it('still proposes a rename when the key genuinely differs', () => {
    expect(types(withKeys('anna.novak', 'Anna.Marsh'))).toEqual(['rename_account']);
  });

  const withAttributes = (attributes: Record<string, string[]>) =>
    plan({
      desired: [
        desired({
          account: {
            required: true,
            attributes,
            container: 'OU=Finance,OU=Users,DC=acme,DC=test',
            enabledNow: true,
            correlationKey: 'anna.novak',
          },
        }),
      ],
    });

  it('proposes no update when an attribute NAME differs only in case', () => {
    // LDAP attribute descriptions are case-insensitive (RFC 4512), so this
    // update writes the value it already holds under the name it already has.
    expect(types(withAttributes({ displayname: ['Anna Novak'] }))).toEqual([]);
  });

  it('still proposes an update when the VALUE differs under a differently-cased name', () => {
    // Values are not folded: the directory preserves the case it is given, so
    // `Anna Marsh` over `Anna Novak` is a real write.
    const actions = withAttributes({ displayname: ['Anna Marsh'] });
    expect(types(actions)).toEqual(['update_account']);
    expect(actions[0]!.after).toEqual({
      attributes: { displayname: ['Anna Marsh'] },
      container: 'OU=Finance,OU=Users,DC=acme,DC=test',
    });
  });

  it('still proposes an update when a differently-cased name arrives with a different value count', () => {
    expect(types(withAttributes({ displayname: ['Anna Novak', 'A. Novak'] }))).toEqual([
      'update_account',
    ]);
  });
});

describe('planActions — a re-enable whose disable date is unknown', () => {
  const enableWith = (over: Partial<ActualState>) =>
    plan({
      actual: new Map([
        [
          'person-1',
          actual({
            enabledAtTarget: false,
            heldEntitlements: new Set(),
            heldWithinRemit: new Set(),
            ...over,
          }),
        ],
      ]),
    });

  it('requires confirmation when Syntra disabled the account and has no record of when', () => {
    // The brief read a null `disabledAt` as zero days, which is the most
    // permissive possible answer to an unknown and auto-applies the re-enable.
    // An unknown date cannot be shown to be inside the window, and the
    // direction that grants access is the one that has to be shown.
    const actions = enableWith({ status: 'disabled', disabledAt: null });
    expect(types(actions)).toEqual(['enable_account', 'grant_entitlement']);
    expect(actions[0]!.requiresConfirmation).toBe(true);
    expect(actions[0]!.message).toContain('disable date unknown');
  });

  it('auto-applies the first enable of a pre-hire account created disabled', () => {
    // The boundary the fix must not cross: an account Syntra records as active
    // and has never disabled has no disable date because there was no disable.
    // Confirming every joiner's start date would be the over-correction.
    const actions = enableWith({ status: 'active', disabledAt: null });
    expect(types(actions)).toEqual(['enable_account', 'grant_entitlement']);
    expect(actions[0]!.requiresConfirmation).toBe(false);
  });
});

describe('planActions — the immediate disable must not claim employment it cannot see', () => {
  it('names the real reason for a pre-hire whose account is not required', () => {
    /**
     * The live case for the third message: a person whose only contract starts
     * inside the pre-hire window, so `desiredState` does NOT mark them
     * `notYetStarted`, but nothing of theirs has started as of `now`. No
     * contract is in force today and none has an end date, so there is no
     * departure date and no grace period to measure — and the message must not
     * tell the administrator reading it that "the person is still employed",
     * which is the sentence this slice must never assert without evidence.
     *
     * This case used to be written as an ended contract beside a future
     * open-ended one. That is a gap, `departureDate` now dates it from the
     * contract that ended, and the ladder owns those people — see the leaver
     * describe above.
     */
    const actions = plan({
      desired: [
        desired({
          account: {
            required: false,
            attributes: {},
            container: '',
            enabledNow: false,
            correlationKey: null,
          },
          entitlements: new Set(),
          attribution: new Map(),
        }),
      ],
      contractsByPerson: new Map([
        ['person-1', [contract({ id: 'pre-hire', startDate: day('2026-06-18') })]],
      ]),
    });
    expect(types(actions)).toEqual(['revoke_entitlement', 'disable_account']);
    expect(actions[1]!.message).not.toContain('still employed');
    expect(actions[1]!.message).toContain('no contract is in force');
  });
});

describe('planActions — what is left alone', () => {
  it('does not archive an account that is already archived', () => {
    expect(
      types(
        plan({
          desired: [
            desired({
              account: {
                required: false,
                attributes: {},
                container: '',
                enabledNow: false,
                correlationKey: null,
              },
              entitlements: new Set(),
              attribution: new Map(),
            }),
          ],
          actual: new Map([
            [
              'person-1',
              actual({
                status: 'archived',
                enabledAtTarget: false,
                disabledAt: day('2026-01-08'),
                heldEntitlements: new Set(),
                heldWithinRemit: new Set(),
              }),
            ],
          ]),
          contractsByPerson: new Map([['person-1', [contract({ endDate: day('2026-01-01') })]]]),
          ladder: { ...ladder, disableGraceDays: 7, archiveAfterDays: 30 },
        }),
      ),
    ).toEqual([]);
  });

  it('never revokes an entitlement the target holds outside Provision remit', () => {
    // `heldEntitlements` is everything the target holds; `heldWithinRemit` is
    // the revocable subset. Differencing against the wrong one revokes
    // memberships no business rule for this target ever named.
    expect(
      types(
        plan({
          actual: new Map([
            [
              'person-1',
              actual({
                heldEntitlements: new Set(['ent-finance', 'ent-legacy']),
                heldWithinRemit: new Set(['ent-finance']),
              }),
            ],
          ]),
        }),
      ),
    ).toEqual([]);
  });

  it('carries the entitlement id on both a grant and a revocation', () => {
    const actions = plan({
      desired: [
        desired({
          entitlements: new Set(['ent-facilities']),
          attribution: new Map([
            [
              'ent-facilities',
              [{ ruleId: 'rule-fac', ruleName: 'Facilities', contractId: 'contract-1' }],
            ],
          ]),
        }),
      ],
    });
    expect(actions.map((a) => [a.actionType, a.entitlementId])).toEqual([
      ['grant_entitlement', 'ent-facilities'],
      ['revoke_entitlement', 'ent-finance'],
    ]);
  });
});

describe('planActions — the order the run is applied in', () => {
  it('keeps every person behind their own create and preserves input order within a type', () => {
    // The returned array order IS the `sequence` column: Task 13 writes
    // `sequence: index` from it, because `createdAt` is transaction start time
    // in PostgreSQL and is identical for every row one `createMany` writes.
    // Two people therefore have to interleave deterministically, and a grant
    // must never precede the create of the account it belongs to.
    const joiner = (personId: string, entitlementId: string) =>
      desired({
        personId,
        entitlements: new Set([entitlementId]),
        attribution: new Map([
          [
            entitlementId,
            [{ ruleId: 'rule-finance', ruleName: 'Finance staff', contractId: 'contract-1' }],
          ],
        ]),
      });
    const absent = (personId: string) =>
      actual({
        personId,
        accountId: null,
        anchor: null,
        status: 'absent',
        existsAtTarget: false,
        enabledAtTarget: false,
        dn: null,
        attributes: {},
        heldEntitlements: new Set(),
        heldWithinRemit: new Set(),
      });

    const actions = plan({
      desired: [joiner('person-1', 'ent-a'), joiner('person-2', 'ent-b')],
      actual: new Map([
        ['person-1', absent('person-1')],
        ['person-2', absent('person-2')],
      ]),
      contractsByPerson: new Map([
        ['person-1', [contract()]],
        ['person-2', [contract()]],
      ]),
    });

    expect(actions.map((a) => [a.actionType, a.personId])).toEqual([
      ['create_account', 'person-1'],
      ['create_account', 'person-2'],
      ['grant_entitlement', 'person-1'],
      ['grant_entitlement', 'person-2'],
    ]);
    for (const personId of ['person-1', 'person-2']) {
      const create = actions.findIndex(
        (a) => a.personId === personId && a.actionType === 'create_account',
      );
      const grant = actions.findIndex(
        (a) => a.personId === personId && a.actionType === 'grant_entitlement',
      );
      expect(create).toBeLessThan(grant);
    }
  });
});

// ---------------------------------------------------------------------------
// Written during the mutation pass: every test below killed a mutant that
// survived everything above it.
// ---------------------------------------------------------------------------

describe('planActions — the update diff, closely', () => {
  const withDesired = (
    attributes: Record<string, string[]>,
    container = 'OU=Finance,OU=Users,DC=acme,DC=test',
  ) =>
    plan({
      desired: [
        desired({
          account: {
            required: true,
            attributes,
            container,
            enabledNow: true,
            correlationKey: 'anna.novak',
          },
        }),
      ],
    });

  it('proposes an update when a VALUE differs only in case', () => {
    // The other half of the folding rule: names are folded, values are not.
    // Folding both makes `ANNA NOVAK` and `Anna Novak` the same desired state
    // and the template's answer never reaches the directory.
    expect(types(withDesired({ displayName: ['ANNA NOVAK'] }))).toEqual([
      'update_account',
    ]);
  });

  it('proposes an update for an attribute the account does not have yet', () => {
    // The comparison has to walk the union of both sides. Walking only the
    // actual side misses every attribute newly added to the profile.
    expect(
      types(withDesired({ displayName: ['Anna Novak'], department: ['Finance'] })),
    ).toEqual(['update_account']);
  });

  it('proposes an update for an attribute the account has and the profile no longer sets', () => {
    // And the other direction: walking only the desired side leaves a
    // withdrawn attribute in place forever.
    expect(
      types(
        plan({
          desired: [
            desired({
              account: {
                required: true,
                attributes: {},
                container: 'OU=Finance,OU=Users,DC=acme,DC=test',
                enabledNow: true,
                correlationKey: 'anna.novak',
              },
            }),
          ],
        }),
      ),
    ).toEqual(['update_account']);
  });

  it('proposes no update when the container differs only in case', () => {
    // A DN is case-insensitive at the target, and the case a connector returns
    // is the directory's, not the profile's.
    expect(
      types(
        plan({
          actual: new Map([
            [
              'person-1',
              actual({ dn: 'CN=Anna Novak,ou=finance,ou=users,dc=acme,dc=test' }),
            ],
          ]),
        }),
      ),
    ).toEqual([]);
  });

  it('creates rather than updates when Syntra holds a disabled account the target does not have', () => {
    // An account row with no anchor: there is no object at the target to
    // update, enable or rename, whatever status the row carries. An update
    // against an object that is not there cannot succeed at any connector.
    const actions = plan({
      actual: new Map([
        [
          'person-1',
          actual({
            anchor: null,
            status: 'disabled',
            existsAtTarget: false,
            enabledAtTarget: false,
            disabledAt: day('2026-06-12'),
            dn: null,
            heldEntitlements: new Set(),
            heldWithinRemit: new Set(),
          }),
        ],
      ]),
    });
    expect(types(actions)).toEqual(['create_account', 'grant_entitlement']);
    expect(actions[0]!.after).toMatchObject({ enabled: true });
  });
});

describe('planActions — the Syntra user, closely', () => {
  const rehireWith = (
    user: { id: string; status: string } | null,
    pairedDirectorySource: boolean,
  ) =>
    plan({
      actual: new Map([
        [
          'person-1',
          actual({
            status: 'disabled',
            enabledAtTarget: false,
            disabledAt: day('2026-06-12'),
            heldEntitlements: new Set(),
            heldWithinRemit: new Set(),
          }),
        ],
      ]),
      syntraUserByPerson: new Map(user ? [['person-1', [user]]] : []),
      pairedDirectorySource,
    });

  it('proposes no reactivation when the target has no paired source', () => {
    expect(types(rehireWith({ id: 'user-1', status: 'inactive' }, false))).toEqual([
      'enable_account',
      'grant_entitlement',
    ]);
  });

  it('proposes no reactivation for a Syntra user who is already active', () => {
    expect(types(rehireWith({ id: 'user-1', status: 'active' }, true))).toEqual([
      'enable_account',
      'grant_entitlement',
    ]);
  });

  it('does not deactivate the Syntra user of a leaver still inside their grace period', () => {
    // The deactivation follows the departure, but it follows the DUE
    // departure. Detaching it from the disable must not detach it from the
    // ladder, or the grace period stops meaning anything.
    expect(
      types(
        plan({
          desired: [
            desired({
              account: {
                required: false,
                attributes: {},
                container: '',
                enabledNow: false,
                correlationKey: null,
              },
              entitlements: new Set(),
              attribution: new Map(),
            }),
          ],
          actual: new Map([
            ['person-1', actual({ heldEntitlements: new Set(), heldWithinRemit: new Set() })],
          ]),
          contractsByPerson: new Map([['person-1', [contract({ endDate: day('2026-06-12') })]]]),
          syntraUserByPerson: new Map([['person-1', [{ id: 'user-1', status: 'active' }]]]),
          pairedDirectorySource: true,
          ladder: { ...ladder, disableGraceDays: 30, entitlementRevocationDelayDays: 30 },
        }),
      ),
    ).toEqual([]);
  });
});

describe('planActions — the archive, closely', () => {
  const archivable = (over: Partial<Parameters<typeof planActions>[0]> = {}) =>
    plan({
      desired: [
        desired({
          account: {
            required: false,
            attributes: {},
            container: '',
            enabledNow: false,
            correlationKey: null,
          },
          entitlements: new Set(),
          attribution: new Map(),
        }),
      ],
      actual: new Map([
        [
          'person-1',
          actual({
            enabledAtTarget: false,
            status: 'disabled',
            disabledAt: day('2026-01-08'),
            heldEntitlements: new Set(),
            heldWithinRemit: new Set(),
          }),
        ],
      ]),
      contractsByPerson: new Map([['person-1', [contract({ endDate: day('2026-01-01') })]]]),
      ladder: { ...ladder, disableGraceDays: 7, archiveAfterDays: 30 },
      ...over,
    });

  it('archives a disabled leaver once the timer has elapsed', () => {
    expect(types(archivable())).toEqual(['archive_account']);
  });

  it('does not archive an account that is not at the target', () => {
    // There is nothing there to move. Proposing it produces an action that can
    // only fail at the connector.
    expect(
      types(
        archivable({
          actual: new Map([
            [
              'person-1',
              actual({
                status: 'missing_at_target',
                existsAtTarget: false,
                enabledAtTarget: false,
                heldEntitlements: new Set(),
                heldWithinRemit: new Set(),
              }),
            ],
          ]),
        }),
      ),
    ).toEqual([]);
  });

  it('never archives a mover, who has no departure date to measure from', () => {
    // `archiveAfterDays` is measured from the contract end date, and a mover
    // does not have one. This is the branch that would read it off a null.
    expect(
      types(
        archivable({
          contractsByPerson: new Map([['person-1', [contract()]]]),
          actual: new Map([
            ['person-1', actual({ heldEntitlements: new Set(), heldWithinRemit: new Set() })],
          ]),
        }),
      ),
    ).toEqual(['disable_account']);
  });
});

describe('planActions — the delete, the last rung', () => {
  // A leaver whose contract ended on 1 January, disabled on the 8th. NOW is
  // 15 June: 165 days after departure.
  const leaverState = (over: Partial<ActualState> = {}) =>
    actual({
      enabledAtTarget: false,
      status: 'disabled',
      disabledAt: day('2026-01-08'),
      heldEntitlements: new Set(),
      heldWithinRemit: new Set(),
      ...over,
    });
  const deletable = (over: Partial<Parameters<typeof planActions>[0]> = {}) =>
    plan({
      desired: [
        desired({
          account: {
            required: false,
            attributes: {},
            container: '',
            enabledNow: false,
            correlationKey: null,
          },
          entitlements: new Set(),
          attribution: new Map(),
        }),
      ],
      actual: new Map([['person-1', leaverState()]]),
      contractsByPerson: new Map([['person-1', [contract({ endDate: day('2026-01-01') })]]]),
      ladder: { ...ladder, disableGraceDays: 7, deleteAfterDays: 30 },
      ...over,
    });

  it('deletes a disabled leaver once deleteAfterDays has passed', () => {
    const actions = deletable();
    expect(types(actions)).toEqual(['delete_account']);
    expect(actions[0]).toMatchObject({
      personId: 'person-1',
      accountId: 'account-1',
      before: { deleted: false },
      after: { deleted: true },
      requiresConfirmation: false,
      message: 'deleted 30 days after departure on 2026-01-01',
    });
  });

  it('deletes exactly on the day it falls due and not the day before', () => {
    const endingOn = (iso: string) =>
      deletable({ contractsByPerson: new Map([['person-1', [contract({ endDate: day(iso) })]]]) });
    // 2026-05-16 + 30 days = 2026-06-15, NOW.
    expect(types(endingOn('2026-05-16'))).toEqual(['delete_account']);
    expect(types(endingOn('2026-05-17'))).toEqual([]);
  });

  it('never deletes when deleteAfterDays is null', () => {
    expect(types(deletable({ ladder: { ...ladder, disableGraceDays: 7, deleteAfterDays: null } }))).toEqual([]);
  });

  it('does not delete an account that is still enabled at the target', () => {
    // The disable is proposed on this run; the delete waits for a run that
    // sees it disabled.
    const actions = deletable({
      actual: new Map([['person-1', leaverState({ enabledAtTarget: true, status: 'active', disabledAt: null })]]),
    });
    expect(types(actions)).toEqual(['disable_account']);
  });

  it('does not delete an account re-enabled by hand after Syntra disabled it', () => {
    const actions = deletable({
      actual: new Map([['person-1', leaverState({ enabledAtTarget: true })]]),
    });
    expect(types(actions)).not.toContain('delete_account');
  });

  it('never deletes a rehire, who needs the account again', () => {
    const actions = deletable({
      desired: [desired({ entitlements: new Set(), attribution: new Map() })],
      contractsByPerson: new Map([
        [
          'person-1',
          [
            contract({ endDate: day('2026-01-01') }),
            contract({ id: 'contract-2', sequence: 2, startDate: day('2026-06-01'), endDate: null }),
          ],
        ],
      ]),
    });
    expect(types(actions)).not.toContain('delete_account');
    expect(types(actions)).toContain('enable_account');
  });

  it('never deletes a mover, who has no departure date', () => {
    const actions = deletable({ contractsByPerson: new Map([['person-1', [contract()]]]) });
    expect(types(actions)).not.toContain('delete_account');
  });

  it('counts an administrative deactivation from departureOverride', () => {
    // Open-ended contract: the departure is the day they were marked inactive.
    const deactivatedOn = (iso: string) =>
      deletable({
        contractsByPerson: new Map([['person-1', [contract({ endDate: null })]]]),
        departureOverrideByPerson: new Map([['person-1', day(iso)]]),
      });
    expect(types(deactivatedOn('2026-05-16'))).toEqual(['delete_account']);
    expect(deactivatedOn('2026-05-16')[0]!.message).toBe('deleted 30 days after departure on 2026-05-16');
    expect(types(deactivatedOn('2026-05-17'))).toEqual([]);
  });

  it('does not propose a delete for an account already deleted', () => {
    const actions = deletable({
      actual: new Map([
        ['person-1', leaverState({ status: 'deleted', existsAtTarget: false, dn: null })],
      ]),
    });
    expect(actions).toEqual([]);
  });

  it('does not delete a deleted account that is back at the target', () => {
    const actions = deletable({
      actual: new Map([['person-1', leaverState({ status: 'deleted' })]]),
    });
    expect(types(actions)).not.toContain('delete_account');
  });

  it('does not delete an account missing at the target', () => {
    const actions = deletable({
      actual: new Map([
        ['person-1', leaverState({ status: 'missing_at_target', existsAtTarget: false, dn: null })],
      ]),
    });
    expect(actions).toEqual([]);
  });

  it('deletes an archived account the read no longer returns', () => {
    // An archive container outside the base DN: the connector finds it by
    // anchor and checks it is disabled.
    const actions = deletable({
      actual: new Map([
        ['person-1', leaverState({ status: 'archived', existsAtTarget: false, dn: null })],
      ]),
    });
    expect(types(actions)).toEqual(['delete_account']);
  });

  it('does not delete an account with no anchor', () => {
    const actions = deletable({
      actual: new Map([['person-1', leaverState({ anchor: null })]]),
    });
    expect(types(actions)).not.toContain('delete_account');
  });

  it('archives then deletes when both fall due on one run', () => {
    const actions = deletable({
      ladder: { ...ladder, disableGraceDays: 7, archiveAfterDays: 30, deleteAfterDays: 30 },
    });
    expect(types(actions)).toEqual(['archive_account', 'delete_account']);
  });

  it('still deletes a leaver whose rule could not be resolved', () => {
    const actions = deletable({
      desired: [
        desired({
          account: null,
          entitlements: new Set(),
          attribution: new Map(),
          unprocessable: { kind: 'unresolvable_rule', message: 'x' },
        }),
      ],
    });
    expect(types(actions)).toEqual(['delete_account']);
  });
});

describe('planActions — the guards that hold when something upstream changes', () => {
  it('proposes nothing for a person the reconciliation produced no actual state for', () => {
    // `reconcile` omits a person whose account it could not diff safely at
    // all. The planner has nothing to compare against, so it proposes nothing
    // rather than treating an absent entry as an empty target.
    expect(
      types(plan({ desired: [desired()], actual: new Map() })),
    ).toEqual([]);
  });

  it('grants nothing from the desired set of a person whose grants are poisoned', () => {
    // Unreachable through `desiredState` today, which returns an empty set
    // with an `unresolvable_rule` verdict. It pins the guard rather than a
    // path: the empty set is empty for want of an answer, so anything that
    // ever puts entitlements in it must not cause them to be granted. The
    // revocation loop deliberately carries no such guard -- a guard whose
    // failure direction is "more access persists" is not a safety net -- so
    // the revocation this fixture's remit implies is still proposed, and that
    // asymmetry is the point of the test.
    expect(
      types(
        plan({
          desired: [
            desired({
              account: {
                required: true,
                attributes: { displayName: ['Anna Novak'] },
                container: 'OU=Finance,OU=Users,DC=acme,DC=test',
                enabledNow: true,
                correlationKey: 'anna.novak',
              },
              entitlements: new Set(['ent-facilities']),
              attribution: new Map(),
              unprocessable: {
                kind: 'unresolvable_rule',
                message: 'a rule names an entitlement missing from the catalog',
              },
            }),
          ],
          contractsByPerson: new Map([['person-1', [contract({ endDate: day('2026-01-01') })]]]),
        }),
      ),
    ).toEqual(['revoke_entitlement']);
  });
});

describe('planActions — three more the mutation pass asked for', () => {
  it('does not enable a pre-hire whose account already exists but who has not started', () => {
    // The security property the two dates in `desiredState` exist for. The
    // account is REQUIRED before the start date and must stay disabled until
    // it; an enable driven by "the target says disabled" alone hands somebody
    // their login a fortnight early, every run, silently.
    expect(
      types(
        plan({
          desired: [
            desired({
              account: {
                required: true,
                attributes: { displayName: ['Anna Novak'] },
                container: 'OU=Finance,OU=Users,DC=acme,DC=test',
                enabledNow: false,
                correlationKey: 'anna.novak',
              },
              entitlements: new Set(),
              attribution: new Map(),
            }),
          ],
          actual: new Map([
            [
              'person-1',
              actual({
                enabledAtTarget: false,
                heldEntitlements: new Set(),
                heldWithinRemit: new Set(),
              }),
            ],
          ]),
        }),
      ),
    ).toEqual([]);
  });

  it('runs the archive timer on its own days, not on the disable grace', () => {
    // Both timers are measured from the same contract end date, which is what
    // makes reading the wrong one invisible whenever the two settings happen
    // to have both elapsed. Here the disable has fallen due and the archive
    // has not.
    expect(
      types(
        plan({
          desired: [
            desired({
              account: {
                required: false,
                attributes: {},
                container: '',
                enabledNow: false,
                correlationKey: null,
              },
              entitlements: new Set(),
              attribution: new Map(),
            }),
          ],
          actual: new Map([
            ['person-1', actual({ heldEntitlements: new Set(), heldWithinRemit: new Set() })],
          ]),
          contractsByPerson: new Map([['person-1', [contract({ endDate: day('2026-06-01') })]]]),
          ladder: { ...ladder, disableGraceDays: 7, archiveAfterDays: 90 },
        }),
      ),
    ).toEqual(['disable_account']);
  });

  it('reports whole days elapsed, rounding neither up nor to the calendar', () => {
    // `disabledAt` is a real timestamp, not a midnight-aligned contract date.
    // 164 days and 18 hours is 164 whole days; reporting 165 overstates how
    // long the account was out of use in the sentence an administrator reads
    // before deciding.
    const actions = plan({
      actual: new Map([
        [
          'person-1',
          actual({
            status: 'disabled',
            enabledAtTarget: false,
            disabledAt: new Date('2026-01-01T06:00:00Z'),
            heldEntitlements: new Set(),
            heldWithinRemit: new Set(),
          }),
        ],
      ]),
    });
    expect(actions[0]!.requiresConfirmation).toBe(true);
    expect(actions[0]!.message).toContain('disabled for 164 days');
  });
});

describe('planActions — the re-enable window is an interval, not a day count', () => {
  it('confirms a re-enable seven days and twelve hours after the disable', () => {
    // The window is decided on the instant. Rounding the elapsed time down to
    // whole days first makes a window an administrator wrote as seven days run
    // for very nearly eight, and where it lands depends on what time of day
    // the run starts -- so the same account confirms or does not depending on
    // when the scheduler happens to fire.
    const actions = plan({
      actual: new Map([
        [
          'person-1',
          actual({
            status: 'disabled',
            enabledAtTarget: false,
            disabledAt: new Date('2026-06-07T12:00:00Z'),
            heldEntitlements: new Set(),
            heldWithinRemit: new Set(),
          }),
        ],
      ]),
    });
    expect(types(actions)).toEqual(['enable_account', 'grant_entitlement']);
    expect(actions[0]!.requiresConfirmation).toBe(true);
  });
});

describe('planActions — what the re-create of a vanished account carries', () => {
  it('recreates it disabled when the person has not started, and under the name it had', () => {
    // The brief's vanished-account test could not see either of these: its
    // fixture wanted an enabled account and gave the account the same key the
    // profile would generate, so `enabled: true` and "use the generated key"
    // were both indistinguishable from the right answers. A pre-hire whose
    // account somebody deleted must come back disabled, and it must come back
    // as the login they had rather than as a second name for the same person.
    const actions = plan({
      desired: [
        desired({
          account: {
            required: true,
            attributes: { displayName: ['Anna Novak'] },
            container: 'OU=Finance,OU=Users,DC=acme,DC=test',
            enabledNow: false,
            correlationKey: 'anna.novak',
          },
          entitlements: new Set(),
          attribution: new Map(),
        }),
      ],
      actual: new Map([
        [
          'person-1',
          actual({
            correlationKey: 'Anna.Novak',
            status: 'missing_at_target',
            existsAtTarget: false,
            enabledAtTarget: false,
            heldEntitlements: new Set(),
            heldWithinRemit: new Set(),
          }),
        ],
      ]),
    });
    expect(types(actions)).toEqual(['create_account']);
    expect(actions[0]!.after).toEqual({
      correlationKey: 'Anna.Novak',
      container: 'OU=Finance,OU=Users,DC=acme,DC=test',
      attributes: { displayName: ['Anna Novak'] },
      enabled: false,
    });
    expect(actions[0]!.requiresConfirmation).toBe(true);
  });
});

describe('an administrative deactivation on the ladder', () => {
  const deactivated = (over = {}) =>
    plan({
      // No account is required: the person has been deactivated.
      desired: [
        desired({
          account: null,
          entitlements: new Set(),
          attribution: new Map(),
        }),
      ],
      // Open-ended contract. Nothing here says they are leaving, which is the
      // whole point -- a permanent employee never departs on contracts alone.
      contractsByPerson: new Map([['person-1', [contract({ endDate: null })]]]),
      departureOverrideByPerson: new Map([['person-1', NOW]]),
      ...over,
    });

  /**
   * `disableGraceDays` delays the disable after a SCHEDULED departure -- the
   * contract ending on the 31st, where nobody wants the account dead at 00:01.
   * A human clicking Deactivate is not that. The two reasons anyone clicks it
   * are "they left today" and "this account is compromised", and a button that
   * appears to do nothing for a week is a button people work around.
   */
  it('disables now rather than waiting out the grace period', () => {
    const actions = deactivated({
      ladder: { ...ladder, disableGraceDays: 7 },
    });
    expect(actions.map((a) => a.actionType)).toContain('disable_account');
  });

  /**
   * ...while a contract-derived departure still waits, which is what proves
   * the bypass is scoped to the override and has not simply disabled the
   * grace period for everybody.
   */
  it('leaves the grace period intact for a contract-derived departure', () => {
    const actions = plan({
      desired: [
        desired({ account: null, entitlements: new Set(), attribution: new Map() }),
      ],
      contractsByPerson: new Map([
        ['person-1', [contract({ endDate: day('2026-06-14') })]],
      ]),
      departureOverrideByPerson: new Map(),
      ladder: { ...ladder, disableGraceDays: 7 },
    });
    expect(actions.map((a) => a.actionType)).not.toContain('disable_account');
  });

  /**
   * The rest of the ladder still measures from the departure date. The
   * override changes WHEN somebody departed, not what happens afterwards.
   */
  it('anchors the archive on the override, not on the contracts', () => {
    const actions = deactivated({
      ladder: { ...ladder, archiveAfterDays: 0 },
    });
    expect(actions.map((a) => a.actionType)).toContain('archive_account');
  });

  it('does not archive before the archive delay has run', () => {
    const actions = deactivated({
      ladder: { ...ladder, archiveAfterDays: 30 },
    });
    expect(actions.map((a) => a.actionType)).not.toContain('archive_account');
  });

  it('does not delete on the day of the deactivation, while the account is enabled', () => {
    const actions = deactivated({
      ladder: { ...ladder, deleteAfterDays: 0 },
    });
    expect(actions.map((a) => a.actionType)).toContain('disable_account');
    expect(actions.map((a) => a.actionType)).not.toContain('delete_account');
  });
});

describe('planActions — create_container', () => {
  it('proposes one action per container reconciliation asked for', () => {
    const actions = plan({
      containersToCreate: new Map([['ouc-1', 'OU=Sales,OU=Users,DC=acme,DC=test']]),
    });
    const create = actions.find((a) => a.actionType === 'create_container');
    expect(create).toBeDefined();
    // Names an OBJECT, not a person. Every consumer has to tolerate the null.
    expect(create?.personId).toBeNull();
    expect(create?.accountId).toBeNull();
    expect(create?.after).toEqual({
      dn: 'OU=Sales,OU=Users,DC=acme,DC=test',
      orgUnitContainerId: 'ouc-1',
    });
  });

  it('orders every container ahead of every account action', () => {
    // Not cosmetic: an account created before its container fails, and would
    // fail again on every subsequent run.
    const actions = plan({
      containersToCreate: new Map([['ouc-1', 'OU=Sales,OU=Users,DC=acme,DC=test']]),
      actual: new Map(),
    });
    const firstContainer = actions.findIndex((a) => a.actionType === 'create_container');
    const firstAccount = actions.findIndex((a) => a.actionType !== 'create_container');
    expect(firstContainer).toBe(0);
    expect(firstAccount === -1 || firstContainer < firstAccount).toBe(true);
  });

  it('proposes nothing when reconciliation asked for nothing', () => {
    expect(plan().some((a) => a.actionType === 'create_container')).toBe(false);
  });
});

describe('planActions — a mirrored org-unit tree', () => {
  const ROOT = 'OU=Syntra,OU=Users,DC=acme,DC=test';
  const LOCAL = `OU=contoso.local,${ROOT}`;
  const IT = `OU=IT,${LOCAL}`;

  it('creates a two-level missing tree parent first, whatever order it arrived in', () => {
    const actions = plan({
      actual: new Map(),
      // The row-backed creates arrive deepest first, and the missing root as
      // an intermediate: the sort, not the caller, puts the root first.
      containersToCreate: new Map([
        ['ouc-it', IT],
        ['ouc-local', LOCAL],
      ]),
      intermediateContainers: [ROOT],
    });
    const containers = actions.filter((a) => a.actionType === 'create_container');
    expect(containers.map((a) => (a.after as { dn: string }).dn)).toEqual([ROOT, LOCAL, IT]);
    expect(containers[0]!.after).toEqual({ dn: ROOT, orgUnitContainerId: null, intermediate: true });
    expect(actions.findIndex((a) => a.actionType === 'create_container')).toBe(0);
  });

  it('orders a move after the create of the parent it moves under, and before a child created beneath it', () => {
    const TECH = `OU=Tech,${LOCAL}`;
    const actions = plan({
      actual: new Map(),
      containersToCreate: new Map([
        ['ouc-help', `OU=Help,${TECH}`],
        ['ouc-local', LOCAL],
      ]),
      containersToMove: [
        { orgUnitContainerId: 'ouc-it', fromDn: `OU=IT,${ROOT}`, toDn: TECH, riderIds: [], accounts: [] },
      ],
    });
    expect(
      actions
        .filter((a) => a.actionType === 'create_container' || a.actionType === 'move_container')
        .map((a) => a.actionType),
    ).toEqual(['create_container', 'move_container', 'create_container']);
  });

  it('names every account a container move carries, and holds nothing per action', () => {
    const [move] = plan({
      containersToMove: [
        {
          orgUnitContainerId: 'ouc-it',
          fromDn: `OU=IT,${ROOT}`,
          toDn: IT,
          riderIds: ['ouc-help'],
          accounts: ['anna.novak', 'bo.lind'],
        },
      ],
      desired: [],
      actual: new Map(),
    });
    expect(move).toMatchObject({
      actionType: 'move_container',
      personId: null,
      // Confirmed at the RUN, by the guard -- a per-action confirmation is
      // unreachable on an auto-apply target.
      requiresConfirmation: false,
      before: { dn: `OU=IT,${ROOT}` },
      after: {
        dn: IT,
        fromDn: `OU=IT,${ROOT}`,
        orgUnitContainerId: 'ouc-it',
        riderIds: ['ouc-help'],
        accounts: ['anna.novak', 'bo.lind'],
      },
    });
    expect(move!.message).toContain('anna.novak, bo.lind');
  });

  it('gives an account inside a moving OU no move of its own', () => {
    const actions = plan({
      desired: [desired({ account: { ...desired().account!, container: IT } })],
      actual: new Map([['person-1', actual({ dn: `CN=anna.novak,OU=IT,${ROOT}` })]]),
      containersToMove: [
        { orgUnitContainerId: 'ouc-it', fromDn: `OU=IT,${ROOT}`, toDn: IT, riderIds: [], accounts: ['anna.novak'] },
      ],
    });
    expect(types(actions)).toEqual(['move_container']);
  });

  it('still moves an account the container moves do not carry to its container', () => {
    const actions = plan({
      desired: [desired({ account: { ...desired().account!, container: IT } })],
      actual: new Map([['person-1', actual({ dn: 'CN=anna.novak,OU=Users,DC=acme,DC=test' })]]),
      containersToMove: [
        { orgUnitContainerId: 'ouc-it', fromDn: `OU=IT,${ROOT}`, toDn: IT, riderIds: [], accounts: [] },
      ],
    });
    const update = actions.find((a) => a.actionType === 'update_account')!;
    expect(movesContainer(update.before as Record<string, unknown>, update.after as Record<string, unknown>)).toBe(true);
  });
});

describe('planActions — a flat target (Entra ID, SCIM)', () => {
  it('proposes an attribute update that names no container, so the guard counts no move', () => {
    // An adopted Entra account: the target reports its dn as the UPN and holds
    // no container; the profile still carries a container value, which a flat
    // target never uses. Only the attributes differ.
    const actions = plan({
      placesAccountsInContainers: false,
      desired: [
        desired({
          account: {
            required: true,
            attributes: { displayName: ['Anna Novak'], usageLocation: ['US'] },
            container: 'Entra',
            enabledNow: true,
            correlationKey: 'anna.novak',
          },
        }),
      ],
      actual: new Map([['person-1', actual({ dn: 'anna.novak@contoso.com' })]]),
    });
    expect(types(actions)).toEqual(['update_account']);
    expect(actions[0]!.after).toMatchObject({ container: null });
    expect(movesContainer(actions[0]!.before as Record<string, unknown>, actions[0]!.after as Record<string, unknown>)).toBe(false);
  });
});

describe('planActions — a person left out of the target', () => {
  const leftOut = new Set(['person-1']);

  it('proposes no create for a joiner', () => {
    const actions = plan({
      leftOut,
      actual: new Map([
        [
          'person-1',
          actual({
            accountId: null,
            anchor: null,
            status: 'absent',
            existsAtTarget: false,
            enabledAtTarget: false,
            dn: null,
            attributes: {},
            heldEntitlements: new Set(),
            heldWithinRemit: new Set(),
          }),
        ],
      ]),
    });
    expect(actions).toEqual([]);
  });

  it('proposes no update, rename, enable or grant for somebody employed', () => {
    const actions = plan({
      leftOut,
      ladder: { ...ladder, renameEnabled: true },
      desired: [desired({ entitlements: new Set(['ent-finance', 'ent-sales']) })],
      actual: new Map([
        [
          'person-1',
          actual({
            correlationKey: 'anovak',
            enabledAtTarget: false,
            status: 'disabled',
            disabledAt: day('2026-06-14'),
            attributes: { displayName: ['Old Name'] },
          }),
        ],
      ]),
    });
    expect(actions).toEqual([]);
  });

  it('proposes no revoke, disable, archive or delete for a leaver, but still ends their Syntra login', () => {
    const actions = plan({
      leftOut,
      ladder: { ...ladder, archiveAfterDays: 0, deleteAfterDays: 0 },
      desired: [desired({ account: null, entitlements: new Set() })],
      contractsByPerson: new Map([['person-1', [contract({ endDate: day('2026-01-01') })]]]),
      pairedDirectorySource: true,
      syntraUserByPerson: new Map([['person-1', [{ id: 'user-1', status: 'active' }]]]),
    });
    expect(types(actions)).toEqual(['deactivate_syntra_user']);
  });

  it('ignores a revocation order against their account', () => {
    const actions = plan({
      leftOut,
      desired: [desired({ entitlements: new Set() })],
      revocationOrders: [
        {
          orderId: 'order-1',
          accountId: 'account-1',
          entitlementId: 'ent-finance',
          decidedByPersonName: 'Jane Doe',
          campaignName: 'Q3 review',
          campaignDecisionId: 'decision-1',
          reason: 'not needed',
        },
      ],
    });
    expect(actions).toEqual([]);
  });

  it('plans everybody else as before', () => {
    const actions = plan({
      leftOut: new Set(['person-2']),
      desired: [desired({ entitlements: new Set(['ent-finance', 'ent-sales']) })],
    });
    expect(types(actions)).toEqual(['grant_entitlement']);
  });
});

describe('planActions — nested groups and groups the target fills', () => {
  it('does not grant a group held through a nested group', () => {
    const actions = plan({
      actual: new Map([
        [
          'person-1',
          actual({
            heldEntitlements: new Set(),
            heldWithinRemit: new Set(),
            inheritedEntitlements: new Map([['ent-finance', ['Finance Team']]]),
          }),
        ],
      ]),
    });
    expect(actions).toEqual([]);
  });

  it('grants it directly when the target requires direct membership', () => {
    const actions = plan({
      requireDirectMembership: true,
      actual: new Map([
        [
          'person-1',
          actual({
            heldEntitlements: new Set(),
            heldWithinRemit: new Set(),
            inheritedEntitlements: new Map([['ent-finance', ['Finance Team']]]),
          }),
        ],
      ]),
    });
    expect(types(actions)).toEqual(['grant_entitlement']);
  });

  it('says why access remains when it revokes a direct membership also held through nesting', () => {
    const actions = plan({
      desired: [desired({ entitlements: new Set() })],
      actual: new Map([
        [
          'person-1',
          actual({ inheritedEntitlements: new Map([['ent-finance', ['Finance Team', 'Staff']]]) }),
        ],
      ]),
    });
    expect(types(actions)).toEqual(['revoke_entitlement']);
    expect(actions[0]!.message).toMatch(
      /Direct membership removed\. Access remains through groups "Finance Team", "Staff"\./,
    );
    expect(actions[0]!.after).toMatchObject({ held: false, inheritedThrough: ['Finance Team', 'Staff'] });
  });

  it('never revokes a holding that exists only through nesting', () => {
    const actions = plan({
      desired: [desired({ entitlements: new Set() })],
      actual: new Map([
        [
          'person-1',
          actual({
            heldEntitlements: new Set(),
            heldWithinRemit: new Set(),
            inheritedEntitlements: new Map([['ent-finance', ['Finance Team']]]),
          }),
        ],
      ]),
    });
    expect(actions).toEqual([]);
  });

  it('does not grant a group the target fills when the person already holds it', () => {
    const actions = plan({
      unwritableMembership: new Set(['ent-finance']),
      actual: new Map([
        ['person-1', actual({ heldEntitlements: new Set(['ent-finance']), heldWithinRemit: new Set() })],
      ]),
    });
    expect(actions).toEqual([]);
  });

  it('still plans the grant for somebody who lacks it, for the run to record as not grantable', () => {
    const actions = plan({
      unwritableMembership: new Set(['ent-finance']),
      actual: new Map([['person-1', actual({ heldEntitlements: new Set(), heldWithinRemit: new Set() })]]),
    });
    expect(types(actions)).toEqual(['grant_entitlement']);
  });
});
