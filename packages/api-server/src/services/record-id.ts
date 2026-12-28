/**
 * What an id of a stored record looks like. An id becomes part of a file
 * path or an object key, and it can come from a URL, so it is one plain
 * name. Every id a release has made fits: a UUID, `<kind>_<uuid>` (since
 * v1.19.0), a SHA-256 in hex, or the fixed name `cloud`. Names people
 * choose are fields of a record, never its id.
 *
 * Lower case only, so two ids never share a file on a disk that ignores
 * case. No dots, spaces or separators.
 */
const RECORD_ID = /^[a-z0-9][a-z0-9_-]{0,127}$/;

/** Names Windows keeps for devices, whatever follows the dot. */
const DEVICE_NAME = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/;

export function isRecordId(id: unknown): id is string {
  return typeof id === 'string' && RECORD_ID.test(id) && !DEVICE_NAME.test(id);
}

export class InvalidRecordIdError extends Error {
  constructor() {
    super('Invalid record id');
    this.name = 'InvalidRecordIdError';
  }
}
