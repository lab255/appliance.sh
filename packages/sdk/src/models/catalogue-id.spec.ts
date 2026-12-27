import { describe, expect, it } from 'vitest';
import { formatCatalogueAppId, isCatalogueId, parseCatalogueAppId } from './catalogue-id';

describe('catalogue ids', () => {
  it.each(['appliance', 'ada-example', 'a1', '42', 'a--b', 'x'.repeat(63)])('takes %s', (id) => {
    expect(isCatalogueId(id)).toBe(true);
  });

  it.each([
    ...[
      '',
      'a',
      'a-',
      '-a',
      'A1',
      'a.b',
      'a/b',
      '..',
      '.',
      'a b',
      'a:b',
      'a%2fb',
      'a\\b',
      'ä1',
      'ab\n',
      'x'.repeat(64),
    ],
    ...['local', 'private', 'v1', 'v2'],
    ...[undefined, null, 42, ['appliance'], {}],
  ])('refuses %j', (id) => {
    expect(isCatalogueId(id)).toBe(false);
  });
});

describe('app ids with their catalogue', () => {
  it('reads both ways to write one, and takes a bare id for the root', () => {
    expect(parseCatalogueAppId('ada-example/recipes')).toEqual({ catalogue: 'ada-example', appId: 'recipes' });
    expect(parseCatalogueAppId('journal')).toEqual({ catalogue: 'appliance', appId: 'journal' });
    expect(parseCatalogueAppId('appliance/journal')).toEqual(parseCatalogueAppId('journal'));
    expect(parseCatalogueAppId('org.example.app')).toEqual({ catalogue: 'appliance', appId: 'org.example.app' });
  });

  it('writes one back with its catalogue, always', () => {
    expect(formatCatalogueAppId(parseCatalogueAppId('journal')!)).toBe('appliance/journal');
  });

  it.each([
    ...['', '/', 'journal/', '/journal', 'a/b/c', 'appliance//journal', '../journal', 'appliance/..', 'local/journal'],
    ...['Appliance/journal', 'appliance/Journal', 'appliance/jour nal', 'https://journal.example.test/', 'journal\n'],
    ...[`appliance/${'x'.repeat(201)}`],
  ])('refuses %j', (text) => {
    expect(parseCatalogueAppId(text)).toBeNull();
  });
});
