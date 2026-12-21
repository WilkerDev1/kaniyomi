//! Finds and masks secrets in URLs and free text. Mirrored by `src/lib/redaction.ts`: the same
//! steps in the same order, checked with the same vectors (`tests/diagnostics-vectors.json`).
//!
//! It is written as scanners instead of regular expressions because the renderer runs it on the UI
//! thread, where a backtracking pattern takes 80 ms on an 8 KB `a.a.a…`. Every scan is linear.
//!
//! What is masked, and what stays so that a dead URL can still be recognised:
//! * the value of a parameter, header, JSON field or cookie with a sensitive name: `token=***`;
//! * user-info: `socks5://***@host`, `***@host:port`;
//! * a path segment after a name that announces a secret (`/opds/<key>/`, `/token/<value>/`);
//! * any other segment or value that looks random keeps its first four characters: `AbCd***.jpg`.
//!   «Random» needs upper case, lower case and digits mixed in the same piece, so slugs, chapter
//!   ids, UUIDs and hexadecimal hashes stay.

/// What is examined of a text, in characters. The rest is cut before anything else.
const MAX_INPUT: usize = 8192;
const MAX_NAME: usize = 64;
/// URLs inside the parameters of other URLs, at most.
const MAX_DEPTH: usize = 3;
const MASK: &str = "***";
/// Characters of random pieces that make a segment «random».
const RANDOM_CHARS: usize = 24;

fn chars(s: &str) -> Vec<char> {
    s.chars().collect()
}
fn text(t: &[char]) -> String {
    t.iter().collect()
}
fn is_ws(c: char) -> bool {
    matches!(c, ' ' | '\t' | '\r' | '\n' | '\u{b}' | '\u{c}' | '\u{a0}')
}
fn is_alnum(c: char) -> bool {
    c.is_ascii_alphanumeric()
}
/// Accented letters are part of a name: «contraseña», «código».
fn is_name(c: char) -> bool {
    is_alnum(c) || matches!(c, '_' | '-' | '.' | '$') || ('\u{c0}'..='\u{24f}').contains(&c)
}
fn closing(c: char) -> Option<char> {
    Some(match c {
        '"' | '\'' | '`' => c,
        '«' => '»',
        '“' => '”',
        '‘' => '’',
        _ => return None,
    })
}
fn starts_with(t: &[char], at: usize, word: &str) -> bool {
    let mut i = at;
    word.chars().all(|w| {
        let ok = t.get(i).is_some_and(|c| c.eq_ignore_ascii_case(&w));
        i += 1;
        ok
    })
}

// ---------------------------------------------------------------------------------------------
// Names

/// `X-Api-Key`, `apiKey`, `PHPSESSID` → lower-case words.
fn words(name: &str) -> Vec<String> {
    let t = chars(name);
    let mut out: Vec<String> = Vec::new();
    let mut current = String::new();
    for (i, c) in t.iter().enumerate() {
        if !(is_alnum(*c) || ('\u{c0}'..='\u{24f}').contains(c)) {
            if !current.is_empty() {
                out.push(std::mem::take(&mut current));
            }
            continue;
        }
        if c.is_ascii_uppercase() && !current.is_empty() {
            let prev = t[i - 1];
            let next_lower = t.get(i + 1).is_some_and(char::is_ascii_lowercase);
            if prev.is_ascii_lowercase() || prev.is_ascii_digit() || (prev.is_ascii_uppercase() && next_lower) {
                out.push(std::mem::take(&mut current));
            }
        }
        current.extend(c.to_lowercase());
    }
    if !current.is_empty() {
        out.push(current);
    }
    out
}

const SECRET_PARTS: &[&str] = &[
    "token", "secret", "passw", "passphrase", "contrase", "cookie", "credential", "credencial", "bearer", "jwt", "signature", "hmac",
    "clearance", "session", "sessid", "csrf", "xsrf", "nonce", "ticket", "invite", "verifier", "cfduid",
];
const SECRET_WORDS: &[&str] = &["pass", "pwd", "pswd", "pw", "pin", "otp", "totp", "sid", "sess", "sig", "clave", "claves", "jwe", "jws"];
const NOT_KEYS: &[&str] = &["monkey", "donkey", "turkey", "hockey", "jockey", "whiskey", "hotkey"];
/// `status_code`, `errorCode`… say what happened; any other `…_code` may open an account.
const PLAIN_CODES: &[&str] = &[
    "status", "error", "http", "country", "lang", "language", "exit", "response", "zip", "postal", "result", "reason", "event", "chapter",
    "episode", "source", "version",
];
const COOKIE_NAMES: &[&str] = &["cf_bm", "cf_chl", "remember_web", "remember_me", "wordpress_logged", "wordpress_sec"];

fn is_code(w: &[String]) -> bool {
    matches!(w.last().map(String::as_str), Some("code" | "codigo" | "código"))
}

fn is_secret(w: &[String]) -> bool {
    if is_code(w) && !w.iter().any(|p| PLAIN_CODES.contains(&p.as_str())) {
        return true;
    }
    let joined = w.join("_");
    COOKIE_NAMES.iter().any(|c| joined.contains(c))
        || w.iter().any(|p| {
            let p = p.as_str();
            // «auth», «oauth2», «wmsAuthSign», «authorization»; not «author».
            let auth = p.contains("auth") && (!p.contains("author") || p.contains("authoriz") || p.contains("authoris"));
            auth || SECRET_PARTS.iter().any(|s| p.contains(s))
                || SECRET_WORDS.contains(&p)
                || (p.ends_with("key") && !NOT_KEYS.contains(&p))
                || (p.starts_with("ddg") && p.chars().count() <= 6)
        })
}

/// Names whose value is masked wherever they appear.
pub fn is_sensitive_name(name: &str) -> bool {
    let t = chars(name);
    is_secret(&words(&text(&t[t.len().saturating_sub(MAX_NAME)..])))
}

/// Query, fragment and matrix parameters: also short names that only mean a signature there.
pub fn is_sensitive_param(name: &str) -> bool {
    let t = chars(name);
    let w = words(&text(&t[t.len().saturating_sub(MAX_NAME)..]));
    is_secret(&w)
        || matches!(w.join("_").as_str(), "state" | "hash" | "st" | "policy" | "headers" | "username" | "email")
        || w.iter().any(|p| matches!(p.as_str(), "md5" | "sign" | "verify") || p.starts_with("hdn"))
}

/// `access=<md5>` signs a URL; `access=public` does not.
fn is_access_key(name: &str, value: &str) -> bool {
    (32..=128).contains(&value.len())
        && value.bytes().all(|b| b.is_ascii_hexdigit())
        && value.bytes().any(|b| b.is_ascii_digit())
        && words(name).last().is_some_and(|w| w == "access")
}

/// Values that are a cause, not a secret: `token=undefined`.
fn is_plain(value: &str) -> bool {
    matches!(value.to_lowercase().as_str(), "" | "null" | "undefined" | "true" | "false" | "none" | "nan" | "***")
}

/// «code: 503», «code: ENOENT», «code: ERR_NETWORK».
fn is_plain_code(w: &[String], value: &str) -> bool {
    if !is_code(w) || value.is_empty() {
        return false;
    }
    if value.len() <= 3 && value.bytes().all(|b| b.is_ascii_digit()) {
        return true;
    }
    let symbol = value.contains('_') || (value.starts_with('E') && !value.bytes().any(|b| b.is_ascii_digit()));
    w.len() == 1 && value.len() >= 5 && symbol && value.bytes().all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
}

// ---------------------------------------------------------------------------------------------
// Random-looking values

fn looks_random(s: &str) -> bool {
    if s.starts_with("eyJ") && s.len() >= 16 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.+/=".contains(&b)) {
        return true; // `{"` in base64: a JWT, or the headers of the image proxy
    }
    let mixed: usize = s
        .split(|c: char| !is_alnum(c))
        .filter(|p| {
            p.bytes().any(|b| b.is_ascii_uppercase()) && p.bytes().any(|b| b.is_ascii_lowercase()) && p.bytes().any(|b| b.is_ascii_digit())
        })
        .map(str::len)
        .sum();
    mixed >= RANDOM_CHARS
}

/// `AbCd***.jpg`: enough to tell two of them apart.
fn shorten(s: &str) -> String {
    let start: String = s.chars().take(4).collect();
    let extension = extension_of(s).filter(|_| !s.starts_with("eyJ")).unwrap_or_default();
    format!("{start}{MASK}{extension}")
}

/// `.jpg`
fn extension_of(s: &str) -> Option<&str> {
    let extension = &s[s.rfind('.')?..];
    ((2..=6).contains(&extension.len()) && extension[1..].bytes().all(|b| b.is_ascii_alphanumeric())).then_some(extension)
}

// ---------------------------------------------------------------------------------------------
// URLs

pub(crate) fn percent_decode(s: &str, plus: bool) -> String {
    if !s.contains('%') && !(plus && s.contains('+')) {
        return s.to_owned();
    }
    let b = s.as_bytes();
    let hex = |x: u8| (x as char).to_digit(16).map(|d| d as u8);
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        match (b[i], b.get(i + 1).copied().and_then(hex), b.get(i + 2).copied().and_then(hex)) {
            (b'%', Some(h), Some(l)) => {
                out.push(h * 16 + l);
                i += 3;
                continue;
            }
            (b'+', ..) if plus => out.push(b' '),
            (c, ..) => out.push(c),
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Only what would change the meaning of the outer URL is encoded, so the inner one stays legible.
fn percent_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.~*:/?=@,".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn clean_pair(pair: &str, depth: usize) -> String {
    let Some(eq) = pair.find('=') else {
        return if looks_random(pair) { shorten(pair) } else { pair.to_owned() };
    };
    let (name, raw) = (&pair[..eq], &pair[eq + 1..]);
    if is_plain(raw) {
        return pair.to_owned();
    }
    if is_sensitive_param(&percent_decode(name, true)) || is_access_key(name, raw) {
        return format!("{name}={MASK}");
    }
    let value = percent_decode(raw, true);
    let cleaned = if looks_random(&value) {
        shorten(&value)
    } else if depth < MAX_DEPTH {
        mask(&value, depth + 1)
    } else {
        value.clone()
    };
    if cleaned == value {
        pair.to_owned()
    } else {
        format!("{name}={}", percent_encode(&cleaned))
    }
}

fn clean_query(query: &str, depth: usize) -> String {
    query.split('&').map(|p| clean_pair(p, depth)).collect::<Vec<_>>().join("&")
}

/// Segments whose next one is a key or a token.
const KEY_PARENTS: &[&str] = &["opds", "webhook", "webhooks", "invite", "verify", "reset", "rss", "feed"];

/// Of the segment after a name like `token` or `opds`: «refresh» or «chapter-12» are not secrets.
fn is_key_segment(s: &str, named: bool) -> bool {
    let digits = s.bytes().filter(u8::is_ascii_digit).count();
    let long = s.chars().count();
    let words: Vec<&str> = s.split(['-', '_']).collect();
    let slug = words.len() > 1
        && words.iter().all(|w| w.bytes().all(|b| b.is_ascii_digit()) || w.chars().all(|c| !c.is_ascii_digit()));
    let version = s.starts_with('v') && s[1..].bytes().all(|b| b.is_ascii_digit() || b == b'.');
    let file = long < 16 && extension_of(s).is_some();
    if slug || version || file || s.contains(MASK) {
        return false;
    }
    (long >= 16 && (named || digits > 0)) || (named && long >= 8 && digits > 0 && digits < long)
}

fn clean_path(path: &str) -> String {
    let mut previous = String::new();
    let mut out: Vec<String> = Vec::new();
    for segment in path.split('/') {
        let mut parts = segment.split(';');
        let head = parts.next().unwrap_or_default();
        let decoded = percent_decode(head, false);
        let named = is_sensitive_name(&previous);
        let sensitive_pair = head.find('=').filter(|eq| *eq > 0 && !is_plain(&head[eq + 1..]) && is_sensitive_param(&percent_decode(&head[..*eq], false)));
        let mut cleaned = if let Some(eq) = sensitive_pair {
            format!("{}={MASK}", &head[..eq])
        } else if (named || KEY_PARENTS.contains(&previous.as_str())) && is_key_segment(&decoded, named) {
            MASK.to_owned()
        } else if looks_random(&decoded) {
            shorten(&decoded)
        } else {
            head.to_owned()
        };
        for param in parts {
            cleaned.push(';');
            match param.find('=').filter(|eq| !is_plain(&param[eq + 1..]) && is_sensitive_param(&param[..*eq])) {
                Some(eq) => cleaned.push_str(&format!("{}={MASK}", &param[..eq])),
                None => cleaned.push_str(param),
            }
        }
        previous = if head.contains('=') { String::new() } else { decoded.to_lowercase() };
        out.push(cleaned);
    }
    out.join("/")
}

/// An absolute URL, or a path with its query and fragment.
fn clean_ref(raw: &str, depth: usize) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw;
    if let Some(scheme) = raw.find("://").filter(|at| is_scheme(&raw[..*at])) {
        let start = scheme + 3;
        let end = raw[start..].find(['/', '?', '#']).map_or(raw.len(), |i| start + i);
        let authority = &raw[start..end];
        out.push_str(&raw[..start]);
        match authority.rfind('@') {
            Some(at) => {
                out.push_str(MASK);
                out.push_str(&authority[at..]);
            }
            None => out.push_str(authority),
        }
        rest = &raw[end..];
    }
    let (rest, fragment) = match rest.split_once('#') {
        Some((r, f)) => (r, Some(f)),
        None => (rest, None),
    };
    let (path, query) = match rest.split_once('?') {
        Some((p, q)) => (p, Some(q)),
        None => (rest, None),
    };
    out.push_str(&clean_path(path));
    if let Some(query) = query {
        out.push('?');
        out.push_str(&clean_query(query, depth));
    }
    if let Some(fragment) = fragment {
        out.push('#');
        // `#/titles/1?x=2` is a route; `#access_token=…` comes from OAuth.
        if fragment.starts_with(['/', '!']) && depth < MAX_DEPTH {
            out.push_str(&clean_ref(fragment, depth + 1));
        } else {
            out.push_str(&clean_query(fragment, depth));
        }
    }
    out
}

fn is_scheme(s: &str) -> bool {
    (1..=20).contains(&s.len()) && s.starts_with(|c: char| c.is_ascii_alphabetic()) && s.bytes().all(|b| b.is_ascii_alphanumeric() || b"+.-".contains(&b))
}

fn ends_url(c: char) -> bool {
    is_ws(c) || matches!(c, '"' | '\'' | '<' | '>' | '\\' | '`' | '«' | '»' | '“' | '”' | '‘' | '’' | '|' | '{' | '}')
}

/// URLs and absolute paths inside a text.
fn mask_urls(t: &[char], depth: usize) -> Vec<char> {
    let mut out: Vec<char> = Vec::with_capacity(t.len());
    let mut done = 0;
    let mut i = 0;
    while i < t.len() {
        let mut start = None;
        if t[i] == ':' && starts_with(t, i, "://") {
            let mut s = i;
            while s > done && i - s < 20 && (is_alnum(t[s - 1]) || matches!(t[s - 1], '+' | '.' | '-')) {
                s -= 1;
            }
            while s < i && !t[s].is_ascii_alphabetic() {
                s += 1;
            }
            start = (s < i).then_some(s);
        } else if t[i] == '/' && (i == done || is_ws(t[i - 1]) || matches!(t[i - 1], '"' | '\'' | '`' | '«' | '“' | '(' | '[' | '{' | ',' | '=' | ':' | '>' | '|')) {
            start = Some(i);
        }
        let Some(start) = start else {
            i += 1;
            continue;
        };
        let mut end = i;
        while end < t.len() && !ends_url(t[end]) {
            end += 1;
        }
        while end > i + 1 && matches!(t[end - 1], '.' | ',' | ';' | ':' | '!' | ')' | ']') {
            end -= 1;
        }
        out.extend_from_slice(&t[done..start]);
        out.extend(clean_ref(&text(&t[start..end]), depth).chars());
        done = end;
        i = end.max(i + 1);
    }
    out.extend_from_slice(&t[done..]);
    out
}

// ---------------------------------------------------------------------------------------------
// Names with a value: headers, JSON, query strings, tuples

/// Where the string that opens at `open` closes, for an opening quote after `escapes` backslashes.
fn end_of_quote(t: &[char], open: usize, escapes: usize) -> Option<usize> {
    let close = closing(t[open])?;
    let mut slashes = 0;
    for (i, c) in t.iter().enumerate().skip(open + 1) {
        if *c == close && slashes <= escapes {
            return Some(i - slashes);
        }
        slashes = if *c == '\\' { slashes + 1 } else { 0 };
    }
    None
}

/// Where the `[…]` or `{…}` that opens at `open` closes. Brackets inside strings do not count.
fn end_of_group(t: &[char], open: usize) -> Option<usize> {
    let mut depth = 0usize;
    let mut slashes = 0;
    let mut i = open;
    while i < t.len() {
        match t[i] {
            '[' | '{' => depth += 1,
            ']' | '}' => {
                depth -= 1;
                if depth == 0 {
                    return Some(i);
                }
            }
            '"' => i = end_of_quote(t, i, slashes)?.max(i) + slashes,
            _ => {}
        }
        slashes = if t.get(i) == Some(&'\\') { slashes + 1 } else { 0 };
        i += 1;
    }
    None
}

/// Characters of an unquoted value that starts at `from`.
fn end_of_value(t: &[char], from: usize) -> usize {
    let mut i = from;
    while i < t.len() {
        let c = t[i];
        if ends_url(c) || matches!(c, '&' | ',' | ';' | ')' | ']') {
            break;
        }
        if c == '%' && ["%26", "%22", "%2C", "%7D", "%3B", "%23"].iter().any(|e| starts_with(t, i, e)) {
            break;
        }
        i += 1;
    }
    i
}

const SCHEMES: &[&str] = &["bearer", "basic", "digest", "token", "bot", "apikey"];

/// A line break at `i`, also written as `\\r\\n`: its length, or 0.
fn newline_at(t: &[char], i: usize) -> usize {
    match t.get(i) {
        Some('\n') => 1,
        Some('\r') => 1 + usize::from(t.get(i + 1) == Some(&'\n')),
        _ if starts_with(t, i, "\\r\\n") => 4,
        _ if starts_with(t, i, "\\n") => 2,
        _ => 0,
    }
}

/// The body of a multipart part whose header has the sensitive name that ends at `from`: after a
/// blank line, up to the next boundary.
fn part_body(t: &[char], from: usize) -> Option<(usize, usize)> {
    let mut i = from;
    for _ in 0..4 {
        let limit = i + 200;
        while i < t.len() && i < limit && newline_at(t, i) == 0 {
            i += 1;
        }
        let end = newline_at(t, i);
        if end == 0 {
            return None;
        }
        i += end;
        let blank = newline_at(t, i);
        if blank == 0 {
            continue;
        }
        let start = i + blank;
        let boundary = |k: &usize| {
            let cut = newline_at(t, *k);
            cut > 0 && starts_with(t, k + cut, "--")
        };
        return Some((start, (start..t.len()).find(boundary).unwrap_or(t.len().max(start))));
    }
    None
}

/// `<password>x</password>`: where the text of the element that opens at `gt` ends, when its name
/// is that of a secret.
fn end_of_secret_element(t: &[char], gt: usize) -> Option<usize> {
    let open = (gt.saturating_sub(127)..gt).rev().find(|k| matches!(t[*k], '<' | '>')).filter(|k| t[*k] == '<')?;
    if t[gt - 1] == '/' {
        return None;
    }
    let mut start = open + 1;
    let mut end = start;
    while end < gt && (is_name(t[end]) || t[end] == ':') {
        if t[end] == ':' {
            start = end + 1;
        }
        end += 1;
    }
    let name = text(&t[start..end]);
    // `<Key>` and `<Code>` are the file and the reason in the errors of a storage service.
    if matches!(name.to_lowercase().as_str(), "" | "key" | "code") || !is_sensitive_name(&name) {
        return None;
    }
    Some((gt + 1..t.len()).find(|k| t[*k] == '<').unwrap_or(t.len()))
}

/// `value: "abc"` that comes before its `name`.
#[derive(Clone, Copy)]
struct Pending {
    open: usize,
    escapes: usize,
    opens: bool,
}

fn mask_pairs(t: &[char]) -> Vec<char> {
    // What is masked; almost always in order.
    let mut cuts: Vec<(usize, usize)> = Vec::new();
    let mut pending: Option<Pending> = None;
    // After `name: "cf_clearance"`: the `value` that follows is the secret.
    let mut named = false;
    let mut done = 0;
    let mut i = 0;
    while i < t.len() {
        if t[i] == '>' && i > 0 && t[i - 1] != '=' {
            if let Some(to) = end_of_secret_element(t, i).filter(|to| *to > i + 1) {
                if !is_plain(text(&t[i + 1..to]).trim()) && !starts_with(t, i + 1, MASK) {
                    cuts.push((i + 1, to));
                    done = to;
                    i = to;
                    continue;
                }
            }
        }
        let sep = match t[i] {
            '=' if t.get(i + 1) == Some(&'>') => 2, // PHP and Ruby
            '=' | ':' | ',' | '\t' => 1,
            '%' if starts_with(t, i, "%3D") || starts_with(t, i, "%3A") => 3,
            _ => {
                i += 1;
                continue;
            }
        };
        let at = i;
        i += sep;
        // The name, maybe quoted and escaped, that ends right before the separator.
        let mut end = at;
        while end > done && at - end < 3 && is_ws(t[end - 1]) {
            end -= 1;
        }
        // `user[password]=`, `token[0]=`, `user%5Bpassword%5D=`
        if matches!(t[at], '=' | '%') {
            if end > done && t[end - 1] == ']' {
                let mut inner = end - 1;
                while inner > done && end - inner < 8 && t[inner - 1].is_ascii_digit() {
                    inner -= 1;
                }
                end = if inner > 0 && t[inner - 1] == '[' { inner - 1 } else { end - 1 };
            } else if end >= done + 3 && starts_with(t, end - 3, "%5D") {
                end -= 3;
            }
        }
        let mut quoted = false;
        let limit = end;
        while end > done && limit - end < 8 && matches!(t[end - 1], '"' | '\'' | '`' | '\\') {
            end -= 1;
            quoted |= t[end] != '\\';
        }
        let mut start = end;
        while start > done && end - start < MAX_NAME && is_name(t[start - 1]) {
            start -= 1;
        }
        if start > done && t[start - 1] == '%' && end - start >= 2 {
            start += 2; // `%3Ftoken%3D…`
        }
        if start == end {
            continue;
        }
        let mut before = start;
        while before > done && matches!(t[before - 1], '"' | '\'' | '`' | '\\') {
            before -= 1;
        }
        let previous = (before > 0).then(|| t[before - 1]);
        // `Name<TAB>value` is a whole line.
        let tab = t[at] == '\t';
        if tab && (quoted || !matches!(previous, None | Some('\n' | '\r'))) {
            continue;
        }
        let mut from = at + sep;
        while from < t.len() && (matches!(t[from], ' ' | '\t') || (quoted && matches!(t[from], '\n' | '\r'))) {
            from += 1;
        }
        if starts_with(t, from, "Some(") {
            from += 5; // Rust's Debug
        }
        let mut escapes = 0;
        while t.get(from + escapes) == Some(&'\\') {
            escapes += 1;
        }
        let first = t.get(from + escapes).copied();
        let opens = first.is_some_and(|c| closing(c).is_some());
        // `("authorization", "Bearer …")`: only the first element of a pair names the second.
        if t[at] == ',' && !(quoted && opens && matches!(previous, Some('(' | '['))) {
            continue;
        }
        if tab && matches!(first, None | Some(':' | '=' | '\r' | '\n')) {
            continue;
        }
        let name = text(&t[start..end]);
        let in_query = !quoted && matches!(previous, Some('?' | '&' | ';' | '%'));
        if (opens && matches!(name.as_str(), "name" | "key")) || (!opens && t[at] == '=' && sep == 1 && name == "name") {
            let open = if opens { from + escapes + 1 } else { from };
            let close = if opens { end_of_quote(t, open - 1, escapes) } else { Some(end_of_value(t, from)) };
            let before = pending.take();
            named = false;
            let close = close.filter(|close| *close > open && close - open < MAX_NAME);
            if let Some(close) = close.filter(|close| is_sensitive_name(&text(&t[open..*close]))) {
                i = close + usize::from(opens);
                if let Some(value) = before {
                    let to = if value.opens { end_of_quote(t, value.open - 1, value.escapes) } else { Some(end_of_value(t, value.open)) };
                    // In the same object: `{"value":1},{"name":"token"}` are two.
                    let same = |to: &usize| *to <= start && !t[*to..start].iter().any(|c| matches!(c, '{' | '}' | '(' | ')' | '<' | '>'));
                    if let Some(to) = to.filter(same) {
                        if !is_plain(&text(&t[value.open..to])) {
                            cuts.push((value.open, to));
                        }
                        continue;
                    }
                }
                if let Some((a, b)) = part_body(t, close + 1).filter(|_| opens) {
                    if !is_plain(&text(&t[a..b])) {
                        cuts.push((a, b));
                    }
                    done = b;
                    i = b;
                    continue;
                }
                named = true;
                continue;
            }
        }
        let value_of_named = named && name == "value";
        if name == "value" && !named {
            pending = Some(Pending { open: from + if opens { escapes + 1 } else { 0 }, escapes, opens });
        }
        // Looked at before the end of the value, which may be far.
        let hex = || t.get(from..from + 32).is_some_and(|start| start.iter().all(char::is_ascii_hexdigit));
        let access = || name.to_lowercase().ends_with("access") && hex() && is_access_key(&name, &text(&t[from..end_of_value(t, from)]));
        if !(value_of_named || is_sensitive_name(&name) || (in_query && is_sensitive_param(&name)) || access()) {
            continue;
        }
        named = false;
        // `token.ts:12`, `auth.example.com:443`
        if t[at] == ':' && !quoted && name.contains('.') && t.get(at + 1).is_some_and(char::is_ascii_digit) {
            continue;
        }
        let w = words(&name);
        if tab && w.len() == 1 && WEAK_NOUNS.contains(&w[0].as_str()) {
            continue; // the head of a table: «Key<TAB>Value»
        }
        let header = w.iter().any(|p| p.contains("cookie") || p.contains("authoriz"));
        // (from, to) of what is masked
        let value = if opens {
            let open = from + escapes;
            (open + 1, end_of_quote(t, open, escapes).unwrap_or(t.len()))
        } else if first == Some('[') || (first == Some('{') && header) {
            let open = from + escapes;
            (open + 1, end_of_group(t, open).unwrap_or(t.len()))
        } else if first == Some('{') {
            continue; // its fields are looked at one by one
        } else if header && !quoted && !in_query {
            (from, (from..t.len()).find(|k| matches!(t[*k], '\r' | '\n')).unwrap_or(t.len()))
        } else {
            let mut to = end_of_value(t, from);
            if SCHEMES.contains(&text(&t[from..to]).to_lowercase().as_str()) && t.get(to) == Some(&' ') {
                to = end_of_value(t, to + 1);
            }
            (from, to)
        };
        let content = text(&t[value.0..value.1]);
        if starts_with(t, value.0, MASK) && !(header && !opens) || is_plain(&content) || is_plain_code(&w, &content) {
            i = i.max(value.1);
            continue;
        }
        cuts.push(value);
        done = value.1;
        // The closing quote is not the start of another name.
        i = i.max(value.1 + usize::from(opens));
    }
    if cuts.is_empty() {
        return t.to_vec();
    }
    let mut out: Vec<char> = Vec::with_capacity(t.len());
    let mut last = 0;
    // A value found from the name after it may have others inside: it comes first and covers them.
    cuts.sort_by_key(|(a, b)| (*a, std::cmp::Reverse(*b)));
    for (a, b) in cuts {
        if a < last {
            continue;
        }
        out.extend_from_slice(&t[last..a]);
        out.extend(MASK.chars());
        last = b;
    }
    out.extend_from_slice(&t[last..]);
    out
}

/// `curl -u user:pass`, also `--user` and `--proxy-user`.
fn mask_curl(s: &str) -> std::borrow::Cow<'_, str> {
    static USER: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let Some(at) = s.find("curl") else { return s.into() };
    let user = USER.get_or_init(|| {
        regex::Regex::new(r#"(\s(?:-[uU][ =]?|--(?:proxy-)?user[ =]))("[^"\n]{0,256}"|'[^'\n]{0,256}'|[^\s"']{1,256})"#).expect("valid pattern")
    });
    let masked = user.replace_all(&s[at..], |found: &regex::Captures| {
        let value = &found[2];
        let quote = value.chars().next().filter(|c| matches!(c, '"' | '\'')).map(String::from).unwrap_or_default();
        let bare = value.trim_matches(['"', '\'']);
        match bare.split_once(':') {
            Some((name, secret)) if !name.is_empty() && !secret.is_empty() => format!("{}{quote}{MASK}{quote}", &found[1]),
            _ => found[0].to_owned(),
        }
    });
    format!("{}{masked}", &s[..at]).into()
}

// ---------------------------------------------------------------------------------------------
// Prose: «Token inválido «abc»», `Bearer abc`

/// Nouns whose quoted companion is the secret itself. The second list only when it looks like one:
/// «Invalid key 'chapters'» is a useful parse error.
const NOUNS: &[&str] = &[
    "token", "contraseña", "password", "passwd", "clave", "secret", "secreto", "otp", "pin", "jwt", "credential", "credentials", "credencial",
    "credenciales", "cookie", "apikey",
];
const WEAK_NOUNS: &[&str] = &["key", "code", "código", "codigo", "session", "sesión", "invite", "invitación"];
const BEARER_WORDS: &[&str] = &[
    "authentication", "authorization", "token", "tokens", "scheme", "header", "required", "invalid", "missing", "expired", "credentials",
    "challenge", "realm",
];

fn mask_prose(t: &[char]) -> Vec<char> {
    let mut out: Vec<char> = Vec::with_capacity(t.len());
    let mut done = 0;
    let mut i = 0;
    let mut previous = String::new();
    // Quotes already known not to close: looking again each time would be quadratic.
    let mut unclosed: Vec<(char, usize)> = Vec::new();
    let letter = |c: char| c.is_ascii_alphabetic() || ('\u{c0}'..='\u{24f}').contains(&c);
    while i < t.len() {
        if !letter(t[i]) {
            i += 1;
            continue;
        }
        let start = i;
        while i < t.len() && letter(t[i]) {
            i += 1;
        }
        let word = if i - start <= 20 { text(&t[start..i]).to_lowercase() } else { String::new() };
        let last = std::mem::replace(&mut previous, word.clone());
        // `Bearer abc…`
        if ["bearer", "basic", "digest", "token", "bot"].contains(&word.as_str()) && t.get(i) == Some(&' ') {
            let mut from = i;
            while from < t.len() && t[from] == ' ' {
                from += 1;
            }
            let mut to = from;
            while to < t.len() && (is_alnum(t[to]) || "._~+/=%-".contains(t[to])) {
                to += 1;
            }
            let value = text(&t[from..to]);
            let digit = value.bytes().any(|b| b.is_ascii_digit());
            let mixed = value.bytes().skip(1).any(|b| b.is_ascii_uppercase()) && value.bytes().any(|b| b.is_ascii_lowercase());
            let plain = BEARER_WORDS.contains(&value.trim_end_matches('.').to_lowercase().as_str());
            if value.len() >= 6 && (digit || mixed || value.len() >= 24 || (word == "bearer" && !plain)) {
                out.extend_from_slice(&t[done..from]);
                out.extend(MASK.chars());
                done = to;
                i = to;
                continue;
            }
        }
        let weak = WEAK_NOUNS.contains(&word.as_str());
        if !weak && !NOUNS.contains(&word.as_str()) {
            continue;
        }
        // Up to three words («is invalid», «inválido») and a colon may stand in between.
        let mut from = i;
        let mut between = 0;
        let mut colon = false;
        let mut unexpected = matches!(last.as_str(), "unexpected" | "expected");
        loop {
            let spaces = from;
            while from < t.len() && t[from] == ' ' {
                from += 1;
            }
            if t.get(from) == Some(&':') && !colon {
                colon = true;
                from += 1;
                continue;
            }
            if from == spaces && from != i && !colon {
                break;
            }
            if colon || between == 3 || !t.get(from).copied().is_some_and(letter) {
                break;
            }
            let word = from;
            while from < t.len() && letter(t[from]) && from - word <= 20 {
                from += 1;
            }
            unexpected |= text(&t[word..from]).to_lowercase() == "inesperado";
            between += 1;
        }
        if from == i || !(t[from - 1] == ' ' || t[from - 1] == ':') {
            continue; // «token's»
        }
        let mut escapes = 0;
        while t.get(from + escapes) == Some(&'\\') {
            escapes += 1;
        }
        let open = from + escapes;
        let quoted = t.get(open).copied().is_some_and(|c| closing(c).is_some());
        let value = if quoted {
            let quote = (t[open], escapes);
            let end = if unclosed.contains(&quote) { None } else { end_of_quote(t, open, escapes) };
            let end = end.unwrap_or_else(|| {
                if !unclosed.contains(&quote) {
                    unclosed.push(quote);
                }
                if weak { end_of_value(t, open + 1) } else { t.len() }
            });
            (open + 1, end)
        } else if colon && between > 0 {
            (from, end_of_value(t, from))
        } else {
            continue;
        };
        let content = text(&t[value.0..value.1]);
        let long = content.chars().count();
        let digit = content.bytes().any(|b| b.is_ascii_digit());
        let secret = if unexpected {
            long >= 20 && digit && !content.contains(' ')
        } else if weak || !quoted {
            (long >= 6 && digit) || (long >= 16 && !content.contains(' '))
        } else {
            content.bytes().any(|b| b.is_ascii_alphanumeric())
        };
        if !secret || is_plain(&content) || content.starts_with(MASK) {
            continue;
        }
        out.extend_from_slice(&t[done..value.0]);
        out.extend(MASK.chars());
        done = value.1;
        i = value.1 + usize::from(quoted);
    }
    out.extend_from_slice(&t[done..]);
    out
}

/// JWTs and random strings without a name.
fn mask_random(t: &[char]) -> Vec<char> {
    let part = |c: char| is_alnum(c) || matches!(c, '_' | '-' | '.');
    let mut out: Vec<char> = Vec::with_capacity(t.len());
    let mut i = 0;
    while i < t.len() {
        if !part(t[i]) {
            out.push(t[i]);
            i += 1;
            continue;
        }
        let start = i;
        while i < t.len() && part(t[i]) {
            i += 1;
        }
        let run = text(&t[start..i]);
        if looks_random(&run) {
            out.extend(shorten(&run).chars());
        } else {
            out.extend_from_slice(&t[start..i]);
        }
    }
    out
}

/// What ends a user name or an address in a URL inside another one: `@ / ? & = # , ; space " ' < >`
/// and line breaks.
const ENCODED_STOPS: &[&str] = &["%40", "%2F", "%3F", "%26", "%3D", "%23", "%2C", "%3B", "%20", "%22", "%27", "%3C", "%3E", "%0A", "%0D"];

/// `user:pass@host:port` and e-mail addresses, also percent-encoded.
fn mask_at(t: &[char]) -> Vec<char> {
    let mut out: Vec<char> = Vec::with_capacity(t.len());
    let mut done = 0;
    for at in 0..t.len() {
        let encoded = t[at] == '%' && starts_with(t, at, "%40");
        if !(t[at] == '@' || encoded) || at < done {
            continue;
        }
        let stop = |c: char| ends_url(c) || matches!(c, '/' | '(' | ')' | '[' | ']' | ',' | ';' | '=' | '&' | '?' | '@');
        let mut start = at;
        while start > done && at - start < 128 && !stop(t[start - 1]) {
            if encoded && start >= done + 3 && t[start - 3] == '%' && ENCODED_STOPS.iter().any(|e| starts_with(t, start - 3, e)) {
                break;
            }
            start -= 1;
        }
        let after = at + if encoded { 3 } else { 1 };
        let mut end = after;
        while end < t.len() && end - at < 254 && (is_alnum(t[end]) || matches!(t[end], '.' | '-')) {
            end += 1;
        }
        let digit = |k: usize| t.get(k).is_some_and(char::is_ascii_digit);
        let port = (t.get(end) == Some(&':') && digit(end + 1)) || (encoded && starts_with(t, end, "%3A") && digit(end + 3));
        while end > after && matches!(t[end - 1], '.' | '-') {
            end -= 1;
        }
        let host = text(&t[after..end]);
        let colon = (start..at).find_map(|i| match t[i] {
            ':' => Some((i, 1)),
            '%' if encoded && starts_with(t, i, "%3A") => Some((i, 3)),
            _ => None,
        });
        if colon.is_some_and(|(c, width)| c > start && c + width < at) && !host.is_empty() && (host.contains('.') || port || host == "localhost") {
            out.extend_from_slice(&t[done..start]);
            out.extend(MASK.chars());
            done = at;
            continue;
        }
        let mut local = at;
        while local > start && (is_alnum(t[local - 1]) || matches!(t[local - 1], '.' | '_' | '%' | '+' | '-')) {
            local -= 1;
        }
        let domain = host.rsplit_once('.').map(|(_, top)| top).unwrap_or_default();
        let file = ["png", "jpg", "jpeg", "webp", "gif", "avif", "svg", "js", "css", "ts", "mjs"].contains(&domain.to_lowercase().as_str());
        if local < at && domain.len() >= 2 && domain.bytes().all(|b| b.is_ascii_alphabetic()) && !file {
            out.extend_from_slice(&t[done..local]);
            out.extend("<email>".chars());
            done = end;
        }
    }
    out.extend_from_slice(&t[done..]);
    out
}

/// Every step, on a text that is already short enough.
fn mask(s: &str, depth: usize) -> String {
    let t = chars(&mask_curl(&text(&mask_urls(&chars(s), depth))));
    text(&mask_at(&mask_random(&mask_prose(&mask_pairs(&t)))))
}

// ---------------------------------------------------------------------------------------------
// Home folder

/// `/home/ana/x`, `/Users/ana/x`, `C:\Users\Ana Gil\x`, `/mnt/c/Users/ana/x` → `~/x`: the name of an account is often the
/// name of a person. A web path (`https://site/home/news`) is left alone.
fn hide_home(t: &[char]) -> Vec<char> {
    let mut out: Vec<char> = Vec::with_capacity(t.len());
    let mut i = 0;
    while i < t.len() {
        let unix = ["/home/", "/Users/", "/var/home/", "/run/media/"].iter().find(|p| t[i] == '/' && t[i..].iter().zip(p.chars()).filter(|(a, b)| **a == *b).count() == p.len());
        let slash = |c: Option<&char>| matches!(c, Some('\\' | '/'));
        let mut user = None;
        if let Some(prefix) = unix {
            let before = &t[..i];
            let boundary = before.last().map_or(true, |c| !(is_name(*c) || matches!(c, '/' | '~' | '%' | '*')) || *c == '.')
                || before.ends_with(&['f', 'i', 'l', 'e', ':', '/', '/']);
            if boundary {
                user = Some(i + prefix.len());
            }
        } else if starts_with(t, i, "/mnt/")
            && t.get(i + 5).is_some_and(char::is_ascii_alphabetic)
            && starts_with(t, i + 6, "/users/")
            && !(i > 0 && (is_name(t[i - 1]) || t[i - 1] == '/'))
        {
            user = Some(i + 13); // the disk of Windows, seen from WSL
        } else if t[i].is_ascii_alphabetic() && !(i > 0 && is_name(t[i - 1])) && t.get(i + 1) == Some(&':') && slash(t.get(i + 2)) {
            let mut k = i + 2;
            while slash(t.get(k)) && k - i < 6 {
                k += 1;
            }
            if starts_with(t, k, "users") && slash(t.get(k + 5)) {
                k += 5;
                while slash(t.get(k)) {
                    k += 1;
                }
                user = Some(k);
            }
        }
        if let Some(from) = user {
            let windows = unix.is_none();
            let ends = |c: char| matches!(c, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '\r' | '\n');
            let mut to = from;
            while to < t.len() && to - from < MAX_NAME && !ends(t[to]) && (windows || !is_ws(t[to])) {
                to += 1;
            }
            if !slash(t.get(to)) {
                to = (from..to).find(|k| is_ws(t[*k]) || matches!(t[*k], '\'' | ',' | ';' | ')' | ']' | '}')).unwrap_or(to);
            }
            if to > from {
                if unix == Some(&"/run/media/") {
                    out.extend_from_slice(&t[i..from]); // a disk is not the home folder
                }
                out.push('~');
                i = to;
                continue;
            }
        }
        out.push(t[i]);
        i += 1;
    }
    out
}

/// The home folder of this account, for paths that do not follow the usual layout.
fn hide_own_home(s: &str) -> String {
    static HOME: std::sync::OnceLock<Vec<String>> = std::sync::OnceLock::new();
    let homes = HOME.get_or_init(|| {
        let home = std::env::var(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).unwrap_or_default();
        let home = home.trim_end_matches(['/', '\\']).to_owned();
        if home.len() < 4 {
            return Vec::new();
        }
        vec![home.replace('\\', "\\\\"), home.replace('\\', "/"), home]
    });
    homes.iter().fold(s.to_owned(), |s, home| if s.contains(home.as_str()) { s.replace(home.as_str(), "~") } else { s })
}

// ---------------------------------------------------------------------------------------------

/// JSON writes `/`, `&` and `=` in other ways too.
fn unescape(s: &str) -> String {
    if !s.contains('\\') {
        return s.to_owned();
    }
    let mut s = s.replace("\\/", "/");
    for (escaped, plain) in [("\\u0026", "&"), ("\\u003d", "="), ("\\u003D", "="), ("\\u002f", "/"), ("\\u002F", "/"), ("\\u003a", ":"), ("\\u003A", ":")] {
        s = s.replace(escaped, plain);
    }
    s
}

/// Free text without credentials, uncut.
pub fn clean_text(raw: &str) -> String {
    let s = unescape(&super::redact::truncate(raw, MAX_INPUT));
    mask(&text(&hide_home(&chars(&hide_own_home(&s)))), 0)
}

/// A URL or a path without credentials. What is neither is treated as text.
pub fn clean_url(raw: &str) -> String {
    let s = super::redact::truncate(raw.trim_matches(is_ws), MAX_INPUT);
    let scheme = s.find(':').filter(|at| is_scheme(&s[..*at]));
    if let Some(at) = scheme {
        if ["data", "blob", "mailto", "tel", "javascript", "about", "magnet", "intent"].contains(&s[..at].to_lowercase().as_str()) {
            return format!("{}:…", &s[..at]); // nothing useful, and possibly personal
        }
    }
    let absolute = scheme.is_some_and(|at| s[at..].starts_with("://"));
    if s.contains(is_ws) || s.contains(['{', '"', '\\']) || (!absolute && scheme.is_some()) || s.to_lowercase().starts_with("file:") {
        return clean_text(&s);
    }
    let s = clean_ref(&hide_own_home(&s), 0);
    text(&mask_at(&mask_random(&mask_prose(&mask_pairs(&chars(&s))))))
}
