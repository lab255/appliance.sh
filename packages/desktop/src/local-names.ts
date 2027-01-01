import { Channel, invoke } from '@tauri-apps/api/core';

// The web view asks the system for `api.appliance.localhost`, and not every
// system knows such names: macOS 15 does not. So the console hands requests
// to names under `.localhost` over to the Rust side, which finds them at
// 127.0.0.1 and ::1 by itself. The URL stays as it is, and with it the host
// that the server sees and that the request is signed for.
// See `src-tauri/src/local_names.rs`.

interface Head {
  status: number;
  statusText: string;
  headers: [string, string][];
}

/** The head, then the parts of the body, then `null` or what went wrong. */
type Part = Head | ArrayBuffer | { error: string } | null;

const NO_BODY = [204, 205, 304];

function isLocalName(url: URL): boolean {
  return /^https?:$/.test(url.protocol) && url.hostname.endsWith('.localhost');
}

function base64(bytes: Uint8Array): string {
  let text = '';
  for (let at = 0; at < bytes.length; at += 0x8000) {
    text += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  }
  return btoa(text);
}

async function throughRust(request: Request, ready: Promise<void>): Promise<Response> {
  const { url, method, signal } = request;
  if (request.redirect !== 'follow') throw new TypeError('redirects are always followed here');
  // A web view sends these by itself.
  const headers = [...request.headers, ['origin', window.location.origin], ['user-agent', navigator.userAgent]];
  signal.throwIfAborted();
  const aborted = new Promise<never>((_, refuse) => {
    signal.addEventListener('abort', () => refuse(signal.reason), { once: true });
  });
  aborted.catch(() => {});
  const body = new Uint8Array(await Promise.race([request.arrayBuffer(), aborted]));
  await Promise.race([ready, aborted]);
  // Both can be won although the page has stopped meanwhile.
  signal.throwIfAborted();

  return new Promise((answer, refuse) => {
    let parts: ReadableStreamDefaultController<Uint8Array> | undefined;
    let ended = false;
    const end = (error?: unknown) => {
      if (ended) return;
      ended = true;
      signal.removeEventListener('abort', abort);
      refuse(error);
      if (error === undefined) parts?.close();
      else parts?.error(error);
    };
    const stop = () => void started.then((number) => invoke('local_name_stop', { number })).catch(() => {});
    const abort = () => {
      end(signal.reason);
      stop();
    };

    const onPart = new Channel<Part>((part) => {
      if (ended) return;
      if (part instanceof ArrayBuffer) return parts?.enqueue(new Uint8Array(part));
      if (part === null) return end();
      // What the web view's own fetch says, whatever the reason.
      if ('error' in part) return end(new TypeError('Load failed', { cause: part.error }));
      const { status, statusText, headers } = part;
      const stream = new ReadableStream<Uint8Array>({
        start: (controller) => void (parts = controller),
        cancel() {
          ended = true;
          signal.removeEventListener('abort', abort);
          stop();
        },
      });
      const empty = method === 'HEAD' || NO_BODY.includes(status);
      const response = new Response(empty ? null : stream, { status, statusText, headers });
      answer(Object.defineProperty(response, 'url', { value: url }));
    });
    const asked = { url, method, headers, body: body.length ? base64(body) : null };
    const started = invoke<number>('local_name_request', { asked, onPart });
    started.catch((error) => end(new TypeError('Load failed', { cause: error })));
    signal.addEventListener('abort', abort);
  });
}

/** Makes `fetch` find the names under `.localhost`, for the page of the console. */
export function findLocalNames(): void {
  // The web view on Windows is Chromium, which finds them itself.
  if (navigator.userAgent.includes('Windows')) return;
  // Those of this page before it was loaded again. The first new one waits for this,
  // or it could be stopped with them.
  const ready = invoke<void>('local_name_stop').catch(() => {});
  const original = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, window.location.href);
    return isLocalName(url) ? throughRust(new Request(input, init), ready) : original(input, init);
  };
}
