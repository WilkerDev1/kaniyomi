interface ProxyResponse {
  status: number;
  statusText: string;
  url: string;
  headers: Record<string, string>;
  /** One element per upstream `Set-Cookie`, which `headers` never has. */
  setCookies: string[];
  body: string;
  bodyEncoding?: 'utf8' | 'base64';
}

interface FetchScope {
  baseUrl: string;
  original: typeof fetch;
  wrapper: typeof fetch;
  users: number;
}

let activeScope: FetchScope | undefined;

function createWrapper(baseUrl: string, nativeFetch: typeof fetch): typeof fetch {
  const endpoint = new URL(`${baseUrl}/fetch`);

  return async (input, init) => {
    const rawUrl = input instanceof Request ? input.url : input;
    const target = new URL(rawUrl, globalThis.document?.baseURI ?? globalThis.location?.href);

    if (
      (target.protocol !== 'http:' && target.protocol !== 'https:') ||
      target.hostname === '127.0.0.1' ||
      target.hostname === '[::1]' ||
      target.hostname === 'localhost' ||
      target.hostname === 'kaniyomi.ishiroart.com' ||
      (target.origin === endpoint.origin && target.pathname === endpoint.pathname)
    ) {
      return nativeFetch.call(globalThis, input, init);
    }

    // Standalone Headers retain values that a WebView's Request header guard may drop.
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const request = new Request(input instanceof Request ? input : target.href, init);
    const { method, signal } = request;
    if (method !== 'GET' && method !== 'POST' && method !== 'HEAD') {
      throw new TypeError(`Unsupported proxy request method: ${method}`);
    }

    const contentType = request.headers.get('content-type');
    if (contentType && !headers.has('content-type')) headers.set('content-type', contentType);
    const body = request.body === null ? undefined : await request.text();
    const bridgeResponse = await nativeFetch.call(globalThis, endpoint.href, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: target.href,
        method,
        headers: Object.fromEntries(headers),
        body,
        // YourUpload reads Location before choosing a CDN node.
        redirect: init?.redirect ?? (input instanceof Request ? input.redirect : undefined),
      }),
      signal,
    });
    if (!bridgeResponse.ok) {
      throw new TypeError(`Kaniyomi fetch bridge returned HTTP ${bridgeResponse.status}`);
    }

    const result: ProxyResponse = await bridgeResponse.json();
    const bodyless = method === 'HEAD' || [204, 205, 304].includes(result.status);
    const responseBody = bodyless ? null : decodeBody(result);
    const response = new Response(responseBody, {
      status: result.status,
      statusText: result.statusText,
      headers: result.headers,
    });
    Object.defineProperties(response, {
      headers: { value: responseHeaders(result) },
      url: { value: result.url },
      redirected: { value: result.url !== target.href },
    });
    return response;
  };
}

/**
 * Browsers drop `Set-Cookie` from the headers of a `Response`, but not from standalone ones. With
 * these, extensions read the cookies as they do in Node.
 */
function responseHeaders({ headers: values, setCookies }: ProxyResponse) {
  const headers = new Headers(values);
  for (const cookie of setCookies) headers.append('set-cookie', cookie);
  // Missing in WebView < 113.
  headers.getSetCookie ??= () => [...setCookies];
  return headers;
}

function decodeBody(result: ProxyResponse) {
  if (result.bodyEncoding === 'base64') {
    return Uint8Array.from(atob(result.body), (byte) => byte.charCodeAt(0));
  }
  return new TextEncoder().encode(result.body);
}

export function createProxiedFetch(proxyBaseUrl: string): typeof fetch {
  return createWrapper(proxyBaseUrl.replace(/\/+$/, ''), activeScope?.original ?? globalThis.fetch);
}

/** Keep the wrapper installed until all overlapping extension calls have settled. */
export async function withProxiedFetch<T>(proxyBaseUrl: string, fn: () => Promise<T>): Promise<T> {
  const baseUrl = proxyBaseUrl.replace(/\/+$/, '');
  if (!activeScope) {
    const original = globalThis.fetch;
    const wrapper = createWrapper(baseUrl, original);
    globalThis.fetch = wrapper;
    activeScope = { baseUrl, original, wrapper, users: 0 };
  }
  const scope = activeScope;
  if (scope.baseUrl !== baseUrl) {
    throw new Error('Concurrent extension calls must use the same Kaniyomi fetch bridge');
  }

  scope.users++;
  try {
    return await fn();
  } finally {
    if (--scope.users === 0) {
      if (globalThis.fetch === scope.wrapper) globalThis.fetch = scope.original;
      activeScope = undefined;
    }
  }
}
