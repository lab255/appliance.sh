import spdxLicenseIds from 'spdx-license-ids';

/** The ids that the list of licences has retired: `deprecated.json` of `spdx-license-ids`. */
export const OLD_LICENSES: readonly string[] = [
  'AGPL-1.0',
  'AGPL-3.0',
  'BSD-2-Clause-FreeBSD',
  'BSD-2-Clause-NetBSD',
  'GFDL-1.1',
  'GFDL-1.2',
  'GFDL-1.3',
  'GPL-1.0',
  'GPL-2.0',
  'GPL-2.0-with-GCC-exception',
  'GPL-2.0-with-autoconf-exception',
  'GPL-2.0-with-bison-exception',
  'GPL-2.0-with-classpath-exception',
  'GPL-2.0-with-font-exception',
  'GPL-3.0',
  'GPL-3.0-with-GCC-exception',
  'GPL-3.0-with-autoconf-exception',
  'LGPL-2.0',
  'LGPL-2.1',
  'LGPL-3.0',
  'Net-SNMP',
  'Nunit',
  'StandardML-NJ',
  'bzip2-1.0.5',
  'eCos-2.0',
  'wxWindows',
];

/** Licences that give everything away. */
export const PUBLIC_DOMAIN: readonly unknown[] = ['Unlicense', 'CC0-1.0', '0BSD'];

const plain = (id: string): string => id.toLowerCase().replace(/[^a-z0-9.+]/g, '');

/** The id of the list that is meant, when only capitals, spaces and dashes differ. */
export const licenseMeant = (value: string): string | undefined =>
  plain(value) ? spdxLicenseIds.find((id) => plain(id) === plain(value)) : undefined;

/** Whether the list has `<id>-only` and `<id>-or-later` in the place of an old id. */
export const hasNewerLicense = (id: string): boolean => spdxLicenseIds.includes(`${id}-only`);

/** Whether somebody means: not open. */
export const isClosed = (value: string): boolean =>
  /^(?:unlicensed|proprietary|closed(?:[ -]source)?|commercial|none|no licen[sc]e|all rights reserved\.?|licenseref-.*)$/i.test(
    value.trim()
  );

export const namesSeveral = (value: string): boolean => / (?:OR|AND|WITH) |\(/i.test(value);
