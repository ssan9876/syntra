import { z } from 'zod';

/**
 * Windows sign-in (Kerberos) settings. The realm is stored upper case; the
 * service principal without the realm, `HTTP/<the host people type>`.
 */
export const kerberosSettingsRequest = z
  .object({
    enabled: z.boolean(),
    realm: z.string().trim().min(1).max(255),
    servicePrincipal: z.string().trim().min(1).max(255),
    directorySourceId: z.string().uuid().nullable(),
    matchBy: z.enum(['samAccountName', 'userPrincipalName']),
  })
  .strict();
export type KerberosSettingsRequest = z.input<typeof kerberosSettingsRequest>;

/** A keytab file, base64. 64 KiB decoded at most. */
export const kerberosKeytabRequest = z
  .object({
    keytab: z
      .string()
      .min(4)
      .max(Math.ceil((64 * 1024 * 4) / 3) + 4)
      .regex(/^[A-Za-z0-9+/]+={0,2}$/, { message: 'Keytab must be base64' }),
  })
  .strict();
export type KerberosKeytabRequest = z.input<typeof kerberosKeytabRequest>;

export interface KerberosKeySummary {
  principal: string;
  realm: string;
  kvno: number;
  /** aes256-cts-hmac-sha1-96 or aes128-cts-hmac-sha1-96. */
  etype: string;
  /** Whether the key is for the configured principal and realm. */
  matches: boolean;
}

export interface KerberosSettingsResponse {
  enabled: boolean;
  realm: string;
  servicePrincipal: string;
  directorySourceId: string | null;
  matchBy: 'samAccountName' | 'userPrincipalName';
  keys: KerberosKeySummary[];
  keytabUploadedAt: string | null;
  /** Entries the last upload left out (RC4, DES), by enctype name. Only on upload. */
  skipped?: Array<{ principal: string; realm: string; kvno: number; etype: string }>;
}
