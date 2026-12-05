/**
 * CI only: an LDAP application in the seeded tenant, for the real-client
 * check in .github/workflows/ci.yml. Run after `pnpm seed`:
 *
 *   node --env-file-if-exists=../../.env --import tsx src/ldap/ci-seed.ts > ldap.env
 *
 * Writes `KEY=value` lines for scripts/ci-ldap-clients.sh: the base DN, a
 * person's bind DN and app password, and a service account's.
 */
import { prisma, withTenant } from '@syntra/db';
import {
  addMember,
  assignApplication,
  createAppPassword,
  createApplication,
  createGroup,
  createUser,
  DEFAULT_LDAP_ATTRIBUTE_MAPPING,
  prepareAppPassword,
  upsertLdapConfig,
} from '@syntra/core';

const BASE_DN = 'dc=acme,dc=syntra';

const tenant = await prisma.tenant.findFirstOrThrow({ where: { slug: 'acme' } });

// Its own people, group and service account, so the browser suite that runs
// in the same job can change the seeded ones without changing this check.
const ids = await withTenant(tenant.id, async (tx) => {
  const app = await createApplication(tx, { name: 'CI LDAP', slug: 'ci-ldap', type: 'ldap', visibility: 'hidden' });
  await upsertLdapConfig(tx, app.id, { baseDn: BASE_DN, baseDnNormalized: BASE_DN, attributeMapping: DEFAULT_LDAP_ATTRIBUTE_MAPPING });
  const ada = await createUser(tx, { login: 'ldap-ada', email: 'ldap-ada@acme.localhost', displayName: 'Ada Lovelace' });
  const bob = await createUser(tx, { login: 'ldap-bob', email: 'ldap-bob@acme.localhost', displayName: 'Bob Byron' });
  const svc = await createUser(tx, { login: 'svc-ldap', email: 'svc-ldap@acme.localhost', displayName: 'LDAP reader', kind: 'service' });
  const group = await createGroup(tx, 'LDAP readers', 'For the CI LDAP client check');
  await addMember(tx, group.id, ada.id);
  await assignApplication(tx, app.id, { type: 'group', id: group.id });
  await assignApplication(tx, app.id, { type: 'user', id: bob.id });
  return { appId: app.id, ada: ada.id, svc: svc.id };
});

async function appPassword(userId: string): Promise<string> {
  const { password, publicId, hash } = await prepareAppPassword();
  await withTenant(tenant.id, (tx) =>
    createAppPassword(tx, { userId, applicationId: ids.appId, name: 'CI', publicId, hash, expiresAt: null, createdBy: null }),
  );
  return password;
}

const lines = {
  LDAP_BASE_DN: BASE_DN,
  LDAP_PERSON_DN: `uid=ldap-ada,ou=people,${BASE_DN}`,
  LDAP_PERSON_PASSWORD: await appPassword(ids.ada),
  LDAP_SERVICE_DN: `uid=svc-ldap,ou=services,${BASE_DN}`,
  LDAP_SERVICE_PASSWORD: await appPassword(ids.svc),
};
for (const [key, value] of Object.entries(lines)) process.stdout.write(`${key}=${value}\n`);
await prisma.$disconnect();
