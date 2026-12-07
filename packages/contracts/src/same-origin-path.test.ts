import { describe, expect, it } from 'vitest';
import { sameOriginPath } from './same-origin-path.js';

describe('sameOriginPath', () => {
  it('keeps a path on this origin, normalised', () => {
    expect(sameOriginPath('/saml/continue?handle=abc')).toBe('/saml/continue?handle=abc');
    expect(sameOriginPath('/?launch=1#top')).toBe('/?launch=1#top');
    expect(sameOriginPath('/a/../b')).toBe('/b');
    // Encoded slashes stay encoded: the browser requests them from this host.
    expect(sameOriginPath('/%2f/evil.example')).toBe('/%2f/evil.example');
    expect(sameOriginPath('/%5c/evil.example')).toBe('/%5c/evil.example');
  });

  it('refuses anything a browser would read as another host', () => {
    for (const hostile of [
      '//evil.example',
      '///evil.example',
      '/\\evil.example',
      '/\t/evil.example',
      '/\n/evil.example',
      '/\r\n/evil.example',
      '/\t\\evil.example',
      '\t//evil.example',
      '/\u0000/evil.example',
      '/.//evil.example',
      '/..//evil.example',
      '/a/..//evil.example',
      '/%2e//evil.example',
      '/%2E%2E//evil.example',
      '/.%2e//evil.example',
      '/././/evil.example',
      '/x/../..//evil.example',
      '/.//',
      'https://evil.example',
      'javascript:alert(1)',
      '',
      null,
      undefined,
      42,
    ]) {
      expect(sameOriginPath(hostile), JSON.stringify(hostile)).toBeNull();
    }
  });
});
