import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { PersonSourceDetailPage } from './PersonSourceDetailPage.js';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const savedSource = (over: Record<string, unknown> = {}) => ({
  id: 's1',
  name: 'HR nightly',
  feedMode: 'snapshot',
  schedule: '0 2 * * *',
  autoApply: false,
  enabled: true,
  config: {
    host: 'hr.example.test',
    port: 22,
    username: 'syntra',
    remotePath: '/export/people.csv',
  },
  ...over,
});

interface Routes {
  documents?: unknown[];
  /** Answers the next PATCH or POST of a source with this problem. */
  saveProblem?: Record<string, unknown>;
  source?: Record<string, unknown>;
  test?: unknown;
  rules?: unknown[];
}

function mockFetch(routes: Routes = {}) {
  const calls: { url: string; init: RequestInit }[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = String(input);
    const request = (init ?? {}) as RequestInit;
    calls.push({ url, init: request });

    if (url.includes('/source-documents')) {
      return Promise.resolve(json({ documents: routes.documents ?? [] }));
    }
    if (routes.saveProblem && (request.method === 'PATCH' || request.method === 'POST')) {
      return Promise.resolve(
        new Response(JSON.stringify(routes.saveProblem), {
          status: 400,
          headers: { 'content-type': 'application/problem+json' },
        }),
      );
    }
    if (request.method === 'POST' && url.includes('/test')) {
      return Promise.resolve(json(routes.test ?? { ok: true, message: 'read 2 rows' }));
    }
    if (request.method === 'POST' && url.includes('/host-key')) {
      return Promise.resolve(json(savedSource()));
    }
    if (request.method === 'POST') return Promise.resolve(json({ id: 's1' }));
    if (request.method === 'PATCH') return Promise.resolve(json(savedSource()));
    if (request.method === 'PUT') return Promise.resolve(json({ rules: [] }));

    if (url.includes('/mapping-defaults')) {
      return Promise.resolve(
        json({
          assignableFields: {
            person: ['givenName', 'familyName', 'nameConvention'],
            contract: ['externalId', 'startDate', 'department'],
          },
        }),
      );
    }
    if (url.includes('/mappings')) {
      return Promise.resolve(json({ rules: routes.rules ?? [] }));
    }
    if (url.includes('/person-sources/')) {
      return Promise.resolve(json(routes.source ?? savedSource()));
    }
    return Promise.resolve(json({}));
  });
  return calls;
}

const renderNew = () =>
  render(
    <MemoryRouter initialEntries={['/admin/person-sources/new']}>
      <Routes>
        <Route path="/admin/person-sources/new" element={<PersonSourceDetailPage />} />
      </Routes>
    </MemoryRouter>,
  );

const renderEdit = () =>
  render(
    <MemoryRouter initialEntries={['/admin/person-sources/s1']}>
      <Routes>
        <Route path="/admin/person-sources/:id" element={<PersonSourceDetailPage />} />
      </Routes>
    </MemoryRouter>,
  );

const bodyOf = (call: { init: RequestInit }) =>
  JSON.parse(String(call.init.body)) as Record<string, never>;

beforeEach(() => vi.restoreAllMocks());

describe('choosing what the file contains', () => {
  /**
   * The most dangerous field in the product. Reading a delta file as a
   * snapshot departs everyone who did not change yesterday, and a preselected
   * default is how that happens without anybody choosing it.
   */
  it('preselects neither mode', () => {
    mockFetch();
    renderNew();
    expect(screen.getByRole('radio', { name: /everyone currently employed/i })).not.toBeChecked();
    expect(screen.getByRole('radio', { name: /only what changed/i })).not.toBeChecked();
  });

  it('will not save until one is chosen', async () => {
    mockFetch();
    renderNew();
    expect(screen.getByRole('button', { name: /create source/i })).toBeDisabled();

    await userEvent.click(screen.getByRole('radio', { name: /everyone currently employed/i }));
    expect(screen.getByRole('button', { name: /create source/i })).toBeEnabled();
  });

  /**
   * The label says what the file IS, because that is what the administrator
   * knows. The line beneath says what Syntra will do about it, which is what
   * they have to decide.
   */
  it('warns about leavers only while a snapshot is chosen', async () => {
    mockFetch();
    renderNew();

    await userEvent.click(screen.getByRole('radio', { name: /everyone currently employed/i }));
    expect(screen.getByText(/missing from the file are treated as leavers/i)).toBeVisible();

    await userEvent.click(screen.getByRole('radio', { name: /only what changed/i }));
    expect(screen.queryByText(/treated as leavers/i)).toBeNull();
  });

  it('sends the chosen mode when creating', async () => {
    const calls = mockFetch();
    renderNew();

    await userEvent.type(screen.getByLabelText('Name'), 'HR nightly');
    await userEvent.type(screen.getByLabelText('Host'), 'hr.example.test');
    await userEvent.type(screen.getByLabelText('Username'), 'syntra');
    await userEvent.type(screen.getByLabelText('Remote path'), '/export/people.csv');
    await userEvent.type(screen.getByLabelText(/password or private key/i), 'hunter2');
    await userEvent.click(screen.getByRole('radio', { name: /only what changed/i }));
    await userEvent.click(screen.getByRole('button', { name: /create source/i }));

    await waitFor(() => {
      const post = calls.find((c) => c.init.method === 'POST');
      expect(post).toBeDefined();
      expect(bodyOf(post!).feedMode).toBe('delta');
    });
  });
});

describe('saving a source that already exists', () => {
  /**
   * `sftpDelimitedConfigSchema` is a whole object with defaults, so a save
   * that sends only the fields this form shows resets every field it does
   * not: delimiter, quote character, encoding, header row, and both ceilings.
   * A tab-separated feed would silently become comma-separated and every row
   * after that would fail to map.
   */
  it('keeps config the form never showed', async () => {
    const calls = mockFetch({
      source: savedSource({
        config: {
          host: 'hr.example.test',
          port: 22,
          username: 'syntra',
          remotePath: '/export/people.tsv',
          delimiter: '\t',
          hasHeaderRow: false,
          maxRows: 5000,
        },
      }),
    });
    renderEdit();
    await screen.findByDisplayValue('HR nightly');

    await userEvent.click(screen.getByRole('button', { name: /save source/i }));

    await waitFor(() => {
      const patch = calls.find((c) => c.init.method === 'PATCH');
      expect(patch).toBeDefined();
      const sent = bodyOf(patch!) as unknown as { config: Record<string, unknown> };
      expect(sent.config.delimiter).toBe('\t');
      expect(sent.config.hasHeaderRow).toBe(false);
      expect(sent.config.maxRows).toBe(5000);
    });
  });

  it('still sends the fields the form does show', async () => {
    const calls = mockFetch();
    renderEdit();
    await screen.findByDisplayValue('HR nightly');

    await userEvent.clear(screen.getByLabelText('Host'));
    await userEvent.type(screen.getByLabelText('Host'), 'hr2.example.test');
    await userEvent.click(screen.getByRole('button', { name: /save source/i }));

    await waitFor(() => {
      const patch = calls.find((c) => c.init.method === 'PATCH');
      const sent = bodyOf(patch!) as unknown as { config: Record<string, unknown> };
      expect(sent.config.host).toBe('hr2.example.test');
    });
  });
});

describe('the host key', () => {
  /**
   * There is no field to type a fingerprint into. Nobody has one to hand, and
   * a field that can be typed into is a field the wrong thing can be pasted
   * into: testing is how a key is obtained.
   */
  it('offers no fingerprint field', async () => {
    mockFetch();
    renderEdit();
    await screen.findByDisplayValue('HR nightly');
    expect(screen.queryByLabelText(/fingerprint/i)).toBeNull();
  });

  it('accepts the key the test showed', async () => {
    const calls = mockFetch({
      test: {
        ok: false,
        message: 'connected, but this server’s host key is not pinned yet',
        columns: ['employeeId'],
        hostKey: { fingerprint: 'SHA256:abc', status: 'unknown' },
      },
    });
    renderEdit();
    await screen.findByDisplayValue('HR nightly');

    await userEvent.click(screen.getByRole('button', { name: /test connection/i }));
    expect(await screen.findByText('SHA256:abc')).toBeVisible();

    await userEvent.click(screen.getByRole('button', { name: /accept this key/i }));
    await waitFor(() => {
      const accept = calls.find((c) => c.url.includes('/host-key'));
      expect(accept).toBeDefined();
      expect(bodyOf(accept!).fingerprint).toBe('SHA256:abc');
    });
  });

  /**
   * A changed key gets no accept action at all. It is a rebuilt server or an
   * interception, and only one of those is safe to click through.
   */
  it('offers no accept action when the key mismatches', async () => {
    mockFetch({
      test: {
        ok: false,
        message: 'the server presented a different host key',
        hostKey: { fingerprint: 'SHA256:zzz', status: 'mismatch' },
      },
    });
    renderEdit();
    await screen.findByDisplayValue('HR nightly');

    await userEvent.click(screen.getByRole('button', { name: /test connection/i }));
    expect(await screen.findByText(/being intercepted/i)).toBeVisible();
    expect(screen.queryByRole('button', { name: /accept this key/i })).toBeNull();
  });
});

describe('mapping', () => {
  /**
   * Mapping is choosing from columns that exist, not typing names that might.
   */
  it('offers the columns the test read, and nothing else', async () => {
    mockFetch({
      test: {
        ok: true,
        message: 'read 2 rows',
        columns: ['employeeId', 'firstName'],
        hostKey: { fingerprint: 'SHA256:abc', status: 'matched' },
      },
    });
    renderEdit();
    await screen.findByDisplayValue('HR nightly');
    await userEvent.click(screen.getByRole('button', { name: /test connection/i }));

    const select = await screen.findByLabelText(/column for given name/i);
    expect(within(select).getAllByRole('option').map((o) => o.textContent)).toEqual([
      '—',
      'employeeId',
      'firstName',
    ]);
  });

  /**
   * The field list comes from the server, not from this file. A field the
   * server allows but the screen omits is one nobody can map -- which had
   * already happened to `nameConvention`, `sequence` and `isPrimary`.
   */
  it('offers every field the server says is writable', async () => {
    mockFetch({
      test: {
        ok: true,
        message: 'read 2 rows',
        columns: ['employeeId'],
        hostKey: { fingerprint: 'SHA256:abc', status: 'matched' },
      },
    });
    renderEdit();
    await screen.findByDisplayValue('HR nightly');
    await userEvent.click(screen.getByRole('button', { name: /test connection/i }));

    // Person fields the stub allow-list names, including the one the old
    // hardcoded list forgot.
    expect(await screen.findByLabelText(/column for name convention/i)).toBeVisible();
    // And the anchor, which is deliberately not in that list.
    expect(screen.getByLabelText(/column for employee id/i)).toBeVisible();
  });

  /**
   * Matching contracts by position rewrites two of them into each other when
   * the file's order changes, so the warning names that consequence.
   */
  it('warns when no contract id column is mapped', async () => {
    mockFetch({
      test: {
        ok: true,
        message: 'read 2 rows',
        columns: ['employeeId'],
        hostKey: { fingerprint: 'SHA256:abc', status: 'matched' },
      },
    });
    renderEdit();
    await screen.findByDisplayValue('HR nightly');
    await userEvent.click(screen.getByRole('button', { name: /test connection/i }));

    expect(
      await screen.findByText(/contracts are matched by position/i),
    ).toBeVisible();
  });
});

describe('a test result beside a draft that has moved on', () => {
  it('labels the test and the columns out of date when the connection changes', async () => {
    mockFetch({
      test: {
        ok: true,
        message: 'read 2 rows',
        columns: ['employeeId'],
        hostKey: { fingerprint: 'SHA256:abc', status: 'matched' },
      },
    });
    renderEdit();
    await screen.findByDisplayValue('HR nightly');
    await userEvent.click(screen.getByRole('button', { name: /test connection/i }));
    await screen.findByLabelText(/column for employee id/i);
    expect(screen.queryByText(/out of date/i)).toBeNull();

    // The schedule is not part of what the test read.
    await userEvent.type(screen.getByLabelText('Schedule'), ' ');
    expect(screen.queryByText(/out of date/i)).toBeNull();

    await userEvent.type(screen.getByLabelText('Remote path'), '.old');
    expect(screen.getByText('Out of date — run again')).toBeVisible();
    expect(screen.getByText('Columns out of date — test again')).toBeVisible();
    expect(screen.getByText('Test result is out of date')).toBeVisible();
    expect(screen.getByText('Unsaved changes')).toBeVisible();
  });
});

describe('an HR source read over an HTTP API', () => {
  const bamboo = {
    name: 'BambooHR',
    version: 1,
    notes: 'Not run against BambooHR.',
    baseUrl: 'https://{companyDomain}.bamboohr.com/api/v1',
    auth: { type: 'basic', credentialAs: 'username' },
    people: { list: { method: 'POST', path: '/reports/custom' }, columns: { employeeId: 'id' } },
  };
  const personio = {
    name: 'Personio',
    version: 1,
    baseUrl: 'https://api.personio.de/v1',
    auth: { type: 'oauth2', tokenUrl: 'https://api.personio.de/v2/auth/token', clientId: '{clientId}' },
    people: { list: { path: '/company/employees' }, columns: { employeeId: 'attributes.id.value' } },
  };
  const documents = [
    { key: 'bamboohr', name: 'BambooHR', document: bamboo },
    { key: 'personio', name: 'Personio', document: personio },
  ];
  const httpSource = (document: Record<string, unknown> = personio) =>
    savedSource({ name: 'Personio', type: 'httpJson', config: { document, maxRecords: 200_000 } });

  const chooseHttp = async () => {
    await userEvent.selectOptions(screen.getByLabelText('Source type'), 'HTTP API');
  };

  it('offers the SFTP fields until HTTP API is chosen', async () => {
    mockFetch({ documents });
    renderNew();
    expect(screen.getByLabelText('Host')).toBeVisible();
    expect(screen.queryByLabelText('Source document')).toBeNull();

    await chooseHttp();
    expect(screen.queryByLabelText('Host')).toBeNull();
    expect(screen.getByLabelText('Base URL')).toHaveValue('https://');
    expect(screen.getByLabelText('Source document')).toBeVisible();
  });

  it('starts from a shipped document and creates the source with it', async () => {
    const calls = mockFetch({ documents });
    renderNew();
    await chooseHttp();
    await userEvent.selectOptions(await screen.findByLabelText('Start from'), 'BambooHR');
    expect(screen.getByText('Not run against BambooHR.')).toBeVisible();

    await userEvent.type(screen.getByLabelText('Name'), 'BambooHR');
    await userEvent.clear(screen.getByLabelText('Base URL'));
    await userEvent.type(screen.getByLabelText('Base URL'), 'https://acme.bamboohr.com/api/v1');
    await userEvent.type(screen.getByLabelText(/api key, token or client secret/i), 'bamboo-key');
    await userEvent.click(screen.getByRole('radio', { name: /everyone currently employed/i }));
    expect(screen.getByText('People missing from the response are treated as leavers.')).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: /create source/i }));

    await waitFor(() => {
      const post = calls.find((c) => c.init.method === 'POST' && c.url.endsWith('/person-sources'));
      expect(post).toBeDefined();
      const sent = bodyOf(post!) as unknown as Record<string, unknown>;
      expect(sent).toMatchObject({
        name: 'BambooHR',
        type: 'httpJson',
        feedMode: 'snapshot',
        credential: 'bamboo-key',
        config: { document: { ...bamboo, baseUrl: 'https://acme.bamboohr.com/api/v1' } },
      });
      // The credential is its own field, never part of the document.
      expect(JSON.stringify(sent.config)).not.toContain('bamboo-key');
    });
  });

  it('edits the client ID in the document for an OAuth source', async () => {
    mockFetch({ documents });
    renderNew();
    await chooseHttp();
    await userEvent.selectOptions(await screen.findByLabelText('Start from'), 'Personio');

    await userEvent.clear(screen.getByLabelText('Client ID'));
    await userEvent.type(screen.getByLabelText('Client ID'), 'papi-123');
    const text = (screen.getByLabelText('Source document') as HTMLTextAreaElement).value;
    expect(JSON.parse(text).auth.clientId).toBe('papi-123');
  });

  it('does not save a document that is not JSON', async () => {
    const calls = mockFetch({ documents });
    renderNew();
    await chooseHttp();
    await userEvent.type(screen.getByLabelText('Source document'), 'oops');
    expect(screen.getByText('Source document is not valid JSON.')).toBeVisible();

    await userEvent.click(screen.getByRole('radio', { name: /only what changed/i }));
    await userEvent.click(screen.getByRole('button', { name: /create source/i }));
    expect(calls.find((c) => c.init.method === 'POST' && c.url.endsWith('/person-sources'))).toBeUndefined();
  });

  it('loads a saved source, keeps its type, and sends no credential unless one is typed', async () => {
    const calls = mockFetch({ source: httpSource() });
    renderEdit();
    await screen.findByDisplayValue('Personio');
    expect(screen.queryByLabelText('Source type')).toBeNull();
    expect(screen.queryByLabelText('Host')).toBeNull();
    expect(screen.getByLabelText('Base URL')).toHaveValue('https://api.personio.de/v1');
    // Nothing the server returned is a credential, and the field starts empty.
    expect(screen.getByLabelText('Replace credential')).toHaveValue('');

    await userEvent.click(screen.getByRole('button', { name: /save source/i }));
    await waitFor(() => {
      const patch = calls.find((c) => c.init.method === 'PATCH');
      expect(patch).toBeDefined();
      const sent = bodyOf(patch!) as unknown as Record<string, unknown>;
      expect(sent.credential).toBeUndefined();
      expect(sent.config).toEqual({ document: personio, maxRecords: 200_000 });
    });
  });

  it('shows what the server found wrong in the document, with its path', async () => {
    mockFetch({
      source: httpSource(),
      saveProblem: {
        type: 'https://syntra.dev/problems/bad-request',
        title: 'Bad Request',
        status: 400,
        errors: [{ path: 'document.people.list.path', message: 'A path may not contain ".."' }],
      },
    });
    renderEdit();
    await screen.findByDisplayValue('Personio');
    await userEvent.click(screen.getByRole('button', { name: /save source/i }));
    expect((await screen.findAllByText(/people\.list\.path: A path may not contain "\.\."/)).length).toBeGreaterThan(0);
  });

  it('shows a refused base URL on the Base URL field', async () => {
    mockFetch({
      source: httpSource(),
      saveProblem: {
        type: 'https://syntra.dev/problems/bad-request',
        title: 'Bad Request',
        status: 400,
        errors: [{ path: 'document.baseUrl', message: 'Use an https:// URL.' }],
      },
    });
    renderEdit();
    await screen.findByDisplayValue('Personio');
    await userEvent.click(screen.getByRole('button', { name: /save source/i }));
    await waitFor(() => expect(screen.getByLabelText('Base URL')).toBeInvalid());
    expect(screen.getByLabelText('Source document')).toBeValid();
  });

  it('asks for the credential again when the server wants it', async () => {
    mockFetch({
      source: httpSource(),
      saveProblem: {
        type: 'https://syntra.dev/problems/credential-required',
        title: 'Credential required',
        status: 400,
        errors: [{ path: 'credential', message: 'Base URL or authentication changed. Enter the credential again.' }],
      },
    });
    renderEdit();
    await screen.findByDisplayValue('Personio');
    await userEvent.click(screen.getByRole('button', { name: /save source/i }));
    await waitFor(() => expect(screen.getByLabelText('Replace credential')).toBeInvalid());
  });

  it('tests the saved source and offers its columns, with no host key', async () => {
    mockFetch({
      source: httpSource(),
      test: { ok: true, message: 'Read 2 records.', columns: ['employeeId', 'hireDate'], recordsSampled: 2 },
    });
    renderEdit();
    await screen.findByDisplayValue('Personio');
    await userEvent.click(screen.getByRole('button', { name: /test connection/i }));

    expect(await screen.findByText('Read 2 records.')).toBeVisible();
    expect(screen.getByLabelText(/column for employee id/i)).toBeVisible();
    expect(screen.queryByText(/host key/i)).toBeNull();

    // The document is what the test read: editing it makes the result stale.
    await userEvent.type(screen.getByLabelText('Base URL'), '/x');
    expect(screen.getByText('Columns out of date — test again')).toBeVisible();
  });
});
