/**
 * Makes the preferences that are not tied to a screen do their work: theme, launch cache
 * cleanup, automatic backups, app lock, secure screen and the diagnostic log.
 *
 * `SettingsView.tsx` starts it on import, which happens at launch because `App.tsx` imports that
 * view eagerly. If the view ever becomes lazy, call `startSettingsRuntime()` from `main.tsx`.
 */
import { createRoot } from 'react-dom/client';
import { api, errorMessage, hasDesktopBridge, rawApi } from '@/lib/api';
import { log, startDiagnostics } from '@/lib/diagnostics';
import { FREQUENCY_MS, getPreferences, mirrorBackendSettings, setPreferences, subscribePreferences, type Preferences } from '@/lib/preferences';
import { startSystemBars } from '@/lib/systemBars';
import { startVisibleArea } from '@/lib/visibleArea';
import { applyM3Theme, getActiveM3Theme, subscribeM3Theme } from '@/theme/m3Themes';
import { AppLock, isAppLockSuspended, lockApp } from './AppLock';
import { createBackup } from './backups';

/** Runs `fn` now and whenever one of `keys` changes. */
function watch(keys: ReadonlyArray<keyof Preferences>, fn: (p: Preferences) => void): void {
  let last = getPreferences();
  fn(last);
  subscribePreferences(() => {
    const next = getPreferences();
    const changed = keys.some((k) => next[k] !== last[k]);
    last = next;
    if (changed) fn(next);
  });
}

function startTheme(): void {
  watch(['themePalette', 'themeMode', 'amoledBlack'], (p) => applyM3Theme(p.themePalette, p.themeMode, p.amoledBlack));
  // Other theme controls (the rail's toggle) only apply the theme: keep their choice.
  subscribeM3Theme(() => {
    const t = getActiveM3Theme();
    const p = getPreferences();
    if (t.themeId !== p.themePalette || t.colorMode !== p.themeMode || t.amoledBlack !== p.amoledBlack) {
      setPreferences({ themePalette: t.themeId, themeMode: t.colorMode, amoledBlack: t.amoledBlack });
    }
  });
}

const RELOCK_AFTER_MS = 30_000;

function startSecurity(): void {
  const host = document.createElement('div');
  document.body.appendChild(host);
  createRoot(host).render(<AppLock />);
  lockApp();

  let hiddenAt = 0;
  const onVisibility = () => {
    if (document.hidden) {
      hiddenAt = isAppLockSuspended() ? 0 : Date.now();
    } else {
      if (hiddenAt && Date.now() - hiddenAt >= RELOCK_AFTER_MS) lockApp();
      hiddenAt = 0;
    }
  };
  document.addEventListener('visibilitychange', onVisibility);

  // Secure screen: nothing is painted while the window is in the background.
  const cover = () => {
    // Focus moving into an <iframe> also blurs the window, but the document keeps it.
    const away = document.hidden || !document.hasFocus();
    document.body.style.visibility = getPreferences().secureScreen && away ? 'hidden' : '';
  };
  window.addEventListener('blur', cover);
  window.addEventListener('focus', cover);
  document.addEventListener('visibilitychange', cover);
  subscribePreferences(cover);
}

const BACKUP_CHECK_MS = 15 * 60_000;

function startAutoBackup(): void {
  let running = false;
  const check = async () => {
    const p = getPreferences();
    const every = FREQUENCY_MS[p.autoBackupFrequency];
    if (running || !every || Date.now() - (p.lastBackupAt ?? 0) < every) return;
    running = true;
    try {
      await createBackup('auto');
    } catch (e) {
      log.error('backup', 'backup.auto_failed', 'La copia automática falló y se volverá a intentar', { reason: p.autoBackupFrequency, stats: { daysSinceLast: p.lastBackupAt ? Math.floor((Date.now() - p.lastBackupAt) / 86_400_000) : -1 } }, e);
    } finally {
      running = false;
    }
  };
  // Leaves the launch itself free.
  window.setTimeout(() => void check(), 20_000);
  window.setInterval(() => void check(), BACKUP_CHECK_MS);
}

async function runLaunchTasks(): Promise<void> {
  try {
    mirrorBackendSettings(await api().getSettings());
  } catch (e) {
    console.warn('[settings] backend settings unavailable:', errorMessage(e));
    log.error('app', 'app.settings_unavailable', 'No se pudieron leer los ajustes del núcleo', undefined, e);
  }
  if (!getPreferences().clearCacheOnLaunch) return;
  try {
    await api().clearChapterCache();
  } catch (e) {
    console.warn('[settings] chapter cache not cleared at launch:', errorMessage(e));
  }
}

let started = false;

export function startSettingsRuntime(): void {
  if (started || typeof window === 'undefined') return;
  started = true;
  startDiagnostics();
  // Level and on/off of the logs; until it answers, the defaults (on, normal) apply.
  void rawApi()
    .getDiagnosticsStatus()
    .then(log.configure, () => undefined);
  startTheme();
  startSystemBars();
  startVisibleArea();
  startSecurity();
  // The browser preview runs on demo data: there is nothing to back up or clean.
  if (!hasDesktopBridge()) return;
  void runLaunchTasks();
  startAutoBackup();
}
