import { describe, expect, it } from 'vitest';
import { errorMessage, yesTo, type UnknownPublisherPrompt } from './installed-apps';

describe('errorMessage', () => {
  it('preserves a Tauri invoke string rejection', () => {
    expect(errorMessage('Bundle is not a regular file: C:\\x.zip', 'Installation failed.')).toBe(
      'Bundle is not a regular file: C:\\x.zip'
    );
  });

  it('uses an Error message', () => {
    expect(errorMessage(new Error('install exploded'), 'Installation failed.')).toBe('install exploded');
  });

  it('uses the fallback for empty rejection text', () => {
    expect(errorMessage('', 'Installation failed.')).toBe('Installation failed.');
    expect(errorMessage('   ', 'Installation failed.')).toBe('Installation failed.');
  });
});

it('gives no answer about a replaced app to an appliance that did not say anything about it', () => {
  expect(yesTo({} as UnknownPublisherPrompt)).toEqual({ acceptUnknownPublisher: true });
});
