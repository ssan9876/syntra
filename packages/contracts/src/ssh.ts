import { z } from 'zod';

/** An SSH application's certificate settings, as the console writes them. */
export const sshConfigRequest = z
  .object({
    principalTemplates: z.array(z.string().trim().min(1).max(128)).max(16),
    fixedPrincipals: z.array(z.string().trim().min(1).max(128)).max(16),
    maxLifetimeMinutes: z.number().int().min(5).max(1440),
    permitPty: z.boolean(),
    permitPortForwarding: z.boolean(),
    permitAgentForwarding: z.boolean(),
    permitX11Forwarding: z.boolean(),
    sourceAddresses: z.array(z.string().trim().min(1).max(64)).max(32),
    requireFreshFactor: z.boolean(),
  })
  .partial()
  .strict();
export type SshConfigRequest = z.input<typeof sshConfigRequest>;

export const sshConfigResponse = z.object({
  applicationId: z.string().uuid(),
  principalTemplates: z.array(z.string()),
  fixedPrincipals: z.array(z.string()),
  maxLifetimeMinutes: z.number().int(),
  permitPty: z.boolean(),
  permitPortForwarding: z.boolean(),
  permitAgentForwarding: z.boolean(),
  permitX11Forwarding: z.boolean(),
  sourceAddresses: z.array(z.string()),
  requireFreshFactor: z.boolean(),
  /** When the current server token was made, or null when there is none. */
  serverTokenCreatedAt: z.string().nullable(),
  /** The lines to add to `sshd_config` on this application's servers. */
  sshdConfig: z.array(z.string()),
  /** Where servers fetch the revoked keys and the CA keys, with the server token. */
  revokedKeysUrl: z.string(),
  caKeysUrl: z.string(),
});
export type SshConfigResponse = z.infer<typeof sshConfigResponse>;

/** Shown once. */
export const sshServerTokenResponse = z.object({ token: z.string(), createdAt: z.string() });
export type SshServerTokenResponse = z.infer<typeof sshServerTokenResponse>;

export const sshCaKeyView = z.object({
  kid: z.string(),
  status: z.enum(['active', 'outgoing']),
  publicKey: z.string(),
  createdAt: z.string(),
  /** For an outgoing key, when servers may stop trusting it. */
  trustedUntil: z.string().nullable(),
});
export type SshCaKeyView = z.infer<typeof sshCaKeyView>;

export const sshCaResponse = z.object({
  /** Empty until the first certificate is issued or the CA is created. */
  keys: z.array(sshCaKeyView),
  /** The contents of the `TrustedUserCAKeys` file. */
  trustedUserCaKeys: z.string(),
  sshdConfig: z.array(z.string()),
});
export type SshCaResponse = z.infer<typeof sshCaResponse>;

export const sshCaRotateRequest = z.object({ overlapDays: z.number().int().min(1).max(30).default(7) }).strict();
export type SshCaRotateRequest = z.input<typeof sshCaRotateRequest>;

export const sshCertificateView = z.object({
  id: z.string().uuid(),
  applicationId: z.string().uuid(),
  applicationName: z.string(),
  login: z.string(),
  /** Decimal, as `ssh-keygen -L` prints it. */
  serial: z.string(),
  keyId: z.string(),
  principals: z.array(z.string()),
  validAfter: z.string(),
  validBefore: z.string(),
  publicKeyType: z.string(),
  publicKeyFingerprint: z.string(),
  createdAt: z.string(),
  revokedAt: z.string().nullable(),
  revokedReason: z.enum(['revoked', 'user_inactive', 'access_ended', 'login_deleted']).nullable(),
});
export type SshCertificateView = z.infer<typeof sshCertificateView>;

export const sshCertificateListResponse = z.object({ certificates: z.array(sshCertificateView) });
export type SshCertificateListResponse = z.infer<typeof sshCertificateListResponse>;

/** The portal's request: a PUBLIC key, never a private one. */
export const sshCertificateRequest = z
  .object({
    applicationId: z.string().uuid(),
    publicKey: z.string().min(1).max(16384),
    /** Optional; capped by the application's maximum and the access's end. */
    lifetimeMinutes: z.number().int().min(1).max(1440).optional(),
  })
  .strict();
export type SshCertificateRequest = z.input<typeof sshCertificateRequest>;

export const sshCertificateIssued = sshCertificateView.extend({
  /** The one line of `id_ed25519-cert.pub`. */
  certificate: z.string(),
  /** Whether an access grant's end set `validBefore`. */
  limitedByAccessEnd: z.boolean(),
});
export type SshCertificateIssued = z.infer<typeof sshCertificateIssued>;

/** The portal page: the SSH applications the person may get a certificate for, and their live certificates. */
export const portalSshResponse = z.object({
  applications: z.array(
    z.object({
      id: z.string().uuid(),
      name: z.string(),
      maxLifetimeMinutes: z.number().int(),
      requireFreshFactor: z.boolean(),
      principals: z.array(z.string()),
    }),
  ),
  certificates: z.array(sshCertificateView),
});
export type PortalSshResponse = z.infer<typeof portalSshResponse>;
