/**
 * Development seed. Creates one tenant with an owner, a few groups and org
 * units, and three people chosen to exercise the cases a flattened identity
 * model gets wrong: concurrent contracts, an ended contract, and no contract
 * at all.
 *
 * Refuses to run without SEED_ADMIN_PASSWORD so it can never quietly create a
 * known-password account in an environment that is not a developer's laptop.
 */
import { prisma } from './client.js';
import { withTenant } from './with-tenant.js';
import { seedMarkerFound } from './seed-guard.js';
import {
  addRule,
  ensureActiveKey,
  localMasterKeyProvider,
  upsertSamlConfig,
  assignApplication,
  assignRole,
  createApplication,
  createContract,
  createGroup,
  createOrgUnit,
  createPerson,
  createBuiltInRoles,
  createUser,
  addMember,
  hashPassword,
  linkUserToPerson,
  setPasswordHash,
} from '@syntra/core';

const adminPassword = process.env.SEED_ADMIN_PASSWORD;
const userPassword = process.env.SEED_USER_PASSWORD ?? adminPassword;

if (!adminPassword || adminPassword.length < 12) {
  console.error(
    'SEED_ADMIN_PASSWORD must be set and at least 12 characters. Refusing to seed.',
  );
  process.exit(1);
}

const day = (iso: string) => new Date(`${iso}T00:00:00Z`);

// Hashed before the transaction opens. Argon2id is deliberately expensive and
// has no business inside Prisma's 5000 ms interactive-transaction budget --
// which is why `setPasswordHash` takes a hash and there is no longer a helper
// that takes a plaintext and a transaction together.
const adminHash = await hashPassword(adminPassword);
const userHash = await hashPassword(userPassword!);

const operatorExists = (await prisma.tenant.count({ where: { operator: true } })) > 0;
const tenant = await prisma.tenant.upsert({
  where: { slug: 'acme' },
  create: {
    name: 'Acme Care',
    slug: 'acme',
    primaryDomain: 'acme.localhost',
    operator: !operatorExists,
  },
  // NOT `{}`. A leftover `acme` tenant -- which the integration suite creates
  // and leaves behind constantly -- was kept exactly as it was, including a
  // `primaryDomain` of null or of whatever a test set. `resolveTenantId`
  // matches the Host header against that column, so the seed could report
  // success against a tenant the browser can never reach.
  update: {
    name: 'Acme Care',
    primaryDomain: 'acme.localhost',
  },
});

// The demo tenant's address domains, verified so its people and the browser
// tests can be given business emails. Outside the seeded-marker check, so a
// database seeded before domains existed gets them too.
await withTenant(tenant.id, (tx) =>
  tx.emailDomain.createMany({
    data: ['acme.localhost', 'acme.test'].map((domain) => ({
      tenantId: tenant.id,
      domain,
      verificationToken: 'seed',
      verifiedAt: new Date(),
    })),
    skipDuplicates: true,
  }),
);

await withTenant(tenant.id, async (tx) => {
  const seeded = seedMarkerFound({
    adminUser: (await tx.user.findFirst({ where: { login: 'admin' } })) !== null,
    // The marker only the seed writes. Every fixture in the repository calls
    // `createRole(tx, name, permissions)` with no options, so `builtIn` is
    // false on all of them.
    builtInRole: (await tx.role.findFirst({ where: { builtIn: true } })) !== null,
  });
  if (seeded) {
    console.log(`Tenant ${tenant.slug} is already seeded. Nothing to do.`);
    return;
  }

  const headOffice = await createOrgUnit(tx, 'Head Office');
  const care = await createOrgUnit(tx, 'Care', headOffice.id);
  await createOrgUnit(tx, 'Learning', headOffice.id);

  const owner = await createUser(tx, {
    login: 'admin',
    email: 'admin@acme.localhost',
    displayName: 'Ada Okonkwo',
    orgUnitId: headOffice.id,
  });
  await setPasswordHash(tx, owner.id, adminHash);

  // Owner holds everything but the restricted permissions; Data deletion
  // (`person.purge`) starts with no holder and only an Owner can assign it.
  const { owner: ownerRole } = await createBuiltInRoles(tx);
  await assignRole(tx, owner.id, ownerRole.id);

  const nurse = await createUser(tx, {
    login: 'jdoe',
    email: 'jo.doe@acme.localhost',
    displayName: 'Jo Doe',
    orgUnitId: care.id,
  });
  await setPasswordHash(tx, nurse.id, userHash);

  const leaver = await createUser(tx, {
    login: 'sroe',
    email: 'sam.roe@acme.localhost',
    displayName: 'Sam Roe',
    orgUnitId: care.id,
  });
  await tx.user.update({
    where: { id: leaver.id },
    data: { status: 'inactive', statusReason: 'Left the organization' },
  });

  await createUser(tx, {
    login: 'svc-backup',
    email: 'ops@acme.localhost',
    displayName: 'Backup service',
  });

  const nurses = await createGroup(tx, 'Nurses', 'Clinical staff on the wards');
  await createGroup(tx, 'All staff', 'Everyone with a Syntra account');
  await addMember(tx, nurses.id, nurse.id);

  // Holds two concurrent contracts: the case a flattened User cannot express.
  const jo = await createPerson(tx, {
    givenName: 'Jo',
    familyName: 'Doe',
    businessEmail: 'jo.doe@acme.localhost',
    externalId: 'E1001',
  });
  await createContract(tx, jo.id, {
    sequence: 1,
    isPrimary: true,
    startDate: day('2024-03-01'),
    jobTitle: 'Staff Nurse',
    department: 'Care',
    employer: 'Acme Care',
  });
  await createContract(tx, jo.id, {
    sequence: 2,
    startDate: day('2026-01-15'),
    jobTitle: 'Clinical Trainer',
    department: 'Learning',
    employer: 'Acme Care',
    fte: 0.2,
  });
  await linkUserToPerson(tx, nurse.id, jo.id);

  // Contract has ended: still on record, no longer active.
  const sam = await createPerson(tx, {
    givenName: 'Sam',
    familyName: 'Roe',
    businessEmail: 'sam.roe@acme.localhost',
    externalId: 'E1002',
  });
  await createContract(tx, sam.id, {
    sequence: 1,
    isPrimary: true,
    startDate: day('2022-09-01'),
    endDate: day('2026-05-31'),
    jobTitle: 'Healthcare Assistant',
    department: 'Care',
  });
  await linkUserToPerson(tx, leaver.id, sam.id);

  // Known to the organization, starts next month, cannot sign in yet.
  const rin = await createPerson(tx, {
    givenName: 'Rin',
    familyName: 'Fujimoto',
    businessEmail: 'rin.fujimoto@acme.localhost',
    externalId: 'E1003',
  });
  await createContract(tx, rin.id, {
    sequence: 1,
    isPrimary: true,
    startDate: day('2026-10-01'),
    jobTitle: 'Ward Manager',
    department: 'Care',
  });

  // Three tiles, so the portal has something in it on a fresh install and the
  // three assignment kinds are each exercised by the seed rather than only by
  // tests.
  const wiki = await createApplication(tx, {
    name: 'Staff handbook',
    slug: 'handbook',
    description: 'Policies, rotas and induction material.',
    launchUrl: 'https://example.com/handbook',
  });
  const rota = await createApplication(tx, {
    name: 'Rota planner',
    slug: 'rota',
    description: 'Shift patterns for the coming month.',
    launchUrl: 'https://example.com/rota',
  });
  const finance = await createApplication(tx, {
    name: 'Expenses',
    slug: 'expenses',
    description: 'Submit and approve claims.',
    launchUrl: 'https://example.com/expenses',
  });

  await assignApplication(tx, wiki.id, { type: 'orgUnit', id: headOffice.id });
  await assignApplication(tx, rota.id, { type: 'group', id: nurses.id });
  await assignApplication(tx, finance.id, { type: 'user', id: owner.id });

  // A fourth tile that is a real service provider rather than a bookmark, so
  // a fresh install has something to demonstrate the SAML identity provider
  // with and the browser suite has something to click.
  //
  // `sp.example.test` deliberately does not resolve. The end-to-end spec
  // fulfils the POST in the browser, and nothing here should be able to reach
  // a real host by accident.
  const crm = await createApplication(tx, {
    name: 'CRM',
    slug: 'crm',
    description: 'Customer records, over SAML single sign-on.',
    type: 'saml',
  });
  await upsertSamlConfig(tx, crm.id, {
    spEntityId: 'https://sp.example.test/metadata',
    acsUrls: ['https://sp.example.test/acs'],
    defaultAcsUrl: 'https://sp.example.test/acs',
    acsBinding: 'HTTP-POST',
    nameIdFormat: 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress',
    nameIdClaim: null,
    spCertificates: [],
    // False, explicitly, and only because this seeded service provider is
    // reached identity-provider-initiated — from the tile — so there is no
    // AuthnRequest for a signature to be on. Ruling A2-10's default is true
    // and the admin API refuses to leave it true with no certificate to check
    // against; a seed that quietly wrote the weaker posture without saying why
    // would be exactly the inherited default that ruling exists to prevent.
    wantAuthnRequestsSigned: false,
    encryptAssertions: false,
    encryptionCertificate: null,
    sloUrl: null,
    sloBinding: 'HTTP-POST',
    // The whole point of the tile: a launch with no AuthnRequest behind it.
    allowIdpInitiated: true,
    assertionLifetimeMs: 300_000,
  });
  await assignApplication(tx, crm.id, { type: 'group', id: nurses.id });
  await assignApplication(tx, crm.id, { type: 'user', id: owner.id });

  // One rule, shipped disabled. Nobody is locked out by it — a user with no
  // factor is offered enrolment rather than refused — but a fresh install
  // should not push a developer through enrolment on their first sign-in
  // before they have seen anything. Turning it on is one click in the console.
  //
  // Named for what it actually matches, and matching somebody. It used to read
  // "Finance, offsite, needs a second factor" while carrying neither an address
  // condition nor anybody in Finance — the seeded departments are Care and
  // Learning — so a developer who enabled it to watch MFA work saw nothing
  // happen and concluded the policy engine was broken. Jo Doe's second contract
  // is in Learning, which is the case worth demonstrating anyway: a rule about
  // one of a person's jobs matches them even when it is not their primary one.
  //
  // There is no address condition because "offsite" cannot be written as one.
  // `ipRanges` lists where a rule applies, so the office-network version of
  // this is two ordered rules — an `allow` naming the office range, then this
  // one — which is a thing to demonstrate in the console, not to ship enabled
  // in a seed.
  await addRule(tx, {
    name: 'Learning staff need a second factor',
    outcome: 'require_mfa',
    enabled: false,
    contractField: 'department',
    contractValues: ['Learning'],
  });

  // Opt-in lifecycle scenarios, so the states the console exists to make
  // legible can be seen without a directory to break: a hire half-provisioned,
  // a target that failed, a write waiting for read-back, and a departure past
  // its deadline. Off by default because the end-to-end suite counts rows and
  // tiles on a plain seed, and a demo that changes those counts would be a
  // demo that breaks it.
  //
  // The two targets are DISABLED. Nothing here is real work, and an enabled
  // target on a fresh install would have the scheduler try to bind to a
  // directory that does not exist.
  if (process.env.SEED_DEMO === '1') {
    const directory = await tx.targetSystem.create({
      data: {
        tenantId: tenant.id,
        name: 'Active Directory (demo)',
        config: { url: 'ldaps://dc.demo.invalid:636', tlsMode: 'ldaps' },
        secretName: 'target/demo-directory',
        enabled: false,
      },
    });
    const rostering = await tx.targetSystem.create({
      data: {
        tenantId: tenant.id,
        name: 'Rostering (demo)',
        config: { url: 'ldaps://roster.demo.invalid:636', tlsMode: 'ldaps' },
        secretName: 'target/demo-rostering',
        enabled: false,
      },
    });
    const receipt = (
      personId: string,
      target: { id: string; name: string },
      requestKey: string,
      status: string,
      message: string | null,
    ) =>
      tx.personProvisionReceipt.create({
        data: { tenantId: tenant.id, personId, targetSystemId: target.id, targetName: target.name, requestKey, status, message },
      });

    // Waiting for read-back: written, not yet observed. Must never read as done.
    await receipt(rin.id, directory, '00000000-0000-4000-8000-00000000d001', 'verification_pending',
      'Waiting for target execution or manual read-back verification.');

    // Partial provisioning: one target observed, one failed.
    const priya = await createPerson(tx, {
      givenName: 'Priya',
      familyName: 'Shah',
      businessEmail: 'priya.shah@acme.localhost',
      externalId: 'E1004',
    });
    await createContract(tx, priya.id, {
      sequence: 1,
      isPrimary: true,
      startDate: day('2026-09-14'),
      jobTitle: 'Pharmacist',
      department: 'Care',
    });
    await receipt(priya.id, directory, '00000000-0000-4000-8000-00000000d002', 'applied',
      'Target state matched after 1 observation.');
    await receipt(priya.id, rostering, '00000000-0000-4000-8000-00000000d002', 'failed',
      'The target refused the bind credential. Update the stored credential and retry.');

    // A departure past its deadline, nobody has acknowledged it.
    await tx.lifecycleOperation.create({
      data: {
        tenantId: tenant.id,
        personId: sam.id,
        kind: 'offboard',
        idempotencyKey: 'demo-offboard-sam',
        inputFingerprint: 'demo',
        status: 'waiting',
        priority: 'high',
        dueAt: day('2026-06-01'),
      },
    });

    // Categories and built-in logos, so the portal shows its grouping and its
    // self-hosted marks. The CRM keeps its monogram: a tile with no logo is a
    // state the portal must still draw well.
    await tx.application.update({ where: { id: rota.id }, data: { category: 'Clinical', iconKey: 'rota' } });
    await tx.application.update({ where: { id: crm.id }, data: { category: 'Clinical' } });
    await tx.application.update({ where: { id: wiki.id }, data: { category: 'Everyday', iconKey: 'wiki' } });
    await tx.application.update({ where: { id: finance.id }, data: { category: 'Everyday', iconKey: 'expenses' } });

    console.log('  SEED_DEMO: lifecycle scenarios and portal categories added.');
  }

  console.log(`Seeded tenant ${tenant.slug} (${tenant.primaryDomain}).`);
  console.log('  admin / SEED_ADMIN_PASSWORD  — full administrative access');
  console.log('  jdoe  / SEED_USER_PASSWORD   — ordinary portal user');
});

/**
 * The SAML signing key the CRM tile needs.
 *
 * Outside the transaction above, because RSA-2048 generation plus a
 * self-signed certificate is well over a second and has no business inside
 * Prisma's 5000 ms interactive-transaction budget. Idempotent, so running the
 * seed again is a single read.
 *
 * The admin API establishes this key whenever a SAML configuration is written;
 * a seed writes one straight to the table, so it has to do the same thing by
 * hand. Without it the tile answers 409 `saml-no-key` at the first click, and
 * the message points at nothing an operator can act on from the portal.
 */
const masterKey = process.env.MASTER_KEY;
if (masterKey && Buffer.from(masterKey, 'base64').length === 32) {
  await ensureActiveKey(
    tenant.id,
    localMasterKeyProvider(Buffer.from(masterKey, 'base64')),
    'saml',
    { commonName: tenant.primaryDomain ?? 'localhost' },
  );
  console.log('  CRM tile is a SAML service provider; signing key established.');
} else {
  console.warn(
    'MASTER_KEY is not set to 32 base64 bytes, so no SAML signing key was created. ' +
      'The CRM tile will refuse with saml-no-key until one exists — set MASTER_KEY and seed again.',
  );
}

await prisma.$disconnect();
