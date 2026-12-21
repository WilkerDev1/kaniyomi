//! Process-wide regulator of outgoing traffic: per-host limits and a per-host circuit breaker.
//!
//! Every request to a content site takes a [`Permit`] first and reports the answer through
//! [`Permit::observe`]. When a site asks to slow down (429, `Retry-After`), shows an anti-bot
//! challenge or bans the address, its host enters a *cooldown*: later requests fail at once with a
//! [`Cooldown`] instead of making things worse. Challenges are only detected, never solved.
//!
//! A cooldown that expires leaves the host *half-open*: one request goes through as a trial while the
//! others wait for its result. An answer that is not a block closes the breaker and forgets the
//! strikes, another block opens it again for longer.
//!
//! A host that warned is then asked more slowly ([`Slowness`]) and gets back to normal little by little,
//! as it answers well. Hosts that never warned are not affected.
//!
//! The rules and numbers are the same in `runtime/hostGuard.ts` and in the two `HostGuard.kt`. The tests of
//! all of them read `tests/host-guard-vectors.json`.
//!
//! The user's own machines (loopback, LAN, the configured Suwayomi / sync server) are never limited.

use std::collections::{HashMap, HashSet, VecDeque};
use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, RwLock};
use std::time::Duration;

use axum::http::{header, HeaderMap};
use regex::Regex;
use serde::{Deserialize, Serialize};
use tokio::sync::{Notify, OwnedSemaphorePermit, Semaphore};
use tokio::time::Instant;
use url::Url;

const SECOND: i64 = 1_000;
const MINUTE: i64 = 60 * SECOND;
const HOUR: i64 = 60 * MINUTE;

const MIN_COOLDOWN: i64 = 5 * SECOND;
const MAX_COOLDOWN: i64 = 6 * HOUR;
/// Shorter cooldowns are over before a restart matters.
const PERSIST_OVER: i64 = MINUTE;
/// How long after its cooldown a host that was not tried again keeps its strikes, and its slower pace.
const STRIKE_MEMORY: i64 = 6 * HOUR;

/// Backoff for a 429 without `Retry-After`, and for repeated plain 403 / 503.
const BACKOFF: [i64; 5] = [MINUTE, 2 * MINUTE, 5 * MINUTE, 15 * MINUTE, 30 * MINUTE];
const SOFT_STRIKES: usize = 3;
const SOFT_WINDOW: i64 = MINUTE;

/// Time between two requests for pages to a host that warned, by how many times it did. The normal pace is
/// 4 a second; the last step is the slowest one, so a title still opens in a few seconds.
const SLOW_GAPS: [Duration; 4] =
    [Duration::from_millis(500), Duration::from_millis(1000), Duration::from_millis(2000), Duration::from_millis(4000)];
/// Images go this many times faster than pages, or nobody could read. They also count that much less.
const IMAGE_SPEED: u32 = 4;
/// Pages in a row a host has to answer well to go one step faster.
const RECOVER_AFTER: u32 = 20;

/// How much of an error page is enough to recognise it.
pub const BODY_PREFIX: usize = 4 * 1024;

const COOLDOWNS_FILE: &str = "host-cooldowns.json";
const MANGADEX: &str = "mangadex.org";
/// Where MangaDex redirects clients it wants to verify.
const EDGE_CHALLENGE: &str = "/edge/challenge";
const MAX_IDLE_HOSTS: usize = 512;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrafficClass {
    /// Pages and API calls.
    Document,
    /// Covers and reader pages.
    Image,
    Download,
    /// Health checks.
    Probe,
    /// Video playback: never limited, it only respects a cooldown already active.
    Media,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CooldownReason {
    RateLimited,
    Challenge,
    Blocked,
}

impl CooldownReason {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::RateLimited => "rate_limited",
            Self::Challenge => "challenge",
            Self::Blocked => "blocked",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        [Self::RateLimited, Self::Challenge, Self::Blocked]
            .into_iter()
            .find(|reason| reason.as_str() == raw)
    }

    fn describe(self, host: &str) -> String {
        match self {
            Self::RateLimited => {
                format!("{host} pidió ir más despacio. Kaniyomi hace una pausa antes de volver a intentarlo.")
            }
            Self::Challenge => format!(
                "{host} pide una verificación anti-bot, que Kaniyomi no intenta saltarse. Prueba de nuevo más tarde."
            ),
            Self::Blocked => format!("{host} bloqueó temporalmente esta conexión. Prueba de nuevo más tarde."),
        }
    }
}

/// `HostCooldown` in `shared/types.ts`. Displayed as `[cooldown host=… until=… reason=…] <message>`,
/// the form every error takes on its way to the interface.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Cooldown {
    pub host: String,
    /// Unix milliseconds.
    pub until: i64,
    pub reason: CooldownReason,
    #[serde(default)]
    pub strikes: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub http_status: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

impl Cooldown {
    pub fn message(&self) -> String {
        self.message.clone().unwrap_or_else(|| self.reason.describe(&self.host))
    }

    /// Finds the `[cooldown …]` mark in an error of the Android plugin or of the local proxy.
    pub fn parse(text: &str) -> Option<Self> {
        static MARK: OnceLock<Regex> = OnceLock::new();
        let mark = MARK.get_or_init(|| {
            Regex::new(r"\[cooldown host=(\S+) until=(\d+) reason=(\w+)\]\s*([^\n]*)").expect("valid regex")
        });
        let found = mark.captures(text)?;
        Some(Self {
            host: found[1].to_owned(),
            until: found[2].parse().ok()?,
            reason: CooldownReason::parse(&found[3])?,
            strikes: 1,
            http_status: None,
            message: Some(found[4].trim().to_owned()).filter(|message| !message.is_empty()),
        })
    }

    /// Status the local proxy answers with.
    pub fn proxy_status(&self) -> u16 {
        if self.reason == CooldownReason::RateLimited {
            429
        } else {
            503
        }
    }

    pub fn retry_after_secs(&self) -> i64 {
        ((self.until - crate::models::now_ms() + SECOND - 1) / SECOND).max(1)
    }

    /// Value of `X-Kaniyomi-Cooldown`.
    pub fn header_value(&self) -> String {
        format!("{};{}", self.until, self.reason.as_str())
    }
}

impl fmt::Display for Cooldown {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "[cooldown host={} until={} reason={}] {}",
            self.host,
            self.until,
            self.reason.as_str(),
            self.message()
        )
    }
}

impl From<Cooldown> for String {
    fn from(cooldown: Cooldown) -> Self {
        cooldown.to_string()
    }
}

/// `HostHealthEvent` in `shared/types.ts`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostHealthEvent {
    pub host: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cooldown: Option<Cooldown>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cleared: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub http_status: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    pub checked_at: i64,
}

pub type HealthSink = Arc<dyn Fn(HostHealthEvent) + Send + Sync>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClearMode {
    /// End the cooldown but keep the strikes: one request decides.
    Trial,
    /// Forget everything about the host.
    Reset,
}

// ----------------------------------------------------------------------------- hosts

/// Budget and cooldown key of a URL: lowercase host without `www.`, plus any non-default port. Every
/// `*.mangadex.org` host is one key, because MangaDex limits the address and not the subdomain.
pub fn normalize_host(url: &Url) -> Option<String> {
    let host = url.host_str()?.trim_end_matches('.').to_ascii_lowercase();
    let host = host.strip_prefix("www.").unwrap_or(&host);
    if host.is_empty() {
        return None;
    }
    if host == MANGADEX || host.ends_with(".mangadex.org") {
        return Some(MANGADEX.into());
    }
    Some(match url.port() {
        Some(port) => format!("{host}:{port}"),
        None => host.to_owned(),
    })
}

/// [`normalize_host`] for a bare host or a URL typed or stored as text.
pub fn parse_host(raw: &str) -> Option<String> {
    let raw = raw.trim();
    let url = if raw.contains("://") { Url::parse(raw) } else { Url::parse(&format!("https://{raw}")) };
    normalize_host(&url.ok()?)
}

/// Loopback, private networks and names that only resolve inside one.
fn is_local(url: &Url) -> bool {
    let v4 = |ip: std::net::Ipv4Addr| {
        let [a, b, ..] = ip.octets();
        // 100.64.0.0/10 is carrier-grade NAT, the range of Tailscale and similar private networks.
        ip.is_loopback() || ip.is_private() || ip.is_link_local() || ip.is_unspecified() || (a == 100 && b & 0xc0 == 64)
    };
    match url.host() {
        Some(url::Host::Ipv4(ip)) => v4(ip),
        Some(url::Host::Ipv6(ip)) => {
            let first = ip.segments()[0];
            ip.is_loopback()
                || ip.is_unspecified()
                || first & 0xfe00 == 0xfc00
                || first & 0xffc0 == 0xfe80
                || ip.to_ipv4_mapped().is_some_and(v4)
        }
        Some(url::Host::Domain(name)) => {
            let name = name.trim_end_matches('.').to_ascii_lowercase();
            !name.contains('.')
                || [".localhost", ".local", ".lan", ".home.arpa", ".internal"]
                    .iter()
                    .any(|suffix| name.ends_with(suffix))
        }
        None => false,
    }
}

// ----------------------------------------------------------------------------- classification

/// `Retry-After` as milliseconds from now: seconds or an HTTP date.
fn parse_retry_after(value: &str, now: i64) -> Option<i64> {
    let value = value.trim();
    if !value.is_empty() && value.bytes().all(|digit| digit.is_ascii_digit()) {
        // Too many digits for a number are still a very long wait.
        return Some((value.parse::<u64>().unwrap_or(u64::MAX).min(MAX_COOLDOWN as u64) as i64) * SECOND);
    }
    let date = httpdate::parse_http_date(value).ok()?;
    let at = date.duration_since(std::time::UNIX_EPOCH).ok()?.as_millis() as i64;
    Some((at - now).max(0))
}

/// The pause a response asks for, between 5 s and 6 h.
pub fn retry_after_ms(headers: &HeaderMap, now: i64) -> Option<i64> {
    let text = |name: &str| headers.get(name).and_then(|value| value.to_str().ok());
    let standard = text("retry-after").and_then(|value| parse_retry_after(value, now));
    // MangaDex: the UNIX second when the limit resets. It comes in successful answers too.
    let mangadex = text("x-ratelimit-retry-after")
        .and_then(|value| value.trim().parse::<i64>().ok())
        .map(|at| (at.saturating_mul(SECOND) - now).max(0));
    standard
        .max(mangadex)
        .map(|wait| wait.clamp(MIN_COOLDOWN, MAX_COOLDOWN))
}

/// Error 1006, 1007, 1008, 1106 (address banned) or 1020 (firewall rule) of Cloudflare.
fn is_cloudflare_ban(body: &str) -> bool {
    static TAGS: OnceLock<Regex> = OnceLock::new();
    static CODE: OnceLock<Regex> = OnceLock::new();
    let tags = TAGS.get_or_init(|| Regex::new(r"<[^>]*>").expect("valid regex"));
    let code = CODE.get_or_init(|| {
        Regex::new(r#"(?i)\berror(?:[\s_:"'-]|code)*(?:1006|1007|1008|1106|1020)\b"#).expect("valid regex")
    });
    code.is_match(&tags.replace_all(body, " "))
}

fn is_challenge_page(body: &str) -> bool {
    static PAGE: OnceLock<Regex> = OnceLock::new();
    PAGE.get_or_init(|| {
        let markers = r"<title>\s*(?:just a moment|attention required)|cf-chl-|_cf_chl_opt|/cdn-cgi/challenge-platform/";
        Regex::new(&format!("(?i){markers}")).expect("valid regex")
    })
    .is_match(body)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Verdict {
    /// The host is answering us.
    Open,
    /// Says nothing about limits: a server error, a hotlink 403.
    Neutral,
    /// Could be about this one page. It takes several to pause the host.
    Suspicious(CooldownReason),
    Block(CooldownReason, Option<i64>),
}

fn classify(class: TrafficClass, url: &Url, status: u16, headers: &HeaderMap, body: &[u8], now: i64) -> Verdict {
    let has = |name: &str, needle: &str| {
        headers
            .get(name)
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| value.to_ascii_lowercase().contains(needle))
    };
    let retry_after = || retry_after_ms(headers, now);
    if url.path().contains(EDGE_CHALLENGE) || ((300..400).contains(&status) && has("location", EDGE_CHALLENGE)) {
        return Verdict::Block(CooldownReason::Challenge, None);
    }
    if status == 429 {
        return Verdict::Block(CooldownReason::RateLimited, retry_after());
    }
    if matches!(status, 403 | 503) {
        let body = String::from_utf8_lossy(&body[..body.len().min(BODY_PREFIX)]);
        if status == 403 && is_cloudflare_ban(&body) {
            return Verdict::Block(CooldownReason::Blocked, retry_after());
        }
        // `Server: cloudflare` is not enough: it also signs the errors of the sites behind it, such as a
        // chapter that needs an account, a maintenance page or an image that expired.
        let is_page = !["json", "image/", "video/", "audio/"].iter().any(|kind| has("content-type", kind));
        if has("cf-mitigated", "challenge") || (is_page && is_challenge_page(&body)) {
            return Verdict::Block(CooldownReason::Challenge, retry_after());
        }
        if status == 503 && headers.contains_key(header::RETRY_AFTER) {
            return Verdict::Block(CooldownReason::RateLimited, retry_after());
        }
        return match (class, status) {
            (TrafficClass::Document, 403) => Verdict::Suspicious(CooldownReason::Blocked),
            (TrafficClass::Document, _) => Verdict::Suspicious(CooldownReason::RateLimited),
            _ => Verdict::Neutral,
        };
    }
    if has("cf-mitigated", "challenge") {
        return Verdict::Block(CooldownReason::Challenge, retry_after());
    }
    if status >= 500 {
        Verdict::Neutral
    } else {
        Verdict::Open
    }
}

/// Length of the pause number `strikes` in a row when the site does not say it.
fn backoff_of(reason: CooldownReason, strikes: u32) -> i64 {
    let before = strikes.saturating_sub(1).min(16);
    let doubling = |first: i64, cap: i64| (first << before).min(cap);
    match reason {
        CooldownReason::RateLimited => BACKOFF[(before as usize).min(BACKOFF.len() - 1)],
        CooldownReason::Challenge => doubling(10 * MINUTE, 2 * HOUR),
        CooldownReason::Blocked => doubling(30 * MINUTE, 6 * HOUR),
    }
}

// ----------------------------------------------------------------------------- state

/// At most `max` starts in any `span`.
struct Window {
    max: usize,
    span: Duration,
    starts: VecDeque<Instant>,
}

impl Window {
    fn new(max: usize, span: Duration) -> Self {
        Self { max, span, starts: VecDeque::with_capacity(max) }
    }

    /// Books the next free start.
    fn reserve(&mut self, now: Instant) -> Instant {
        let at = if self.starts.len() < self.max {
            now
        } else {
            let oldest = self.starts.pop_front().expect("window has starts");
            now.max(oldest + self.span)
        };
        self.starts.push_back(at);
        at
    }
}

/// How much slower than usual a host that warned is asked. Level 0 is the normal pace.
#[derive(Default)]
struct Slowness {
    level: usize,
    /// Good answers since the last change of level. A page is worth [`IMAGE_SPEED`] images.
    credit: u32,
    forget_at: i64,
    /// Last start booked for pages and for images, which do not wait for each other.
    last: [Option<Instant>; 2],
}

impl Slowness {
    fn is_file(class: TrafficClass) -> bool {
        matches!(class, TrafficClass::Image | TrafficClass::Download)
    }

    /// Goes to `level` if it was faster. `from` is when the memory of it starts to count.
    fn raise_to(&mut self, level: usize, from: i64) {
        self.level = level.clamp(self.level, SLOW_GAPS.len());
        self.credit = 0;
        self.forget_at = from + STRIKE_MEMORY;
    }

    fn answered(&mut self, class: TrafficClass) {
        if self.level == 0 || class == TrafficClass::Media {
            return;
        }
        self.credit += if Self::is_file(class) { 1 } else { IMAGE_SPEED };
        if self.credit >= RECOVER_AFTER * IMAGE_SPEED {
            self.level -= 1;
            self.credit = 0;
        }
    }

    /// Books the next start, which is `now` at the normal pace.
    fn book(&mut self, class: TrafficClass, now: Instant) -> Instant {
        if self.level == 0 || class == TrafficClass::Media {
            return now;
        }
        let gap = SLOW_GAPS[self.level - 1] / if Self::is_file(class) { IMAGE_SPEED } else { 1 };
        let last = &mut self.last[usize::from(Self::is_file(class))];
        *last.insert(last.map_or(now, |last| now.max(last + gap)))
    }
}

#[derive(Clone)]
struct Slots {
    document: Arc<Semaphore>,
    image: Arc<Semaphore>,
    download: Arc<Semaphore>,
    probe: Arc<Semaphore>,
}

struct Breaker {
    until: i64,
    set_at: i64,
    /// Position in [`HostGuard::sequence`]; requests admitted before it are late.
    sequence: u64,
    reason: CooldownReason,
    strikes: u32,
    http_status: Option<u16>,
    trial: bool,
}

impl Breaker {
    /// Keeps the pause at its intended length when the clock was moved back.
    fn fix_clock(&mut self, now: i64) {
        if self.set_at > now {
            self.until = now + (self.until - self.set_at).clamp(0, MAX_COOLDOWN);
            self.set_at = now;
        }
        self.until = self.until.min(now + MAX_COOLDOWN);
    }

    fn cooldown(&self, host: &str) -> Cooldown {
        Cooldown {
            host: host.to_owned(),
            until: self.until,
            reason: self.reason,
            strikes: self.strikes,
            http_status: self.http_status,
            message: Some(self.reason.describe(host)),
        }
    }
}

struct Host {
    slots: Slots,
    requests: Window,
    /// MangaDex allows 40 calls a minute to `/at-home/server`.
    at_home: Window,
    suspicious: VecDeque<i64>,
    breaker: Option<Breaker>,
    slow: Slowness,
    /// It has answered well since the app started, so a challenge is about how it was asked.
    worked: bool,
}

impl Default for Host {
    fn default() -> Self {
        let slots = |permits| Arc::new(Semaphore::new(permits));
        Self {
            slots: Slots { document: slots(3), image: slots(5), download: slots(2), probe: slots(1) },
            requests: Window::new(4, Duration::from_secs(1)),
            at_home: Window::new(30, Duration::from_secs(60)),
            suspicious: VecDeque::new(),
            breaker: None,
            slow: Slowness::default(),
            worked: false,
        }
    }
}

impl Host {
    /// Forgets old strikes, and keeps up with changes of the clock.
    fn refresh(&mut self, now: i64) {
        if let Some(breaker) = self.breaker.as_mut() {
            breaker.fix_clock(now);
            if now - breaker.until >= STRIKE_MEMORY {
                self.breaker = None;
            }
        }
        if self.slow.level > 0 && now >= self.slow.forget_at {
            self.slow = Slowness::default();
        }
    }

    /// Cooldown in force, if any.
    fn active(&mut self, host: &str, now: i64) -> Option<Cooldown> {
        self.refresh(now);
        let breaker = self.breaker.as_ref()?;
        (breaker.until > now).then(|| breaker.cooldown(host))
    }

    /// A pause that was learned from elsewhere (the disk, the extension host) starts here.
    fn learn(&mut self, breaker: Breaker) {
        if breaker.reason == CooldownReason::RateLimited {
            self.slow.raise_to(breaker.strikes as usize, breaker.until);
        }
        self.breaker = Some(breaker);
    }

    fn is_idle(&self) -> bool {
        self.breaker.is_none()
            && self.slow.level == 0
            && [&self.slots.document, &self.slots.image, &self.slots.download, &self.slots.probe]
                .iter()
                .all(|slots| Arc::strong_count(slots) == 1)
    }
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct SavedCooldown {
    set_at: i64,
    #[serde(flatten)]
    cooldown: Cooldown,
}

pub struct HostGuard {
    hosts: Mutex<HashMap<String, Host>>,
    own_hosts: RwLock<HashSet<String>>,
    /// Health checks running at once, whatever the host.
    probes: Arc<Semaphore>,
    /// Orders admissions and cooldowns without depending on the clock.
    sequence: AtomicU64,
    /// Wakes whoever waits for a trial or for the end of a cooldown.
    changed: Notify,
    file: Option<PathBuf>,
    /// What the file has.
    saved: Mutex<String>,
    sink: OnceLock<HealthSink>,
    #[cfg(test)]
    clock_skew: std::sync::atomic::AtomicI64,
}

impl HostGuard {
    /// With a `data_dir`, long cooldowns survive a restart.
    pub fn new(data_dir: Option<&Path>) -> Arc<Self> {
        let guard = Self {
            hosts: Mutex::default(),
            own_hosts: RwLock::default(),
            probes: Arc::new(Semaphore::new(3)),
            sequence: AtomicU64::new(0),
            changed: Notify::new(),
            file: data_dir.map(|dir| dir.join(COOLDOWNS_FILE)),
            saved: Mutex::default(),
            sink: OnceLock::new(),
            #[cfg(test)]
            clock_skew: Default::default(),
        };
        guard.load(guard.now());
        Arc::new(guard)
    }

    /// Where cooldown changes are reported. Only the first call counts.
    pub fn set_sink(&self, sink: HealthSink) {
        let _ = self.sink.set(sink);
    }

    /// Servers of the user outside the LAN (Suwayomi, sync), which are never limited.
    pub fn set_own_servers<'a>(&self, urls: impl IntoIterator<Item = &'a str>) {
        let own: HashSet<String> = urls.into_iter().filter_map(parse_host).collect();
        self.lock().retain(|host, _| !own.contains(host));
        *self.own_hosts.write().unwrap_or_else(|e| e.into_inner()) = own;
        self.changed.notify_waiters();
    }

    pub fn own_hosts(&self) -> Vec<String> {
        self.own_hosts.read().unwrap_or_else(|e| e.into_inner()).iter().cloned().collect()
    }

    fn now(&self) -> i64 {
        #[cfg(test)]
        let skew = self.clock_skew.load(Ordering::SeqCst);
        #[cfg(not(test))]
        let skew = 0;
        crate::models::now_ms() + skew
    }

    fn lock(&self) -> MutexGuard<'_, HashMap<String, Host>> {
        self.hosts.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn next_sequence(&self) -> u64 {
        self.sequence.fetch_add(1, Ordering::SeqCst) + 1
    }

    /// `None` for hosts that are never limited.
    pub fn key_of(&self, url: &Url) -> Option<String> {
        let key = normalize_host(url).filter(|_| !is_local(url))?;
        let own = self.own_hosts.read().unwrap_or_else(|e| e.into_inner()).contains(&key);
        (!own).then_some(key)
    }

    /// Cooldown in force for a URL.
    pub fn active(&self, url: &Url) -> Option<Cooldown> {
        self.active_host(&self.key_of(url)?)
    }

    pub fn active_host(&self, key: &str) -> Option<Cooldown> {
        self.lock().get_mut(key)?.active(key, self.now())
    }

    /// Every cooldown in force.
    pub fn cooldowns(&self) -> Vec<Cooldown> {
        let now = self.now();
        self.export().into_iter().filter(|cooldown| cooldown.until > now).collect()
    }

    /// Every host with strikes, also those whose cooldown is over and wait for a trial.
    pub fn export(&self) -> Vec<Cooldown> {
        let now = self.now();
        let mut all: Vec<_> = self
            .lock()
            .iter_mut()
            .filter_map(|(host, state)| {
                state.refresh(now);
                Some(state.breaker.as_ref()?.cooldown(host))
            })
            .collect();
        all.sort_by(|a, b| a.host.cmp(&b.host));
        all
    }

    // ------------------------------------------------------------------------- admission

    /// Waits for a free slot of the host, or fails at once while it is in cooldown.
    pub async fn acquire(self: &Arc<Self>, url: &Url, class: TrafficClass) -> Result<Permit, Cooldown> {
        let mut permit = Permit {
            guard: self.clone(),
            key: self.key_of(url),
            class,
            sequence: 0,
            trial: AtomicBool::new(false),
            _slot: None,
            _probe: None,
        };
        let Some(key) = permit.key.clone() else {
            permit.sequence = self.next_sequence();
            return Ok(permit);
        };
        let now = self.now();
        let slots = {
            let mut hosts = self.lock();
            if hosts.len() > MAX_IDLE_HOSTS {
                hosts.retain(|_, host| !host.is_idle());
            }
            let host = hosts.entry(key.clone()).or_default();
            if let Some(cooldown) = host.active(&key, now) {
                return Err(cooldown);
            }
            host.slots.clone()
        };
        // Outside the slots: this wait can be long and must not hold back the rest of the API.
        if class == TrafficClass::Document && key == MANGADEX && url.path().starts_with("/at-home/server") {
            self.pace(&key, |host| &mut host.at_home).await?;
        }
        if class == TrafficClass::Probe {
            permit._probe = self.probes.clone().acquire_owned().await.ok();
        }
        let slots = match class {
            TrafficClass::Document => Some(slots.document),
            TrafficClass::Image => Some(slots.image),
            TrafficClass::Download => Some(slots.download),
            TrafficClass::Probe => Some(slots.probe),
            TrafficClass::Media => None,
        };
        if let Some(slots) = slots {
            permit._slot = slots.acquire_owned().await.ok();
        }
        if matches!(class, TrafficClass::Document | TrafficClass::Probe) {
            self.pace(&key, |host| &mut host.requests).await?;
        }
        self.admit(&key, &mut permit).await?;
        Ok(permit)
    }

    async fn pace(&self, key: &str, window: fn(&mut Host) -> &mut Window) -> Result<(), Cooldown> {
        let start = {
            let mut hosts = self.lock();
            let host = hosts.entry(key.to_owned()).or_default();
            if let Some(cooldown) = host.active(key, self.now()) {
                return Err(cooldown);
            }
            window(host).reserve(Instant::now())
        };
        tokio::time::sleep_until(start).await;
        Ok(())
    }

    /// The last step before sending: one trial after a pause, and then the pace the host allows.
    async fn admit(&self, key: &str, permit: &mut Permit) -> Result<(), Cooldown> {
        let mut start = None;
        loop {
            let changed = self.changed.notified();
            tokio::pin!(changed);
            changed.as_mut().enable();
            let turn = {
                let mut hosts = self.lock();
                let host = hosts.entry(key.to_owned()).or_default();
                if let Some(cooldown) = host.active(key, self.now()) {
                    return Err(cooldown);
                }
                let now = Instant::now();
                match host.breaker.as_mut() {
                    Some(breaker) if permit.class != TrafficClass::Media => {
                        if !breaker.trial {
                            breaker.trial = true;
                            host.slow.last = [Some(now); 2];
                            permit.trial.store(true, Ordering::SeqCst);
                            permit.sequence = self.next_sequence();
                            return Ok(());
                        }
                        None
                    }
                    _ => {
                        let at = *start.get_or_insert_with(|| host.slow.book(permit.class, now));
                        if at <= now {
                            permit.sequence = self.next_sequence();
                            return Ok(());
                        }
                        Some(at)
                    }
                }
            };
            match turn {
                Some(at) => {
                    let _ = tokio::time::timeout_at(at, changed).await;
                }
                None => changed.await,
            }
        }
    }

    /// Returns when the cooldown of a host is over or someone cleared it.
    pub async fn wait_for_host(&self, key: &str) {
        loop {
            let changed = self.changed.notified();
            tokio::pin!(changed);
            changed.as_mut().enable();
            let Some(cooldown) = self.active_host(key) else { return };
            // In steps, because timers stop while a laptop or phone sleeps.
            let wait = (cooldown.until - self.now()).clamp(10, 15 * SECOND) as u64;
            let _ = tokio::time::timeout(Duration::from_millis(wait), changed).await;
        }
    }

    // ------------------------------------------------------------------------- results

    fn record(&self, key: &str, class: TrafficClass, sequence: u64, verdict: Verdict, status: u16) -> Option<Cooldown> {
        let now = self.now();
        let mut hosts = self.lock();
        let host = hosts.entry(key.to_owned()).or_default();
        host.refresh(now);
        // Sent before the current cooldown started, so its result is old news.
        let late = host.breaker.as_ref().is_some_and(|breaker| breaker.sequence > sequence);
        let (reason, asked, suspicious) = match verdict {
            Verdict::Neutral => return None,
            Verdict::Open => {
                if late {
                    return None;
                }
                host.suspicious.clear();
                host.worked = true;
                if host.breaker.take().is_none() {
                    host.slow.answered(class);
                    return None;
                }
                // Those that waited for this trial do not go out all at once.
                host.slow.raise_to(1, now);
                drop(hosts);
                self.cleared(key, Some("online"), Some(status));
                return None;
            }
            Verdict::Suspicious(reason) => {
                if late {
                    return host.active(key, now);
                }
                if host.breaker.is_none() {
                    host.suspicious.retain(|at| (0..SOFT_WINDOW).contains(&(now - at)));
                    host.suspicious.push_back(now);
                    if host.suspicious.len() < SOFT_STRIKES {
                        return None;
                    }
                }
                (reason, None, true)
            }
            Verdict::Block(reason, asked) => {
                if late {
                    // One burst is one strike, but the longest wait it asked for counts.
                    let breaker = host.breaker.as_mut()?;
                    let until = now + asked.unwrap_or(0);
                    if until <= breaker.until + SECOND {
                        return host.active(key, now);
                    }
                    breaker.until = until;
                    let cooldown = breaker.cooldown(key);
                    drop(hosts);
                    self.started(&cooldown);
                    return Some(cooldown);
                }
                (reason, asked, false)
            }
        };
        host.suspicious.clear();
        let strikes = host.breaker.as_ref().map_or(0, |breaker| breaker.strikes).saturating_add(1);
        let pause = match reason {
            _ if suspicious => backoff_of(CooldownReason::RateLimited, strikes),
            CooldownReason::RateLimited => asked.unwrap_or(backoff_of(reason, strikes)),
            _ => backoff_of(reason, strikes).max(asked.unwrap_or(0)),
        };
        let until = now + pause.clamp(MIN_COOLDOWN, MAX_COOLDOWN);
        // A site that refuses everyone from the first request does so at any pace.
        if !suspicious && (reason == CooldownReason::RateLimited || host.worked) {
            host.slow.raise_to(host.slow.level + 1, until);
        }
        let breaker = host.breaker.insert(Breaker {
            until,
            set_at: now,
            sequence: self.next_sequence(),
            reason,
            strikes,
            http_status: Some(status),
            trial: false,
        });
        let cooldown = breaker.cooldown(key);
        drop(hosts);
        log::warn!("[host-guard] {key}: {} for {} s (HTTP {status})", reason.as_str(), pause / SECOND);
        self.started(&cooldown);
        Some(cooldown)
    }

    fn started(&self, cooldown: &Cooldown) {
        self.publish(HostHealthEvent {
            host: cooldown.host.clone(),
            cooldown: Some(cooldown.clone()),
            cleared: None,
            status: Some("cooldown"),
            http_status: cooldown.http_status,
            message: Some(cooldown.message()),
            checked_at: self.now(),
        });
    }

    fn cleared(&self, host: &str, status: Option<&'static str>, http_status: Option<u16>) {
        self.publish(HostHealthEvent {
            host: host.to_owned(),
            cooldown: None,
            cleared: Some(true),
            status,
            http_status,
            message: None,
            checked_at: self.now(),
        });
    }

    fn publish(&self, event: HostHealthEvent) {
        self.changed.notify_waiters();
        self.save();
        if let Some(sink) = self.sink.get() {
            sink(event);
        }
    }

    /// Ends the cooldown of one host, or of all of them.
    pub fn clear(&self, host: Option<&str>, mode: ClearMode) {
        let now = self.now();
        let mut cleared = Vec::new();
        for (key, state) in self.lock().iter_mut() {
            if host.is_some_and(|host| host != key) {
                continue;
            }
            if mode == ClearMode::Reset {
                state.suspicious.clear();
                state.slow = Slowness::default();
                if state.breaker.take().is_some() {
                    cleared.push(key.clone());
                }
            } else if let Some(breaker) = state.breaker.as_mut().filter(|breaker| breaker.until > now) {
                breaker.until = now;
                cleared.push(key.clone());
            }
        }
        for key in cleared {
            self.cleared(&key, None, None);
        }
    }

    // ------------------------------------------------------------------------- extension host

    /// A cooldown detected by the extension host, which makes its own requests.
    pub fn import(&self, cooldown: Cooldown) {
        let now = self.now();
        let Some(key) = Url::parse(&format!("https://{}", cooldown.host))
            .ok()
            .and_then(|url| self.key_of(&url))
        else {
            return;
        };
        if cooldown.until <= now {
            return;
        }
        let mut hosts = self.lock();
        let host = hosts.entry(key.clone()).or_default();
        if host.active(&key, now).is_some_and(|current| current.until >= cooldown.until) {
            return;
        }
        let previous = host.breaker.as_ref().map_or(0, |breaker| breaker.strikes);
        let breaker = Breaker {
            until: cooldown.until.clamp(now + SECOND, now + MAX_COOLDOWN),
            set_at: now,
            sequence: self.next_sequence(),
            reason: cooldown.reason,
            strikes: cooldown.strikes.max(previous).max(1),
            http_status: cooldown.http_status,
            trial: false,
        };
        let cooldown = breaker.cooldown(&key);
        host.learn(breaker);
        drop(hosts);
        self.started(&cooldown);
    }

    /// The extension host got an answer from a host that was waiting for a trial.
    pub fn import_cleared(&self, host: &str) {
        let now = self.now();
        let mut hosts = self.lock();
        let Some(state) = hosts.get_mut(host) else { return };
        if state.active(host, now).is_none() && state.breaker.take().is_some() {
            drop(hosts);
            self.cleared(host, Some("online"), None);
        }
    }

    // ------------------------------------------------------------------------- persistence

    fn load(&self, now: i64) {
        let Some(text) = self.file.as_ref().and_then(|file| std::fs::read_to_string(file).ok()) else {
            return;
        };
        let saved: Vec<SavedCooldown> = match serde_json::from_str(&text) {
            Ok(saved) => saved,
            Err(error) => {
                log::warn!("[host-guard] ignoring {COOLDOWNS_FILE}: {error}");
                return;
            }
        };
        *self.saved.lock().unwrap_or_else(|e| e.into_inner()) = text;
        let mut hosts = self.lock();
        for SavedCooldown { set_at, cooldown } in saved {
            let Some(key) = parse_host(&cooldown.host) else { continue };
            let mut breaker = Breaker {
                until: cooldown.until,
                set_at,
                sequence: 0,
                reason: cooldown.reason,
                strikes: cooldown.strikes.max(1),
                http_status: cooldown.http_status,
                trial: false,
            };
            breaker.fix_clock(now);
            if now - breaker.until < STRIKE_MEMORY {
                hosts.entry(key).or_default().learn(breaker);
            }
        }
    }

    fn save(&self) {
        let Some(file) = &self.file else { return };
        let mut saved = self.saved.lock().unwrap_or_else(|e| e.into_inner());
        let mut rows: Vec<_> = self
            .lock()
            .iter()
            .filter_map(|(host, state)| {
                let breaker = state.breaker.as_ref()?;
                // A cooldown ended by hand keeps its strikes.
                (breaker.until - breaker.set_at > PERSIST_OVER || breaker.strikes > 1)
                    .then(|| SavedCooldown { set_at: breaker.set_at, cooldown: breaker.cooldown(host) })
            })
            .collect();
        rows.sort_by(|a, b| a.cooldown.host.cmp(&b.cooldown.host));
        if rows.is_empty() && saved.is_empty() {
            return;
        }
        let Ok(text) = serde_json::to_string(&rows) else { return };
        if *saved == text {
            return;
        }
        match write_atomically(file, &text) {
            Ok(()) => *saved = text,
            Err(error) => log::warn!("[host-guard] cannot save {COOLDOWNS_FILE}: {error}"),
        }
    }
}

fn write_atomically(file: &Path, text: &str) -> std::io::Result<()> {
    use std::io::Write;
    let dir = file.parent().unwrap_or(Path::new("."));
    std::fs::create_dir_all(dir)?;
    let mut temp = tempfile::NamedTempFile::new_in(dir)?;
    temp.write_all(text.as_bytes())?;
    temp.flush()?;
    temp.persist(file).map_err(|error| error.error)?;
    Ok(())
}

// ----------------------------------------------------------------------------- permit

/// The right to make one request. Keep it until the body was read.
///
/// Dropping it without [`observe`](Permit::observe) (no connection, timeout, canceled) says nothing
/// about the host: being offline never counts as a strike.
pub struct Permit {
    guard: Arc<HostGuard>,
    key: Option<String>,
    class: TrafficClass,
    sequence: u64,
    trial: AtomicBool,
    _slot: Option<OwnedSemaphorePermit>,
    _probe: Option<OwnedSemaphorePermit>,
}

impl fmt::Debug for Permit {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Permit").field("key", &self.key).field("class", &self.class).finish()
    }
}

impl Permit {
    /// Reports an HTTP answer. `url` is the final one, after redirects, and `body` can be just the
    /// beginning ([`BODY_PREFIX`]).
    ///
    /// Returns the cooldown that explains the failure: one this answer started or extended, or the one
    /// of a host it redirects to.
    pub fn observe(&self, url: &Url, status: u16, headers: &HeaderMap, body: &[u8]) -> Option<Cooldown> {
        let guard = &self.guard;
        let verdict = classify(self.class, url, status, headers, body, guard.now());
        let answered = guard.key_of(url);
        let mut cooldown = None;
        if answered != self.key {
            // The host we asked answered with a redirect; the result belongs to the one after it.
            if let Some(key) = &self.key {
                guard.record(key, self.class, self.sequence, Verdict::Open, 302);
            }
        }
        if let Some(key) = &answered {
            cooldown = guard.record(key, self.class, self.sequence, verdict, status);
        }
        self.release_trial();
        if cooldown.is_none() && (300..400).contains(&status) {
            cooldown = headers
                .get(header::LOCATION)
                .and_then(|location| url.join(location.to_str().ok()?).ok())
                .and_then(|target| guard.active(&target));
        }
        cooldown
    }

    fn release_trial(&self) {
        if !self.trial.swap(false, Ordering::SeqCst) {
            return;
        }
        if let Some(key) = &self.key {
            if let Some(breaker) = self.guard.lock().get_mut(key).and_then(|host| host.breaker.as_mut()) {
                if breaker.sequence < self.sequence {
                    breaker.trial = false;
                }
            }
        }
        self.guard.changed.notify_waiters();
    }
}

impl Drop for Permit {
    fn drop(&mut self) {
        self.release_trial();
    }
}

/// Follows up to 10 redirects, but stops before an anti-bot page and before hosts in cooldown. The
/// answer is then the redirect itself, which [`Permit::observe`] understands.
pub fn redirect_policy(guard: Arc<HostGuard>) -> reqwest::redirect::Policy {
    reqwest::redirect::Policy::custom(move |attempt| {
        if attempt.previous().len() > 10 {
            attempt.error("too many redirects")
        } else if attempt.url().path().contains(EDGE_CHALLENGE) || guard.active(attempt.url()).is_some() {
            attempt.stop()
        } else {
            attempt.follow()
        }
    })
}

/// Beginning of an error page, to recognise it. A body that stalls or breaks is not a problem.
pub async fn error_prefix(response: &mut reqwest::Response) -> Vec<u8> {
    let mut body = Vec::new();
    let _ = tokio::time::timeout(Duration::from_secs(5), async {
        while body.len() < BODY_PREFIX {
            match response.chunk().await {
                Ok(Some(chunk)) => body.extend_from_slice(&chunk),
                _ => break,
            }
        }
    })
    .await;
    body.truncate(BODY_PREFIX);
    body
}

/// A random wait up to `max`, so retries do not line up.
pub fn jitter(max: Duration) -> Duration {
    use std::hash::{BuildHasher, Hasher};
    // `RandomState` is seeded by the system.
    let random = std::collections::hash_map::RandomState::new().build_hasher().finish();
    max.mul_f64((random % 1_000) as f64 / 1_000.0)
}

// ----------------------------------------------------------------------------- tests

#[cfg(test)]
mod tests {
    use super::*;
    use TrafficClass::*;

    const SITE: &str = "https://site.test/a";

    impl HostGuard {
        pub(crate) fn advance(&self, ms: i64) {
            self.clock_skew.fetch_add(ms, Ordering::SeqCst);
            self.changed.notify_waiters();
        }

        /// The pace runs on the real clock: the tests of other things would only take longer.
        pub(crate) fn forget_pace(&self) {
            self.lock().values_mut().for_each(|host| host.slow = Slowness::default());
        }
    }

    fn url(raw: &str) -> Url {
        Url::parse(raw).unwrap()
    }

    fn headers(pairs: &[(&str, &str)]) -> HeaderMap {
        pairs
            .iter()
            .map(|(name, value)| {
                (axum::http::HeaderName::from_bytes(name.as_bytes()).unwrap(), value.parse().unwrap())
            })
            .collect()
    }

    async fn answer(
        guard: &Arc<HostGuard>,
        class: TrafficClass,
        target: &str,
        status: u16,
        response: &[(&str, &str)],
        body: &str,
    ) -> Option<Cooldown> {
        let target = url(target);
        let permit = guard.acquire(&target, class).await.unwrap();
        permit.observe(&target, status, &headers(response), body.as_bytes())
    }

    /// Length of a cooldown that just started.
    fn pause(guard: &HostGuard, cooldown: &Cooldown) -> i64 {
        // Rounded: some milliseconds passed since it started.
        (cooldown.until - guard.now() + 500) / SECOND
    }

    #[test]
    fn hosts_are_normalized_and_mangadex_shares_one_key() {
        for (raw, key) in [
            ("https://WWW.Site.test/x", "site.test"),
            ("https://site.test:443/", "site.test"),
            ("http://site.test:8080/", "site.test:8080"),
            ("https://mangadex.org/", "mangadex.org"),
            ("https://api.mangadex.org/manga", "mangadex.org"),
            ("https://uploads.mangadex.org/covers/a.jpg", "mangadex.org"),
            ("https://abc.mangadex.network/data/1.png", "abc.mangadex.network"),
            ("https://notmangadex.org/", "notmangadex.org"),
        ] {
            assert_eq!(normalize_host(&url(raw)).as_deref(), Some(key), "{raw}");
        }
        assert_eq!(parse_host(" www.Site.test ").as_deref(), Some("site.test"));
        assert_eq!(parse_host("https://site.test/a").as_deref(), Some("site.test"));
        assert_eq!(parse_host(""), None);
    }

    #[tokio::test]
    async fn own_machines_are_never_limited() {
        let guard = HostGuard::new(None);
        guard.set_own_servers(["https://suwa.example/suwayomi"]);
        for own in [
            "http://127.0.0.1:4567/",
            "http://localhost/",
            "http://[::1]:80/",
            "http://10.0.0.4/",
            "http://172.20.1.1/",
            "http://192.168.1.10:4567/",
            "http://100.100.3.2/",
            "http://[fd00::1]/",
            "http://naski:8787/",
            "http://server.local/",
            "https://suwa.example/suwayomi/api/graphql",
        ] {
            assert_eq!(answer(&guard, Document, own, 429, &[("retry-after", "600")], "").await, None, "{own}");
            // More than any limit, all held at once.
            let target = url(own);
            let mut held = Vec::new();
            for _ in 0..20 {
                held.push(guard.acquire(&target, Document).await.unwrap());
            }
        }
        assert!(guard.cooldowns().is_empty());
        for public in ["http://8.8.8.8/", "http://172.32.0.1/", "http://100.128.0.1/", "https://localhost.evil.test/"] {
            assert!(guard.key_of(&url(public)).is_some(), "{public}");
        }
    }

    #[tokio::test]
    async fn a_429_uses_retry_after_in_seconds_or_as_a_date() {
        let guard = HostGuard::new(None);
        let started = answer(&guard, Image, SITE, 429, &[("retry-after", "120")], "").await.unwrap();
        assert_eq!((started.reason, started.strikes), (CooldownReason::RateLimited, 1));
        assert_eq!((started.http_status, pause(&guard, &started)), (Some(429), 120));
        let refused = guard.acquire(&url("https://www.site.test/other"), Document).await.unwrap_err();
        assert_eq!(refused, started);
        let text = refused.to_string();
        assert!(
            text.starts_with(&format!("[cooldown host=site.test until={} reason=rate_limited] site.test ", started.until)),
            "{text}"
        );
        let parsed = Cooldown::parse(&format!("java.io.IOException: {text}")).unwrap();
        assert_eq!((parsed.to_string(), Cooldown::parse("HTTP 429")), (text, None));
        // Other hosts go on.
        assert!(guard.acquire(&url("https://other.test/"), Document).await.is_ok());

        let date = std::time::SystemTime::now() + Duration::from_secs(300);
        let date = httpdate::fmt_http_date(date);
        let started = answer(&guard, Document, "https://date.test/", 429, &[("retry-after", &date)], "").await.unwrap();
        assert!((298..=301).contains(&pause(&guard, &started)), "{started:?}");

        // Between 5 s and 6 h, whatever the server says.
        for (host, value, expected) in [
            ("zero", "0", 5),
            ("past", "Wed, 21 Oct 2015 07:28:00 GMT", 5),
            ("huge", "99999999999", 6 * 3600),
            ("garbage", "soon", 60),
        ] {
            let target = format!("https://{host}.test/");
            let started = answer(&guard, Document, &target, 429, &[("retry-after", value)], "").await.unwrap();
            assert_eq!(pause(&guard, &started), expected, "{value}");
        }
    }

    #[tokio::test]
    async fn mangadex_says_when_its_limit_resets_as_a_unix_second() {
        let guard = HostGuard::new(None);
        let reset = (guard.now() / SECOND + 90).to_string();
        let limit = [("x-ratelimit-retry-after", reset.as_str())];
        // The header also comes in good answers.
        assert_eq!(answer(&guard, Document, "https://api.mangadex.org/ping", 200, &limit, "").await, None);
        let started = answer(&guard, Document, "https://api.mangadex.org/manga", 429, &limit, "").await.unwrap();
        assert!((88..=90).contains(&pause(&guard, &started)), "{started:?}");
        // One address, one budget.
        for other in ["https://mangadex.org/", "https://uploads.mangadex.org/covers/a.jpg"] {
            assert_eq!(guard.acquire(&url(other), Image).await.unwrap_err().host, "mangadex.org");
        }
    }

    #[tokio::test]
    async fn edge_challenge_redirects_and_cloudflare_challenges_are_detected() {
        let guard = HostGuard::new(None);
        let gate = [("location", "https://mangadex.org/edge/challenge?to=%2F")];
        let started = answer(&guard, Probe, "https://api.mangadex.org/ping", 302, &gate, "").await.unwrap();
        assert_eq!((started.reason, pause(&guard, &started)), (CooldownReason::Challenge, 600));

        // A client that followed the redirect ends in the page, with a 200.
        let guard = HostGuard::new(None);
        let permit = guard.acquire(&url("https://api.mangadex.org/ping"), Document).await.unwrap();
        let page = url("https://mangadex.org/edge/challenge");
        let started = permit.observe(&page, 200, &HeaderMap::new(), b"<html>").unwrap();
        assert_eq!(started.reason, CooldownReason::Challenge);

        for (host, class, status, response, body) in [
            ("a", Image, 403, vec![("cf-mitigated", "challenge")], ""),
            ("b", Document, 403, vec![("server", "cloudflare")], "<title>Attention Required! | Cloudflare</title>"),
            ("c", Document, 503, vec![("content-type", "text/html")], r#"<script src="/cdn-cgi/challenge-platform/h/b">"#),
            ("d", Download, 403, vec![], "<html><title>Just a moment...</title>"),
        ] {
            let started = answer(&guard, class, &format!("https://{host}.test/"), status, &response, body).await.unwrap();
            assert_eq!((started.reason, pause(&guard, &started)), (CooldownReason::Challenge, 600), "{host}");
        }
        // An ordinary redirect is an ordinary answer.
        assert_eq!(answer(&guard, Document, SITE, 302, &[("location", "/login")], "").await, None);
    }

    #[tokio::test]
    async fn errors_of_a_site_behind_cloudflare_are_not_a_challenge() {
        for (status, kind, body, reason) in [
            (403, "application/json", r#"{"message":"login required"}"#, CooldownReason::Blocked),
            (403, "application/json", r#"{"message":"see <title>Just a moment"}"#, CooldownReason::Blocked),
            (403, "text/html", "<title>Members only</title>", CooldownReason::Blocked),
            (503, "text/html; charset=utf-8", "<html><title>Maintenance</title>", CooldownReason::RateLimited),
        ] {
            let guard = HostGuard::new(None);
            let response = [("server", "cloudflare"), ("content-type", kind)];
            for _ in 0..2 {
                assert_eq!(answer(&guard, Document, SITE, status, &response, body).await, None, "{body}");
            }
            // Like any other plain error, three in a minute are a short pause.
            let started = answer(&guard, Document, SITE, status, &response, body).await.unwrap();
            assert_eq!((started.reason, pause(&guard, &started)), (reason, 60), "{body}");
        }
    }

    #[tokio::test]
    async fn cloudflare_bans_are_detected_in_the_page() {
        let guard = HostGuard::new(None);
        let html = r#"<h1><span class="cf-error-type">Error</span> <span class="cf-error-code">1020</span></h1>"#;
        for (host, body) in [("a", "error code: 1006"), ("b", html), ("c", "<p>Error code <b>1106</b>"), ("e", r#"{"error_code":1020}"#)] {
            let target = format!("https://{host}.test/");
            let started = answer(&guard, Image, &target, 403, &[("server", "cloudflare")], body).await.unwrap();
            assert_eq!((started.reason, pause(&guard, &started)), (CooldownReason::Blocked, 1800), "{body}");
        }
        // 1015 is a rate limit, and it comes as a 429.
        let limited = answer(&guard, Image, "https://d.test/", 429, &[], "error code: 1015").await.unwrap();
        assert_eq!(limited.reason, CooldownReason::RateLimited);
        // The number alone is not a ban, nor one after the beginning of the page.
        let late = format!("{}error code: 1020", " ".repeat(BODY_PREFIX));
        for body in ["1020 chapters", "error code: 10201", late.as_str()] {
            assert_eq!(answer(&guard, Image, SITE, 403, &[], body).await, None);
        }
    }

    #[tokio::test]
    async fn ordinary_errors_never_start_a_cooldown() {
        let guard = HostGuard::new(None);
        for _ in 0..10 {
            for status in [404, 410, 500, 502, 504] {
                for class in [Image, Download, Media] {
                    assert_eq!(answer(&guard, class, SITE, status, &[("server", "cloudflare")], "").await, None);
                }
            }
            // Hotlink protection or an expired token, also when the CDN is Cloudflare.
            for class in [Image, Media] {
                for response in [vec![], vec![("server", "cloudflare")]] {
                    assert_eq!(answer(&guard, class, SITE, 403, &response, "<html>Forbidden").await, None);
                }
            }
        }
        for status in [404, 500, 502, 504] {
            assert_eq!(answer(&guard, Document, SITE, status, &[], "").await, None);
        }
        // No answer at all: no network, DNS, TLS, timeout.
        for _ in 0..30 {
            drop(guard.acquire(&url(SITE), Image).await.unwrap());
        }
        assert!(guard.export().is_empty());
    }

    #[tokio::test]
    async fn plain_403_and_503_need_three_strikes_in_a_minute() {
        let guard = HostGuard::new(None);
        assert_eq!(answer(&guard, Document, SITE, 403, &[], "").await, None);
        assert_eq!(answer(&guard, Document, SITE, 503, &[], "").await, None);
        guard.advance(MINUTE);
        assert_eq!(answer(&guard, Document, SITE, 403, &[], "").await, None);
        assert_eq!(answer(&guard, Document, SITE, 403, &[], "").await, None);
        // A page that loads means the others were about themselves.
        assert_eq!(answer(&guard, Document, SITE, 200, &[], "").await, None);
        assert_eq!(answer(&guard, Document, SITE, 403, &[], "").await, None);
        assert_eq!(answer(&guard, Document, SITE, 403, &[], "").await, None);
        let started = answer(&guard, Document, SITE, 403, &[], "").await.unwrap();
        assert_eq!((started.reason, pause(&guard, &started)), (CooldownReason::Blocked, 60));
        // With Retry-After the first 503 is enough.
        let started = answer(&guard, Image, "https://b.test/", 503, &[("retry-after", "30")], "").await.unwrap();
        assert_eq!((started.reason, pause(&guard, &started)), (CooldownReason::RateLimited, 30));
    }

    #[tokio::test]
    async fn late_results_neither_clear_nor_escalate_a_cooldown() {
        let guard = HostGuard::new(None);
        let target = url(SITE);
        let mut burst = Vec::new();
        for _ in 0..4 {
            burst.push(guard.acquire(&target, Image).await.unwrap());
        }
        let started = burst[0].observe(&target, 429, &HeaderMap::new(), b"").unwrap();
        burst[1].observe(&target, 200, &HeaderMap::new(), b"");
        assert_eq!(guard.active(&target), Some(started.clone()));
        assert_eq!(burst[2].observe(&target, 429, &HeaderMap::new(), b""), Some(started));
        let longer = burst[3].observe(&target, 429, &headers(&[("retry-after", "600")]), b"").unwrap();
        assert_eq!((longer.strikes, pause(&guard, &longer)), (1, 600));
        // Still late when the cooldown is already over.
        guard.advance(601 * SECOND);
        burst[1].observe(&target, 200, &HeaderMap::new(), b"");
        assert_eq!(guard.export().len(), 1);
    }

    #[tokio::test]
    async fn blocks_escalate_and_one_good_answer_forgets_them() {
        let guard = HostGuard::new(None);
        for minutes in [1, 2, 5, 15, 30, 30] {
            let started = answer(&guard, Document, SITE, 429, &[], "").await.unwrap();
            assert_eq!(pause(&guard, &started), minutes * 60);
            guard.advance(minutes * MINUTE + 1);
        }
        assert_eq!(answer(&guard, Document, SITE, 404, &[], "").await, None);
        assert!(guard.export().is_empty());
        assert_eq!(answer(&guard, Document, SITE, 429, &[], "").await.unwrap().strikes, 1);

        for (target, response, body, expected) in [
            ("https://c.test/", vec![("cf-mitigated", "challenge")], "", vec![10, 20, 40, 80, 120, 120]),
            ("https://b.test/", vec![], "error code: 1020", vec![30, 60, 120, 240, 360, 360]),
        ] {
            for minutes in expected {
                let started = answer(&guard, Image, target, 403, &response, body).await.unwrap();
                assert_eq!(pause(&guard, &started), minutes * 60);
                guard.advance(minutes * MINUTE + 1);
            }
        }
    }

    #[tokio::test]
    async fn one_trial_decides_for_everyone_who_waits() {
        let guard = HostGuard::new(None);
        let target = url(SITE);
        answer(&guard, Image, SITE, 429, &[], "").await.unwrap();
        guard.advance(MINUTE + 1);
        assert!(guard.cooldowns().is_empty());
        let trial = guard.acquire(&target, Image).await.unwrap();
        let waiting = || {
            let (guard, target) = (guard.clone(), target.clone());
            tokio::spawn(async move { guard.acquire(&target, Image).await })
        };
        let (a, b) = (waiting(), waiting());
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert!(!a.is_finished() && !b.is_finished());

        // Lost connection: someone else tries, without a strike.
        drop(trial);
        let (a, b) = match tokio::time::timeout(Duration::from_secs(5), futures_util::future::select(a, b)).await.unwrap() {
            futures_util::future::Either::Left((first, rest)) => (first, rest),
            futures_util::future::Either::Right((first, rest)) => (first, rest),
        };
        let trial = a.unwrap().unwrap();
        assert!(!b.is_finished());
        let again = trial.observe(&target, 429, &HeaderMap::new(), b"").unwrap();
        assert_eq!((again.strikes, pause(&guard, &again)), (2, 120));
        assert_eq!(b.await.unwrap().unwrap_err(), again);

        guard.advance(2 * MINUTE + 1);
        let trial = guard.acquire(&target, Image).await.unwrap();
        let waiter = waiting();
        trial.observe(&target, 200, &HeaderMap::new(), b"");
        assert!(tokio::time::timeout(Duration::from_secs(5), waiter).await.unwrap().unwrap().is_ok());
        assert!(guard.export().is_empty());
    }

    #[tokio::test]
    async fn the_user_can_ask_for_a_trial_or_a_reset() {
        let guard = HostGuard::new(None);
        let events = Arc::new(Mutex::new(Vec::new()));
        let seen = events.clone();
        guard.set_sink(Arc::new(move |event| seen.lock().unwrap().push(serde_json::to_value(event).unwrap())));
        let challenge = [("cf-mitigated", "challenge")];
        answer(&guard, Document, SITE, 403, &challenge, "").await.unwrap();
        answer(&guard, Document, "https://other.test/", 403, &challenge, "").await.unwrap();

        guard.clear(Some("site.test"), ClearMode::Trial);
        assert_eq!(guard.cooldowns().len(), 1);
        let again = answer(&guard, Document, SITE, 403, &challenge, "").await.unwrap();
        assert_eq!((again.strikes, pause(&guard, &again)), (2, 1200));
        guard.clear(Some("site.test"), ClearMode::Reset);
        assert_eq!(answer(&guard, Document, SITE, 403, &challenge, "").await.unwrap().strikes, 1);
        guard.clear(None, ClearMode::Reset);
        assert!(guard.export().is_empty());

        let events = events.lock().unwrap();
        assert_eq!(events[0]["host"], "site.test");
        assert_eq!(events[0]["status"], "cooldown");
        assert_eq!(events[0]["cooldown"]["reason"], "challenge");
        assert_eq!(events[0]["cooldown"]["httpStatus"], 403);
        assert_eq!(events[2]["cleared"], true);
        assert!(events[2].get("cooldown").is_none());
        let cleared = events.iter().filter(|event| event["cleared"] == true).count();
        assert_eq!((events.len(), cleared), (8, 4));
    }

    #[tokio::test]
    async fn long_cooldowns_survive_a_restart_and_a_clock_change() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join(COOLDOWNS_FILE);
        let guard = HostGuard::new(Some(dir.path()));
        answer(&guard, Document, "https://short.test/", 429, &[("retry-after", "30")], "").await.unwrap();
        assert!(!file.exists());
        let long = answer(&guard, Document, SITE, 429, &[("retry-after", "3600")], "").await.unwrap();
        assert_eq!(HostGuard::new(Some(dir.path())).cooldowns(), std::slice::from_ref(&long));

        // Saved by a clock that was ahead: it lasts what it had to last, not a year.
        let year = 365 * 24 * HOUR;
        let row = |set_at: i64, until: i64| {
            serde_json::json!([{ "host": "site.test", "setAt": set_at, "until": until, "reason": "blocked", "strikes": 3 }])
                .to_string()
        };
        let now = crate::models::now_ms();
        std::fs::write(&file, row(now + year, now + year + HOUR)).unwrap();
        let reloaded = HostGuard::new(Some(dir.path()));
        assert_eq!(pause(&reloaded, &reloaded.cooldowns()[0]), 3600);
        std::fs::write(&file, row(now - 1, now + year)).unwrap();
        let reloaded = HostGuard::new(Some(dir.path()));
        assert_eq!(pause(&reloaded, &reloaded.cooldowns()[0]), 6 * 3600);

        // The clock goes back while the app runs.
        reloaded.advance(-year);
        assert_eq!(pause(&reloaded, &reloaded.cooldowns()[0]), 6 * 3600);

        // Over, but its strikes still count; a day later they do not.
        std::fs::write(&file, row(now - HOUR, now - MINUTE)).unwrap();
        let reloaded = HostGuard::new(Some(dir.path()));
        assert!(reloaded.cooldowns().is_empty());
        assert_eq!(reloaded.export()[0].strikes, 3);
        std::fs::write(&file, row(now - 25 * HOUR, now - 24 * HOUR)).unwrap();
        assert!(HostGuard::new(Some(dir.path())).export().is_empty());

        guard.clear(None, ClearMode::Reset);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "[]");
        std::fs::write(&file, "not json").unwrap();
        assert!(HostGuard::new(Some(dir.path())).export().is_empty());
        let names: Vec<_> = std::fs::read_dir(dir.path()).unwrap().map(|entry| entry.unwrap().file_name()).collect();
        assert_eq!(names, [COOLDOWNS_FILE], "no temporary files left");
    }

    #[tokio::test]
    async fn each_class_has_its_own_slots_per_host() {
        let guard = HostGuard::new(None);
        let target = url(SITE);
        for (class, max) in [(Document, 3), (Image, 5), (Download, 2), (Probe, 1)] {
            let mut held = Vec::new();
            for _ in 0..max {
                held.push(guard.acquire(&target, class).await.unwrap());
            }
            let next = guard.acquire(&target, class);
            assert!(tokio::time::timeout(Duration::from_millis(1200), next).await.is_err(), "{class:?}");
            assert!(guard.acquire(&url("https://other.test/"), class).await.is_ok());
            held.pop();
            let next = guard.acquire(&target, class);
            assert!(tokio::time::timeout(Duration::from_secs(5), next).await.is_ok(), "{class:?}");
        }
        // Three probes at once in total.
        let mut held = Vec::new();
        for host in ["a", "b", "c"] {
            held.push(guard.acquire(&url(&format!("https://{host}.test/")), Probe).await.unwrap());
        }
        let fourth = guard.acquire(&target, Probe);
        assert!(tokio::time::timeout(Duration::from_millis(50), fourth).await.is_err());
        // Playback is not limited.
        let mut held = Vec::new();
        for _ in 0..50 {
            held.push(guard.acquire(&target, Media).await.unwrap());
        }
    }

    #[tokio::test(start_paused = true)]
    async fn requests_are_paced() {
        let guard = HostGuard::new(None);
        let started = Instant::now();
        let mut starts = Vec::new();
        for _ in 0..9 {
            drop(guard.acquire(&url("https://api.mangadex.org/manga"), Document).await.unwrap());
            starts.push(started.elapsed());
        }
        for window in starts.windows(5) {
            assert!(window[4] - window[0] >= Duration::from_secs(1), "{starts:?}");
        }
        // `/at-home/server` has its own budget, and waiting for it does not stop the rest.
        let started = Instant::now();
        for _ in 0..30 {
            drop(guard.acquire(&url("https://api.mangadex.org/at-home/server/1"), Document).await.unwrap());
        }
        assert!(started.elapsed() < Duration::from_secs(10));
        let waiting: Vec<_> = (0..4)
            .map(|_| {
                let guard = guard.clone();
                tokio::spawn(async move {
                    drop(guard.acquire(&url("https://api.mangadex.org/at-home/server/1"), Document).await.unwrap());
                })
            })
            .collect();
        tokio::time::sleep(Duration::from_secs(2)).await;
        drop(guard.acquire(&url("https://api.mangadex.org/manga"), Document).await.unwrap());
        assert!(started.elapsed() < Duration::from_secs(15));
        for task in waiting {
            task.await.unwrap();
        }
        assert!(started.elapsed() >= Duration::from_secs(60));
    }

    #[tokio::test]
    async fn a_redirect_is_judged_by_the_host_that_answered() {
        let guard = HostGuard::new(None);
        let permit = guard.acquire(&url(SITE), Image).await.unwrap();
        let cdn = url("https://cdn.test/1.jpg");
        assert_eq!(permit.observe(&cdn, 429, &HeaderMap::new(), b"").unwrap().host, "cdn.test");
        assert!(guard.active(&url(SITE)).is_none());
        // Next time the redirect is not followed, and that explains the failure.
        let stopped = answer(&guard, Image, SITE, 302, &[("location", "https://cdn.test/2.jpg")], "").await;
        assert_eq!(stopped.unwrap().host, "cdn.test");
    }

    #[tokio::test]
    async fn cooldowns_of_the_extension_host_are_shared() {
        let guard = HostGuard::new(None);
        let cooldown = |until: i64| Cooldown {
            host: "site.test".into(),
            until,
            reason: CooldownReason::Challenge,
            strikes: 2,
            http_status: Some(403),
            message: None,
        };
        let until = guard.now() + 10 * MINUTE;
        guard.import(cooldown(until));
        assert_eq!((guard.cooldowns()[0].until, guard.cooldowns()[0].strikes), (until, 2));
        guard.import(cooldown(until - MINUTE));
        assert_eq!(guard.cooldowns()[0].until, until);
        guard.import_cleared("site.test");
        assert_eq!(guard.cooldowns().len(), 1, "a cooldown in force needs a trial first");
        guard.advance(10 * MINUTE);
        guard.import_cleared("site.test");
        assert!(guard.export().is_empty());
        guard.import(Cooldown { host: "127.0.0.1".into(), ..cooldown(guard.now() + MINUTE) });
        assert!(guard.export().is_empty());
    }

    // The rules every runtime shares.

    fn vectors() -> serde_json::Value {
        serde_json::from_str(include_str!("../../tests/host-guard-vectors.json")).unwrap()
    }

    fn list(value: &serde_json::Value) -> &[serde_json::Value] {
        value.as_array().map_or(&[], Vec::as_slice)
    }

    fn class_of(row: &serde_json::Value) -> TrafficClass {
        if row["class"] == "image" { Image } else { Document }
    }

    fn headers_of(row: &serde_json::Value, now: i64) -> HeaderMap {
        let mut headers = HeaderMap::new();
        for (name, value) in row["headers"].as_object().into_iter().flatten() {
            let value = value.as_str().unwrap();
            let in_seconds = |start| Some(value.strip_prefix(start)?.strip_suffix('}')?.parse::<i64>().unwrap());
            let at = |secs: i64| now / SECOND + secs;
            let value = if let Some(secs) = in_seconds("{unix+") {
                at(secs).to_string()
            } else if let Some(secs) = in_seconds("{date+") {
                httpdate::fmt_http_date(std::time::UNIX_EPOCH + Duration::from_secs(at(secs) as u64))
            } else {
                value.to_owned()
            };
            headers.insert(axum::http::HeaderName::from_bytes(name.as_bytes()).unwrap(), value.parse().unwrap());
        }
        headers
    }

    #[test]
    fn the_limits_are_those_of_every_runtime() {
        let host = Host::default();
        let gaps: Vec<_> = SLOW_GAPS.iter().map(|gap| gap.as_millis() as u64).collect();
        let window = |window: &Window| serde_json::json!({ "max": window.max, "span": window.span.as_millis() as u64 });
        let own = serde_json::json!({
            "minCooldown": MIN_COOLDOWN,
            "maxCooldown": MAX_COOLDOWN,
            "strikeMemory": STRIKE_MEMORY,
            "persistOver": PERSIST_OVER,
            "backoff": BACKOFF,
            "challenge": [backoff_of(CooldownReason::Challenge, 1), backoff_of(CooldownReason::Challenge, 99)],
            "blocked": [backoff_of(CooldownReason::Blocked, 1), backoff_of(CooldownReason::Blocked, 99)],
            "softStrikes": SOFT_STRIKES,
            "softWindow": SOFT_WINDOW,
            "bodyPrefix": BODY_PREFIX,
            "documentsAtOnce": host.slots.document.available_permits(),
            "imagesAtOnce": host.slots.image.available_permits(),
            "requests": window(&host.requests),
            "atHome": window(&host.at_home),
            "slowGaps": gaps,
            "imageSpeed": IMAGE_SPEED,
            "recoverAfter": RECOVER_AFTER,
        });
        assert_eq!(own, vectors()["limits"]);
    }

    #[test]
    fn answers_mean_the_same_in_every_runtime() {
        let now = 1_800_000_000_000;
        for row in list(&vectors()["answers"]) {
            let body = row["body"].as_str().unwrap_or_default().as_bytes();
            let status = row["status"].as_u64().unwrap() as u16;
            let verdict = classify(class_of(row), &url("https://site.example/a"), status, &headers_of(row, now), body, now);
            let expected = match row["is"].as_str().unwrap() {
                "open" => Verdict::Open,
                "neutral" => Verdict::Neutral,
                "suspicious" => Verdict::Suspicious(CooldownReason::parse(row["reason"].as_str().unwrap()).unwrap()),
                reason => Verdict::Block(CooldownReason::parse(reason).unwrap(), row["wait"].as_i64()),
            };
            assert_eq!(verdict, expected, "{}", row["name"]);
        }
    }

    impl HostGuard {
        fn slowness(&self, key: &str) -> u64 {
            self.lock().get_mut(key).map_or(0, |host| {
                host.refresh(self.now());
                host.slow.level as u64
            })
        }
    }

    // With the clock of tokio paused, waiting for a turn takes no time.
    #[tokio::test(start_paused = true)]
    async fn a_host_that_warns_goes_through_the_same_steps_in_every_runtime() {
        for timeline in list(&vectors()["timelines"]) {
            let guard = HostGuard::new(None);
            let target = url(SITE);
            for (index, step) in list(&timeline["steps"]).iter().enumerate() {
                let at = format!("{}, step {index}", timeline["name"]);
                guard.advance(step["after"].as_i64().unwrap_or(0));
                match step["do"].as_str() {
                    Some("trial") => guard.clear(None, ClearMode::Trial),
                    Some(_) => guard.clear(None, ClearMode::Reset),
                    None => {}
                }
                for _ in 0..step["times"].as_u64().unwrap_or(1) {
                    let permit = guard.acquire(&target, class_of(step)).await.unwrap_or_else(|error| panic!("{at}: {error}"));
                    let status = step["status"].as_u64().unwrap() as u16;
                    let cooldown = permit.observe(&target, status, &headers_of(step, guard.now()), b"");
                    let found = cooldown.map(|cooldown| (pause(&guard, &cooldown) * SECOND, u64::from(cooldown.strikes)));
                    assert_eq!(found, step["pause"].as_i64().zip(step["strikes"].as_u64()), "{at}");
                }
                assert_eq!(Some(guard.slowness("site.test")), step["slow"].as_u64(), "{at}");
            }
        }
    }

    #[tokio::test(start_paused = true)]
    async fn after_a_pause_one_goes_first_and_the_others_follow_at_the_pace_of_the_host() {
        for row in list(&vectors()["paces"]) {
            let (guard, target, class) = (HostGuard::new(None), url(SITE), class_of(row));
            for _ in 0..row["warnings"].as_u64().unwrap() {
                answer(&guard, class, SITE, 429, &[("retry-after", "60")], "").await.unwrap();
                guard.advance(MINUTE + 1);
            }
            tokio::time::sleep(Duration::from_secs(60)).await;
            let trial = guard.acquire(&target, class).await.unwrap();
            let since = Instant::now();
            let expected: Vec<_> = list(&row["starts"]).iter().map(|start| start.as_u64().unwrap()).collect();
            let waiting: Vec<_> = expected
                .iter()
                .map(|_| {
                    let (guard, target) = (guard.clone(), target.clone());
                    tokio::spawn(async move {
                        drop(guard.acquire(&target, class).await.unwrap());
                        since.elapsed().as_millis() as u64
                    })
                })
                .collect();
            tokio::time::sleep(Duration::from_millis(10)).await;
            assert!(waiting.iter().all(|task| !task.is_finished()), "{row}");
            trial.observe(&target, 200, &HeaderMap::new(), b"");
            let mut starts = Vec::new();
            for task in waiting {
                starts.push(task.await.unwrap());
            }
            starts.sort_unstable();
            for (start, expected) in starts.iter().zip(&expected) {
                assert!((*expected..expected + 5).contains(start), "{row}: {starts:?}");
            }
            // Playback goes on: a slow video stops.
            let before = Instant::now();
            for _ in 0..20 {
                drop(guard.acquire(&target, Media).await.unwrap());
            }
            assert_eq!(before.elapsed(), Duration::ZERO);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_host_without_warnings_keeps_its_pace() {
        let guard = HostGuard::new(None);
        answer(&guard, Document, "https://other.test/", 429, &[], "").await.unwrap();
        let started = Instant::now();
        for _ in 0..4 {
            answer(&guard, Document, SITE, 200, &[], "").await;
        }
        for _ in 0..200 {
            answer(&guard, Image, SITE, 200, &[], "").await;
        }
        assert_eq!(started.elapsed(), Duration::ZERO);
        assert_eq!(guard.slowness("site.test"), 0);
    }

    #[tokio::test]
    async fn a_pause_learned_from_elsewhere_also_slows_the_host_down() {
        let dir = tempfile::tempdir().unwrap();
        let guard = HostGuard::new(Some(dir.path()));
        answer(&guard, Document, SITE, 429, &[("retry-after", "600")], "").await.unwrap();
        assert_eq!(HostGuard::new(Some(dir.path())).slowness("site.test"), 1);

        let paused = |host: &str, reason, strikes| Cooldown {
            host: host.into(),
            until: guard.now() + MINUTE,
            reason,
            strikes,
            http_status: None,
            message: None,
        };
        guard.import(paused("a.test", CooldownReason::RateLimited, 9));
        guard.import(paused("b.test", CooldownReason::Challenge, 3));
        assert_eq!((guard.slowness("a.test"), guard.slowness("b.test")), (4, 0));
    }

    #[tokio::test]
    async fn waiting_for_a_host_ends_when_it_is_cleared() {
        let guard = HostGuard::new(None);
        answer(&guard, Download, SITE, 429, &[("retry-after", "3600")], "").await.unwrap();
        let waiting = tokio::spawn({
            let guard = guard.clone();
            async move { guard.wait_for_host("site.test").await }
        });
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert!(!waiting.is_finished());
        guard.clear(Some("site.test"), ClearMode::Trial);
        tokio::time::timeout(Duration::from_secs(5), waiting).await.unwrap().unwrap();
    }
}
