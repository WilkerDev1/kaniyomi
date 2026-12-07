# Mobile extension runtime

`createMobileExtensionRuntime(() => proxyBaseUrl)` lazily creates the 13
built-in sources (8 manga and 5 anime) from the existing manga and anime registries. Source methods
and their shared video extractors execute in the WebView on Android and on
desktop. Cheerio's browser entry point handles HTML parsing. The extensions
use Web APIs for base64 and text decoding, so the runtime needs no Node or Bun
process, built-in module, or polyfill.

During source calls, the runtime forwards external HTTP(S) requests to Rust's
`POST /fetch` bridge as JSON, including headers such as `Referer`, `User-Agent`,
`Cookie`, and `redirect` (`"follow"` | `"manual"` | `"error"`). The bridge returns
upstream status, headers, body, and final URL, which the runtime exposes through a
Web `Response`. Upstream cookies arrive in a separate `setCookies` list, because a
browser refuses them in a `Response`. Extensions read them with
`response.headers.getSetCookie()` and send them back in a `Cookie` header, as JKAnime
does: there is no cookie jar. YourUpload uses `redirect: "manual"` to read the upstream 3xx
`Location` header and probe the chosen CDN node.

Overlapping calls share one fetch wrapper for the current proxy URL. The last
call to settle restores native fetch. Loopback and `kaniyomi.ishiroart.com`
requests continue through native fetch even while the wrapper is installed.
