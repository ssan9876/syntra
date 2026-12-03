import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Link, Route, Routes } from 'react-router-dom';
import { ErrorBoundary } from '@syntra/ui';
import { installChunkReload, isChunkLoadError, reloadOnce } from './chunk-reload.js';
import { RouteBoundary } from './components/RouteBoundary.js';

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  };
}

describe('reloadOnce', () => {
  it('reloads once, then lets the second failure through', () => {
    const storage = memoryStorage();
    const reload = vi.fn();
    let now = 1_000_000;
    expect(reloadOnce({ storage, reload, now: () => now })).toBe(true);
    now += 5_000;
    expect(reloadOnce({ storage, reload, now: () => now })).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);
    // A later deploy, minutes on, gets its own reload.
    now += 60_000;
    expect(reloadOnce({ storage, reload, now: () => now })).toBe(true);
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it('does not reload when storage is blocked, since nothing could stop a loop', () => {
    const reload = vi.fn();
    const storage = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {},
    };
    expect(reloadOnce({ storage, reload })).toBe(false);
    expect(reload).not.toHaveBeenCalled();
  });
});

describe('installChunkReload', () => {
  it('cancels vite:preloadError only when it reloads', () => {
    const storage = memoryStorage();
    const reload = vi.fn();
    const remove = installChunkReload(window, { storage, reload });
    const first = new Event('vite:preloadError', { cancelable: true });
    window.dispatchEvent(first);
    expect(first.defaultPrevented).toBe(true);
    const second = new Event('vite:preloadError', { cancelable: true });
    window.dispatchEvent(second);
    expect(second.defaultPrevented).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);
    remove();
  });
});

describe('isChunkLoadError', () => {
  it('recognises the browsers’ failed-import messages and nothing else', () => {
    expect(isChunkLoadError(new TypeError('Failed to fetch dynamically imported module: /assets/x.js'))).toBe(true);
    expect(isChunkLoadError(new TypeError('Importing a module script failed.'))).toBe(true);
    expect(isChunkLoadError(new TypeError('error loading dynamically imported module'))).toBe(true);
    expect(isChunkLoadError(new TypeError("Cannot read properties of undefined (reading 'name')"))).toBe(false);
    expect(isChunkLoadError(null)).toBe(false);
  });
});

function Broken(): never {
  throw new Error('render exploded');
}

describe('ErrorBoundary', () => {
  it('shows the failure with a Reload button instead of a blank page', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    render(
      <ErrorBoundary>
        <Broken />
      </ErrorBoundary>,
    );
    expect(screen.getByRole('alert')).toHaveTextContent('This page failed to load');
    expect(screen.getByText('render exploded')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reload' })).toBeInTheDocument();
    vi.mocked(console.error).mockRestore();
  });

  it('clears when the reader navigates away from the broken page', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    render(
      <MemoryRouter initialEntries={['/broken']}>
        <Link to="/fine">Elsewhere</Link>
        <RouteBoundary>
          <Routes>
            <Route path="/broken" element={<Broken />} />
            <Route path="/fine" element={<p>Fine page</p>} />
          </Routes>
        </RouteBoundary>
      </MemoryRouter>,
    );
    expect(screen.getByRole('alert')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('link', { name: 'Elsewhere' }));
    expect(screen.getByText('Fine page')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    vi.mocked(console.error).mockRestore();
  });
});

describe('nginx.conf', () => {
  const conf = readFileSync('nginx.conf', 'utf8');
  const assets = conf.slice(conf.indexOf('location /assets/'), conf.indexOf('}', conf.indexOf('location /assets/')));

  it('answers a missing chunk with 404 rather than index.html', () => {
    expect(assets).toContain('try_files $uri =404;');
  });

  it('caches hashed assets for good and keeps the server-level headers', () => {
    expect(assets).toContain('Cache-Control "public, max-age=31536000, immutable"');
    expect(assets).toContain('add_header X-Content-Type-Options nosniff always;');
    expect(assets).toContain('add_header Referrer-Policy strict-origin-when-cross-origin always;');
    expect(assets).toMatch(/gzip on;[\s\S]*gzip_types/);
  });

  it('revalidates index.html on every load', () => {
    expect(conf).toMatch(/map \$uri \$syntra_expires \{[^}]*\/index\.html epoch;/);
    expect(conf).toContain('expires $syntra_expires;');
  });
});
