# Kaniyomi verification suite

Fast, dependency-free scripts (Node ≥ 20 + `tsx`, already in devDependencies). Run them from the repo root.

## 1. Contract check (offline, ~1 s)

```sh
npx tsx tests/verify-contracts.mts
```

It checks three things:

| Section | What it checks |
| --- | --- |
| **API parity** | Every method in `KaniyomiApi` (`shared/types.ts`) is implemented in `src-tauri/src/bridge.js`, which invokes the matching `snake_case` command. It is also implemented in `src/lib/mockApi.ts`. The command is registered in `generate_handler![…]` (`src-tauri/src/lib.rs`) and has a `#[tauri::command]` fn. |
| **Extensions** | The 13 built-in sources (8 manga + 5 anime) from `extensions/{manga,anime}/index.ts` are loaded at runtime. Each needs a unique kebab-case `id`, an https `baseUrl` with no trailing slash, and a valid `lang` that matches the `-xx` suffix of its id. Each needs an entry in `MANGA_/ANIME_EXTENSION_FILES` whose file exists and declares that id. The `*_SHARED_FILES` paths must exist. |
| **URL defaults** | `DEFAULT_SUWAYOMI_URL` and `DEFAULT_ANIME_BRIDGE_URL` (Rust and TS) and `DEFAULT_SYNC_SERVER_URL` must resolve to `https://kaniyomi.ishiroart.com`. The mock settings must match the real defaults. No product code may use `http://127.0.0.1:4567`, `http://localhost:4567` or `http://naski:8787` as a default (that is a failure). The same URL in user-facing copy is only a warning. Explicit `LAN_*` constants, code comments and `#[cfg(test)]` code are allowed. |

Flags:

- `--wait=120` re-checks API parity every 5 s for up to 120 s before it reports. Use it while other agents or branches are still adding commands. Failures that point at a file edited in the last 3 minutes are marked as possibly still in progress.
- `--strict` makes warnings fail the run too.
- `--json` prints a machine-readable report (`{ ok, pass, fail, warn, findings[] }`).

Exit code `0` means OK and `1` means at least one failure.

## 2. Mobile fetch bridge (offline, ~1 s)

```sh
npx tsx tests/proxy-fetch.test.mts
```

It runs `packages/mobile-runtime/proxyFetch.ts` against a fake `POST /fetch`, with a `Response` that
drops `Set-Cookie` as browsers do. Responses with several cookies must not fail, and extensions must be
able to read each cookie.

## Source settings (offline, ~1 s)

```sh
npx tsx tests/source-settings.test.mts
```

Which errors of a source lead to its settings screen, and which rows that screen draws.

## Restoring a copy (offline, ~12 s)

```sh
npx tsx tests/restore.test.mts
```

A `.json` or `.tachibk` copy over what is already here: dates, finished chapters, positions, categories, bookmarks and links to
trackers are joined and never lost without saying so, also with a full storage or when the restore stops halfway. How two
progress rows join is in `restore-progress-vectors.json`, which `db.rs` reads as well. Also how a title whose source was not
installed opens with its extension later (`src/lib/backupSource.ts`).

```sh
npx tsx tests/backup-choice.test.mts
```

What the user picks to save or to bring back, in both kinds of copy: each option alone, what is never saved (sessions, PIN,
cookies) and what is saved only when asked for (logins), and reading a copy without writing anything. The format is in
`docs/BACKUP_FORMAT.md`.

## Historial and notices of the sync (offline, ~1 s)

```sh
npx tsx tests/history.test.mts
npx tsx tests/sync-notices.test.mts
```

600 recent manga never hide the anime of «Historial» and «Estadísticas». What is said when nobody answers a sync, and how the
extensions that are missing are counted.

## When the page dies (offline, ~1 s)

```sh
npx tsx tests/page-recovery.test.mts
```

Android may end the process that draws the page while the app lives on. What the new page says and offers after it, depending on
what was left halfway. The rest is in `PageProcessTest.kt`, `page.rs` and `player.rs`.

## Dates (offline, ~1 s)

```sh
npx tsx tests/format.test.mts
```

Timestamps in seconds and in milliseconds must give the same date, also before 2001. Every formatter follows «Formato de fecha».

## Focus ring (offline, ~1 s)

```sh
npx tsx tests/input-modality.test.mts
```

Checks which keys count as moving with the keyboard (`src/lib/inputModality.ts`): typing, shortcuts and the Back button do not show the ring.

## Diagnostic logs (offline, ~1 s)

```sh
npx tsx tests/diagnostics.test.mts
```

Checks `src/lib/diagnostics.ts` and `src/lib/runLog.ts`: secrets never reach an entry, the fingerprint and the error kinds match the core (both sides read `diagnostics-vectors.json`), identical failures are grouped, logging never throws, and a sync with 10,000 failures stays cheap.

```sh
npx tsx tests/logs-coverage.test.mts
```

Runs the real sync, `.json` backups, library update, server client and command wrapper against a fake core, server and storage, and checks what each failure leaves in the log: a full `localStorage`, an upload that times out, damaged backup rows (skipped, counted and listed), a database that stops a restore, commands that answer with an `error`. Backups and sync carry the progress of more than 1,000 titles, and the restore dialog shows `restore-summary.json`, which a test in `src-tauri/src/db.rs` checks is what the core really answers. Also that credentials, names and file contents never reach it, and that callers get the same results and errors as before.

## Source migration matching (offline, ~1 s)

```sh
npx tsx tests/migration.test.mts
```

Checks `src/lib/migrationMatch.ts`: titles that differ only in case, accents, punctuation, spacing or bracketed notes count as the same title, while different titles stay below the match threshold. Checks that deep search builds Mihon-like queries. Checks the chapter mapping: progress moves by number, or by name when there is no number. It keeps the page, fills the earlier gaps after the progress that has its own chapter, reports rows that have no counterpart, and lets a finished row win over a duplicate. Another year, letter or word in the title is another work. Volumes never count as chapters, numbers that start again in each volume keep their volume, and numbers across seasons meet the ones inside each season.

## Source migration writes (offline, ~10 s)

```sh
npx tsx tests/migration-write.test.mts
```

Runs the real `applyMigration` and `findMatch` against fake sources: what is written, what is left behind, and the warnings about it.

## Source migration and sync (offline, ~2 s)

```sh
npx tsx tests/migration-sync.test.mts
```

Two devices with their own database, a port of the sync server and the real `applyMigration` and `runFullSync` (`tests/sync-harness.mts`, shared with the suites below). Each case runs against a server with migration records and against the one before them. No title or chapter may disappear, whatever the order: offline devices, opposite migrations, an app closed halfway, signing in later, full storage. It ends with random sequences.

### While a sync runs

```bash
npx tsx tests/sync-races.test.mts      # another account signs in, a title is migrated, a chapter is read
npx tsx tests/sync-owner.test.mts      # an account signs in where the library, trackers and bookmarks of another one are
npx tsx tests/sync-broken.test.mts     # rows the server does not take
npx tsx tests/session.test.mts         # answers that are not from a Kaniyomi server
npx tsx tests/sync-stories.test.mts    # all of it at random, with two and three devices
RUNS=100 SEED=500 npx tsx tests/sync-stories.test.mts    # other stories
ONLY=35 npx tsx tests/sync-stories.test.mts              # repeats one
```

In the stories each device has its own clock, right or up to 12 hours off. Every device must end the same, with everything read, nothing left to send, and nothing of one account in another. A failure prints its number and what each device did.

## Losses, restores and clearing (offline, ~5 s)

```bash
npx tsx tests/sync-restore.test.mts
```

What the next sync does after a backup is restored, a database is lost or «Borrar historial» is used, and how much this device has to remember with a huge library.

```sh
npx tsx tests/sync-backup.test.mts
```

The same with the real `restoreTachibk` and `restoreBackupFile`: signed in or not, stopped halfway, the app closed halfway, twice, over a lost database, with a sync in the middle, 5,000 titles. Also that two rows join in the sync as in a restore (`restore-progress-vectors.json`).

```sh
npx tsx tests/sync-migrations.test.mts
RUNS=300 SEED=7 npx tsx tests/sync-migrations.test.mts   # more random histories
```

Migration records: every device ends with the same title and everything that was read, whatever was migrated offline, in any order. Two and three devices, and random histories that also remove, add again, copy, cut uploads and have wrong clocks.

```sh
npx tsx tests/sync-upload.test.mts
```

Uploads in pieces (up to 60,000 rows), cut anywhere, refused for their size, and what the app does when the server asks to update.

```sh
cargo build --manifest-path sync-server/Cargo.toml
npx tsx tests/sync-server.test.mts
```

The same app against the real server, running on this machine: also killed halfway through an upload, with the friends' feed and with a second account. Kaniyomi 0.4.2 takes part with its own code, taken from the git tag `v0.4.2` (`old-app.mts`): with and without the server asking to update, and what happens to its data after updating. With `KANIYOMI_OLD_SYNC_BIN` (the server of that version, compiled), it also goes from that server to this one, back and forward again. What is missing is skipped, except in CI.

## Passive source health & cooldowns (offline, ~1 s)

```sh
npx tsx tests/source-health.test.mts
```

Verifies cooldown prefix parsing, host normalization, late-result protection, 30-min staleness expiry, offline guard, sources protected by their site (marked at first contact, forgotten with an answer or after a day), and `pingInterval` → `healthProbeMinutes` migration.

## Desktop ext-host `HostGuard` & `Retry-After` (offline, ~1 s)

```sh
npx tsx tests/host-guard.test.mts
```

Verifies per-host concurrency, rate limits, `Retry-After` (seconds & HTTP-date), `X-RateLimit-Retry-After`, Cloudflare/challenge detection, the single trial after a pause, the slower pace after a warning, and loopback/LAN exemptions.

`host-guard-vectors.json` holds the limits, answers, pauses and paces that must be the same everywhere. This test, the ones of `src-tauri/src/host_guard.rs` and `HostGuardTest.kt` (Android plugin) read it; `LimitsTest.kt` checks that the Anime Bridge has the same `HostGuard.kt`.

## Migration search (offline, ~1 s)

```sh
npx tsx tests/migration-search.test.mts
```

The default order of the sources, that those protected by their site are asked last, which result is suggested first and rows that never move once shown.

## Mass migration queue (offline, ~1 s)

```sh
npx tsx tests/migration-batch.test.mts
```

Checks `src/lib/migrationBatch.ts` with a fake clock: the queue waits while every source of a title is paused or the device is offline, goes on by itself, does not wait for a source protected by its site, backs off when nothing answers and gives up in the end. Also which rows count as «Sin respuesta» or «Sin alternativa», what a retry asks again, when several failures mean there is no connection, and that no title of the list is taken as the destination of another without asking.

## Reader page cache, tab swipes & skip intro (offline, ~1 s)

```sh
npx tsx tests/reader-player.test.mts
```

Order, parallel loads, retries and cancellations of the page queue, how far ahead it loads as the user reads, when a finger movement changes tab, and when the player offers to skip the intro.

## Theme contrast (offline, ~1 s)

```sh
npx tsx tests/theme-contrast.test.mts
```

Every text / background role pair of every theme must reach 4.5:1 (WCAG AA) in dark, pure black and
light. It also checks that the first-paint colors in `src/index.css` match the default theme.

## 3. Production smoke test (live, read-only, ~1 s)

```sh
npx tsx tests/verify-production-naski.mts
```

It runs these checks in parallel against `https://kaniyomi.ishiroart.com`:

| Request | Expected |
| --- | --- |
| `GET /api/health` | `200` with `{ "ok": true }` |
| `GET /mirror/keiyoushi/index.pb` | `200`, larger than 100 KB |
| `GET /mirror/yuzono-anime/index.min.json` | `200`, larger than 50 KB, a JSON array |
| `POST /suwayomi/api/graphql` (no token) | `401`, which shows the auth guard is active |
| `OPTIONS /api/health` with `Origin: http://tauri.localhost` | an `Access-Control-Allow-Origin` header of `*` or that origin |

It never sends credentials or writes data. Options:

- Point it at another server with a positional URL or `KANIYOMI_PROD_URL=https://…`.
- Set the per-request timeout with `KANIYOMI_SMOKE_TIMEOUT_MS` (default 20000). Each request is retried once on network errors.
- Use `--json` for machine-readable output.

Exit code `0` means all 5 checks passed and `1` means at least one failed.
