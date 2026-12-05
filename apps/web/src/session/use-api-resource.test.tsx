import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState, type ReactNode } from 'react';
import { LocaleProvider } from '../i18n/LocaleProvider.js';
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom';
import { Field } from '@syntra/ui';
import { useApiResource } from './use-api-resource.js';
import { KeyedByParams } from '../components/KeyedByParams.js';
import { RecordPanel } from '../pages/admin/RecordPanel.js';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  }) as never;

afterEach(() => vi.restoreAllMocks());

const headersOf = (call: unknown[]) => new Headers((call[1] as RequestInit).headers);

describe('useApiResource', () => {
  it('marks a background reload, and only that one', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(() => Promise.resolve(json({ n: 1 })));
    const { result } = renderHook(() => useApiResource<{ n: number }>('/api/admin/thing'));
    await waitFor(() => expect(result.current.data).toEqual({ n: 1 }));

    act(() => result.current.reloadInBackground());
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    act(() => result.current.reload());
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));

    expect(headersOf(fetch.mock.calls[0]!).get('x-syntra-background')).toBeNull();
    expect(headersOf(fetch.mock.calls[1]!).get('x-syntra-background')).toBe('1');
    expect(headersOf(fetch.mock.calls[2]!).get('x-syntra-background')).toBeNull();
  });

  it('drops the previous record the moment the path names another one', async () => {
    let answerB: (value: Response) => void = () => {};
    vi.spyOn(globalThis, 'fetch').mockImplementation(((input: RequestInfo | URL) => {
      if (String(input).endsWith('/a')) return Promise.resolve(json({ name: 'Unit A' }));
      return new Promise<Response>((resolve) => (answerB = resolve));
    }) as typeof fetch);

    const { result, rerender } = renderHook(({ path }) => useApiResource<{ name: string }>(path), {
      initialProps: { path: '/api/admin/org-units/a' },
    });
    await waitFor(() => expect(result.current.data).toEqual({ name: 'Unit A' }));

    rerender({ path: '/api/admin/org-units/b' });
    // Same render as the path change: no frame where B's page holds A's data.
    expect(result.current.data).toBeNull();
    expect(result.current.loading).toBe(true);

    await act(async () => answerB(json({ name: 'Unit B' })));
    await waitFor(() => expect(result.current.data).toEqual({ name: 'Unit B' }));
  });

  it('keeps the rows on screen while the same path reloads', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation((() =>
      Promise.resolve(json({ name: 'Unit A' }))) as typeof fetch);
    const { result } = renderHook(() => useApiResource<{ name: string }>('/api/admin/org-units/a'));
    await waitFor(() => expect(result.current.data).not.toBeNull());
    act(() => result.current.reload());
    expect(result.current.data).toEqual({ name: 'Unit A' });
  });

  it('says a refusal in the reader’s language, and keeps the server’s own detail', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(((input: RequestInfo | URL) =>
      Promise.resolve(
        String(input).endsWith('/plain')
          ? json({ type: 'about:blank', title: 'Forbidden', status: 403 }, 403)
          : json({ type: 'about:blank', title: 'Forbidden', status: 403, detail: 'Not linked to a person.' }, 403),
      )) as typeof fetch);
    const wrapper = ({ children }: { children: ReactNode }) => (
      <LocaleProvider initial="de">{children}</LocaleProvider>
    );
    const plain = renderHook(() => useApiResource('/api/x/plain'), { wrapper });
    await waitFor(() =>
      expect(plain.result.current.error).toBe('Sie haben keine Berechtigung, dies anzuzeigen.'),
    );
    const detailed = renderHook(() => useApiResource('/api/x/detailed'), { wrapper });
    await waitFor(() => expect(detailed.result.current.error).toBe('Not linked to a person.'));
  });
});

describe('RecordPanel', () => {
  it('reseeds its values when it is pointed at another record', async () => {
    const props = {
      title: 'Edit',
      submitLabel: 'Save',
      method: 'PATCH' as const,
      onCancel: () => {},
      onCreated: () => {},
      build: (v: Record<string, string>) => v,
      fields: (v: Record<string, string>, set: (k: string, x: string) => void) => (
        <Field label="Name" value={v.name ?? ''} onChange={(x) => set('name', x)} />
      ),
    };
    const { rerender } = render(
      <RecordPanel {...props} path="/api/admin/org-units/a" initial={{ name: 'Finance' }} />,
    );
    await userEvent.type(screen.getByLabelText('Name'), ' typed');
    rerender(<RecordPanel {...props} path="/api/admin/org-units/b" initial={{ name: 'Payroll' }} />);
    expect(screen.getByLabelText('Name')).toHaveValue('Payroll');
  });
});

describe('KeyedByParams', () => {
  function Counter() {
    const [count, setCount] = useState(0);
    return (
      <>
        <button type="button" onClick={() => setCount((c) => c + 1)}>
          Count {count}
        </button>
        <Link to="/units/2">Next unit</Link>
      </>
    );
  }

  it('gives each record a fresh page', async () => {
    render(
      <MemoryRouter initialEntries={['/units/1']}>
        <Routes>
          <Route
            path="/units/:id"
            element={
              <KeyedByParams>
                <Counter />
              </KeyedByParams>
            }
          />
        </Routes>
      </MemoryRouter>,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Count 0' }));
    expect(screen.getByRole('button', { name: 'Count 1' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('link', { name: 'Next unit' }));
    expect(screen.getByRole('button', { name: 'Count 0' })).toBeInTheDocument();
  });
});
