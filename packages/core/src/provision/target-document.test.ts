import { describe, expect, it } from 'vitest';
import { ZodError } from 'zod';
import { googleWorkspaceDocument } from '@syntra/connectors';
import { assertSavableTargetConfig } from './target-document.js';

const withSubject = (subject: unknown) => ({
  document: { ...googleWorkspaceDocument, auth: { ...googleWorkspaceDocument.auth, subject } },
});

const issues = (config: Record<string, unknown>) => {
  try {
    assertSavableTargetConfig('httpJson', config);
    return [];
  } catch (cause) {
    if (!(cause instanceof ZodError)) throw cause;
    return cause.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message }));
  }
};

describe('assertSavableTargetConfig', () => {
  it.each(['{adminEmail}', 'admin', 'admin@', ' ', 'admin @acme.test'])(
    'refuses a Google service account acting as %j',
    (subject) => {
      expect(issues(withSubject(subject))).toEqual([
        { path: 'config.document.auth.subject', message: 'Admin to impersonate must be an email address.' },
      ]);
    },
  );

  it('refuses the shipped Google Workspace document unedited', () => {
    expect(issues({ document: googleWorkspaceDocument })).toHaveLength(1);
  });

  it('saves a Google service account acting as an admin', () => {
    expect(issues(withSubject('admin@acme.test'))).toEqual([]);
  });

  it('leaves other sign-in types and target types alone', () => {
    expect(issues({ document: { ...googleWorkspaceDocument, auth: { type: 'bearer' } } })).toEqual([]);
    expect(() => assertSavableTargetConfig('scim2', { baseUrl: 'https://scim.acme.test' })).not.toThrow();
  });
});
