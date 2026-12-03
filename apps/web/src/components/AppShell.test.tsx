import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import { AppShell } from './AppShell.js';
import { PageHeader } from '../pages/admin/PageHeader.js';
import { BrandProvider } from '../branding/BrandProvider.js';

let session: Record<string, unknown> | null = null;
const logout = vi.fn<() => Promise<void>>();
vi.mock('../session/SessionProvider.js', () => ({
  useSession: () => ({ session, logout }),
}));

beforeEach(() => {
  vi.restoreAllMocks();
  logout.mockReset();
  session = { displayName: 'Ada Lovelace', scope: 'portal', mayElevate: false };
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } }),
  );
});

const renderShell = (sidebar?: boolean) =>
  render(
    <MemoryRouter initialEntries={['/']}>
      <Routes>
        <Route
          path="/"
          element={
            <AppShell sidebar={sidebar ? <nav aria-label="Console" /> : undefined}>
              <p>Content</p>
            </AppShell>
          }
        />
        <Route path="/login" element={<p>Sign-in page</p>} />
      </Routes>
    </MemoryRouter>,
  );

describe('AppShell', () => {
  it.each([false, true])('skips to the main content (console=%s)', async (console) => {
    renderShell(console);
    const main = screen.getByRole('main');
    expect(main).toHaveAttribute('id', 'main');
    await userEvent.tab();
    const skip = screen.getByRole('link', { name: 'Skip to main content' });
    expect(skip).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    expect(main).toHaveFocus();
  });

  it('signs out even when the sign-out request fails', async () => {
    logout.mockRejectedValue(new Error('Session expired'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    renderShell();
    await userEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    expect(await screen.findByText('Sign-in page')).toBeInTheDocument();
  });

  it('offers the language at every width once signed in', () => {
    renderShell();
    const picker = screen.getByRole('combobox', { name: 'Language' });
    expect(picker.closest('label')!.className).not.toMatch(/(^|\s)hidden(\s|$)/);
  });
});

describe('PageHeader', () => {
  function Pages() {
    const navigate = useNavigate();
    return (
      <AppShell sidebar={<button onClick={() => navigate('/b')}>Go to B</button>}>
        <Routes>
          <Route path="/a" element={<PageHeader title="Page A" />} />
          <Route path="/b" element={<PageHeader title="Page B" />} />
        </Routes>
      </AppShell>
    );
  }

  it('names the tab after the page and moves focus to its heading after a navigation', async () => {
    render(
      <BrandProvider>
        <MemoryRouter initialEntries={['/a']}>
          <Pages />
        </MemoryRouter>
      </BrandProvider>,
    );
    await waitFor(() => expect(document.title).toBe('Page A · Syntra'));
    // Not on the first load.
    expect(screen.getByRole('heading', { name: 'Page A' })).not.toHaveFocus();

    await userEvent.click(screen.getByRole('button', { name: 'Go to B' }));
    await waitFor(() => expect(document.title).toBe('Page B · Syntra'));
    expect(screen.getByRole('heading', { name: 'Page B' })).toHaveFocus();
  });
});
