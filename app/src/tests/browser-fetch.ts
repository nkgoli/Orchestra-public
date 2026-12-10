// The desktop WebView's fetch, for clients built with their default transport.
import { vi } from "vitest";

/**
 * Installs a global fetch that behaves like Chromium's: called as another object's method it
 * throws "Illegal invocation", as the Windows WebView2 does. A client that keeps the global
 * fetch unbound and calls it as a method fails here exactly as it fails in the app.
 */
export function stubBrowserFetch(respond: (url: string, init?: RequestInit) => Response): {
  readonly urls: string[];
  readonly inits: (RequestInit | undefined)[];
} {
  const urls: string[] = [];
  const inits: (RequestInit | undefined)[] = [];
  vi.stubGlobal("fetch", function browserFetch(this: unknown, input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    if (this !== undefined && this !== globalThis) throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation");
    urls.push(String(input));
    inits.push(init);
    return Promise.resolve(respond(String(input), init));
  });
  return { urls, inits };
}
