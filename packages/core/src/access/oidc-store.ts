import { withTenant, type TenantClient } from '@syntra/db';

export interface StoredArtifact {
  payload: Record<string, unknown>;
  consumedAt: Date | null;
}

/**
 * The storage `oidc-provider` writes through.
 *
 * Every function takes a tenantId and opens its own `withTenant`, because
 * `packages/protocols` may not import `@syntra/db` (spec section 5's package
 * boundary) and because `oidc-provider` constructs its adapter with a model
 * name and nothing else — there is no request context to carry a transaction
 * through. Tenancy is closed over by the adapter factory instead.
 *
 * These calls are all single indexed statements. None of them does crypto or
 * network work, so opening a transaction per call is cheap and Global
 * Constraint 1 is not in play.
 */

/**
 * Lifts the columns the schema indexes out of the payload.
 *
 * oidc-provider hands the adapter one opaque payload and separately expects
 * `findByUid`, `findByUserCode` and `revokeByGrantId` to work. Rather than
 * scanning JSON, the three keys it looks things up by are promoted to
 * columns; the payload remains the authority and these are a copy.
 */
function indexed(payload: Record<string, unknown>) {
  const str = (value: unknown) => (typeof value === 'string' ? value : null);
  return {
    uid: str(payload.uid),
    userCode: str(payload.userCode),
    grantId: str(payload.grantId),
    accountId: str(payload.accountId),
  };
}

export async function artifactUpsert(
  tenantId: string,
  model: string,
  id: string,
  payload: Record<string, unknown>,
  expiresIn: number | undefined,
): Promise<void> {
  const expiresAt =
    expiresIn === undefined ? null : new Date(Date.now() + expiresIn * 1000);
  await withTenant(tenantId, async (tx) => {
    await tx.oidcArtifact.upsert({
      where: { tenantId_model_artifactId: { tenantId, model, artifactId: id } },
      create: { tenantId, model, artifactId: id, payload: payload as never, expiresAt, ...indexed(payload) },
      update: { payload: payload as never, expiresAt, ...indexed(payload) },
    });
  });
}

export async function artifactFind(
  tenantId: string,
  model: string,
  id: string,
): Promise<StoredArtifact | null> {
  return withTenant(tenantId, async (tx) => {
    const row = await tx.oidcArtifact.findFirst({ where: { model, artifactId: id } });
    if (!row) return null;
    // Expiry is enforced on read as well as by lifecycle retention, which
    // deletes expired rows nightly, so a token not yet deleted is still dead.
    if (row.expiresAt && row.expiresAt.getTime() <= Date.now()) return null;
    return { payload: row.payload as Record<string, unknown>, consumedAt: row.consumedAt };
  });
}

/**
 * Whether an artifact is still stored but past its expiry.
 *
 * `artifactFind` answers null for an expired row, which is right for every
 * token: expired and unknown are the same refusal. A device code is the one
 * artifact where the protocol tells them apart: RFC 8628 section 3.5 has
 * `expired_token` so a device can say "start again" and not "something is
 * wrong". True from expiry until retention deletes the row.
 */
export async function artifactExpired(
  tenantId: string,
  model: string,
  id: string,
): Promise<boolean> {
  return withTenant(tenantId, async (tx) => {
    const row = await tx.oidcArtifact.findFirst({
      where: { model, artifactId: id },
      select: { expiresAt: true },
    });
    return row?.expiresAt != null && row.expiresAt.getTime() <= Date.now();
  });
}

const findBy = (column: 'uid' | 'userCode') =>
  async function find(
    tenantId: string,
    model: string,
    value: string,
  ): Promise<StoredArtifact | null> {
    return withTenant(tenantId, async (tx) => {
      const row = await tx.oidcArtifact.findFirst({
        where: { model, [column]: value } as never,
      });
      if (!row) return null;
      if (row.expiresAt && row.expiresAt.getTime() <= Date.now()) return null;
      return { payload: row.payload as Record<string, unknown>, consumedAt: row.consumedAt };
    });
  };

export const artifactFindByUid = findBy('uid');
export const artifactFindByUserCode = findBy('userCode');

/**
 * Marks an artifact consumed without deleting it.
 *
 * oidc-provider reads `consumed` off the payload and refuses a second
 * exchange itself. Deleting the row instead would turn a replayed
 * authorization code into an unknown code — the same 400 either way, but with
 * no record that a replay happened, and code replay is the signal that a
 * redirect leaked.
 */
export async function artifactConsume(
  tenantId: string,
  model: string,
  id: string,
): Promise<void> {
  const now = new Date();
  await withTenant(tenantId, async (tx) => {
    const row = await tx.oidcArtifact.findFirst({ where: { model, artifactId: id } });
    if (!row) return;
    const payload = { ...(row.payload as Record<string, unknown>), consumed: Math.floor(now.getTime() / 1000) };
    await tx.oidcArtifact.update({
      where: { id: row.id },
      data: { consumedAt: now, payload: payload as never },
    });
  });
}

export async function artifactDestroy(
  tenantId: string,
  model: string,
  id: string,
): Promise<void> {
  await withTenant(tenantId, async (tx) => {
    await tx.oidcArtifact.deleteMany({ where: { model, artifactId: id } });
  });
}

/**
 * Every artifact of one grant, gone at once. This is what makes a revoked
 * consent actually revoke the access and refresh tokens issued under it.
 */
export async function artifactRevokeByGrantId(
  tenantId: string,
  grantId: string,
): Promise<void> {
  await withTenant(tenantId, async (tx) => {
    await tx.oidcArtifact.deleteMany({ where: { grantId } });
  });
}

/**
 * Every artifact belonging to one account, gone at once.
 *
 * This is what makes spec section 9.4 point 4 true — "completing a reset
 * revokes every existing session and refresh token for that user" — for the
 * refresh tokens that actually exist. Access I's `RefreshToken` table is
 * empty; the tokens an OIDC relying party holds live here, and until this
 * existed a password reset revoked the sessions and left a fourteen-day
 * rotating refresh token in the attacker's hands with no way to cut it short.
 *
 * Takes a transaction rather than opening its own, unlike everything else in
 * this file, because its callers already hold one: a reset that changed the
 * password and then failed to revoke would be worse than either half alone,
 * so the two belong in the same transaction, and `withTenant` is
 * `prisma.$transaction` and does not nest.
 *
 * Deletes rather than marks. `oidc-provider` reads its own artifacts back
 * through `artifactFind`, so a row is either there or the token does not
 * exist; there is no revoked state for it to honour. Grants go with the rest —
 * a grant that survived would let a still-live authorization code mint new
 * tokens against the old password.
 */
export async function revokeArtifactsForUser(
  tx: TenantClient,
  userId: string,
): Promise<number> {
  const result = await tx.oidcArtifact.deleteMany({ where: { accountId: userId } });
  return result.count;
}
