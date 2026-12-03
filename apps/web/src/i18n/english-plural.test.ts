import { afterEach, describe, expect, it } from 'vitest';
import { createFormat } from '@syntra/ui';
import { counted, plural } from './english-plural.js';
import { setActiveFormat } from './format-now.js';

afterEach(() => setActiveFormat(createFormat('en')));

describe('English counted nouns', () => {
  it.each([
    [0, 'actions'],
    [1, 'action'],
    [2, 'actions'],
    [1.5, 'actions'],
  ])('%s takes "%s"', (count, word) => {
    expect(plural(count, 'action', 'actions')).toBe(word);
  });

  it('puts the count first, in the reader’s number format', () => {
    expect(counted(1, 'person', 'people')).toBe('1 person');
    expect(counted(1234, 'person', 'people')).toBe('1,234 people');
    setActiveFormat(createFormat('de'));
    expect(counted(1234, 'person', 'people')).toBe('1.234 people');
  });
});
