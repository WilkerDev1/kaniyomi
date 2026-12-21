/*
 * Kaniyomi ⇄ Tauri v2 bridge.
 *
 * Injected by the Rust core as a webview `initialization_script` (runs before any page script,
 * on every navigation), it defines `window.kaniyomi` implementing `KaniyomiApi`
 * (shared/types.ts) on top of `window.__TAURI_INTERNALS__.invoke(...)`. The React frontend
 * therefore runs unchanged on Tauri — exactly as it did against the Electron preload.
 *
 * Extras (not part of KaniyomiApi): every backend event is re-dispatched as a DOM event on
 * `window`, e.g. `window.addEventListener('kaniyomi:extensions-changed', e => e.detail)`.
 */
(function () {
  'use strict';
  if (typeof window === 'undefined' || window.kaniyomi) return;

  function internals() {
    return window.__TAURI_INTERNALS__;
  }

  function waitForInternals(timeoutMs) {
    return new Promise(function (resolve, reject) {
      var started = Date.now();
      (function poll() {
        var i = internals();
        if (i && typeof i.invoke === 'function') return resolve(i);
        if (Date.now() - started > timeoutMs) return reject(new Error('Tauri IPC is not available'));
        setTimeout(poll, 10);
      })();
    });
  }

  function toError(err) {
    if (err instanceof Error) return err;
    if (typeof err === 'string') return new Error(err);
    if (err && typeof err.message === 'string') return new Error(err.message);
    try {
      return new Error(JSON.stringify(err));
    } catch (_) {
      return new Error(String(err));
    }
  }

  /** Drops `undefined` so Rust `Option<T>` params receive `None` cleanly. */
  function clean(args) {
    var out = {};
    for (var k in args) {
      if (Object.prototype.hasOwnProperty.call(args, k) && args[k] !== undefined) out[k] = args[k];
    }
    return out;
  }

  /** Short id carried by every call (`traceId`) so its core and renderer log entries can be matched. */
  var traceSeq = 0;
  function newTraceId() {
    traceSeq = (traceSeq + 1) % 1679616;
    return Date.now().toString(36).slice(-5) + traceSeq.toString(36) + Math.random().toString(36).slice(2, 5);
  }

  function invoke(cmd, args) {
    var i = internals();
    var ready = i && typeof i.invoke === 'function' ? Promise.resolve(i) : waitForInternals(5000);
    var payload = clean(args || {});
    // Commands that do not declare `trace_id` ignore it.
    var traceId = (payload.traceId = newTraceId());
    return ready
      .then(function (tauri) {
        return tauri.invoke(cmd, payload);
      })
      .catch(function (err) {
        var error = toError(err);
        try {
          error.traceId = traceId;
          error.command = cmd;
        } catch (_) {
          /* frozen error */
        }
        throw error;
      });
  }

  var api = {
    // App & environment
    getAppInfo: function () { return invoke('get_app_info'); },
    getSettings: function () { return invoke('get_settings'); },
    updateSettings: function (patch) { return invoke('update_settings', { patch: patch || {} }); },
    openExternalUrl: function (url) { return invoke('open_external_url', { url: url }); },
    openExtensionsFolder: function () { return invoke('open_extensions_folder'); },

    // Native (+ optional Suwayomi) Extensions
    listExtensions: function () { return invoke('list_extensions'); },
    reloadExtensions: function () { return invoke('reload_extensions'); },
    toggleExtension: function (id, enabled) { return invoke('toggle_extension', { id: id, enabled: !!enabled }); },
    getExtensionSourceCode: function (id) { return invoke('get_extension_source_code', { id: id }); },
    scaffoldExtension: function (input) { return invoke('scaffold_extension', { input: input }); },
    installSharedExtension: function (input) { return invoke('install_shared_extension', { input: input }); },

    // Source operations (unified Manga & Anime)
    getPopular: function (sourceId, page) { return invoke('get_popular', { sourceId: sourceId, page: page }); },
    getLatest: function (sourceId, page) { return invoke('get_latest', { sourceId: sourceId, page: page }); },
    search: function (sourceId, query, page) {
      return invoke('search', { sourceId: sourceId, query: query == null ? '' : String(query), page: page });
    },
    getDetails: function (sourceId, mediaUrl) { return invoke('get_details', { sourceId: sourceId, mediaUrl: mediaUrl }); },
    getChaptersOrEpisodes: function (sourceId, mediaUrl) {
      return invoke('get_chapters_or_episodes', { sourceId: sourceId, mediaUrl: mediaUrl });
    },
    getMangaPages: function (sourceId, chapterUrl) {
      return invoke('get_manga_pages', { sourceId: sourceId, chapterUrl: chapterUrl });
    },
    getAnimeVideos: function (sourceId, episodeUrl) {
      return invoke('get_anime_videos', { sourceId: sourceId, episodeUrl: episodeUrl });
    },

    // Extension Studio testing
    runExtensionTest: function (params) { return invoke('run_extension_test', { params: params || {} }); },

    // Library & History & Progress
    getLibrary: function () { return invoke('get_library'); },
    addToLibrary: function (item, category, addedAt, lastUpdatedAt) { return invoke('add_to_library', { item: item, category: category, addedAt: addedAt, lastUpdatedAt: lastUpdatedAt }); },
    getBackupSourceNames: function () { return invoke('get_backup_source_names'); },
    removeFromLibrary: function (mediaId) { return invoke('remove_from_library', { mediaId: mediaId }); },
    clearLibrary: function () { return invoke('clear_library'); },
    addLibraryRows: function (rows) { return invoke('add_library_rows', { rows: rows }); },
    isInLibrary: function (mediaId) { return invoke('is_in_library', { mediaId: mediaId }); },
    getHistory: function (limit, type) { return invoke('get_history', { limit: limit, type: type }); },
    getProgressPage: function (after, limit) { return invoke('get_progress_page', { after: after, limit: limit }); },
    getProgressForMedia: function (mediaId) { return invoke('get_progress_for_media', { mediaId: mediaId }); },
    saveProgress: function (entry) { return invoke('save_progress', { entry: entry }); },
    saveProgressRows: function (entries) { return invoke('save_progress_rows', { entries: entries }); },

    setLibraryCategory: function (mediaId, category) { return invoke('set_library_category', { mediaId: mediaId, category: category }); },
    deleteHistoryEntry: function (mediaId, itemUrl) { return invoke('delete_history_entry', { mediaId: mediaId, itemUrl: itemUrl }); },
    carryProgress: function (entry, guard) { return invoke('carry_progress', { entry: entry, guard: guard }); },
    deleteProgressIfUnchanged: function (mediaId, itemUrl, updatedAt) { return invoke('delete_progress_if_unchanged', { mediaId: mediaId, itemUrl: itemUrl, updatedAt: updatedAt }); },
    deleteProgressRows: function (rows) { return invoke('delete_progress_rows', { rows: rows }); },
    clearHistory: function (type) { return invoke('clear_history', { type: type }); },
    listCategories: function (type) { return invoke('list_categories', { type: type }); },
    createCategory: function (input) { return invoke('create_category', { input: input }); },
    updateCategory: function (input) { return invoke('update_category', { input: input }); },
    deleteCategory: function (id) { return invoke('delete_category', { id: id }); },
    reorderCategories: function (type, orderedIds) { return invoke('reorder_categories', { type: type, orderedIds: orderedIds }); },
    restoreBackup: function (input) { return invoke('restore_backup', { input: input }); },
    inspectBackup: function (input) { return invoke('inspect_backup', { input: input }); },
    createBackup: function (input) { return invoke('create_backup', { input: input }); },
    listDownloads: function () { return invoke('list_downloads'); },
    enqueueDownload: function (input) { return invoke('enqueue_download', { input: input }); },
    cancelDownload: function (id) { return invoke('cancel_download', { id: id }); },
    clearDownloads: function (status, mediaId, ids) { return invoke('clear_downloads', { status: status, mediaId: mediaId, ids: ids }); },
    getStorageStats: function () { return invoke('get_storage_stats'); },
    clearChapterCache: function () { return invoke('clear_chapter_cache'); },
    getPlayerCapabilities: function () { return invoke('get_player_capabilities'); },
    playNativeVideo: function (input) { return invoke('play_native_video', { input: input }); },
    getInstalledCustomExtensions: function () { return invoke('get_installed_custom_extensions'); },
    uninstallExtension: function (id) { return invoke('uninstall_extension', { id: id }); },

    // Android APK extensions & Back navigation
    installApkExtension: function (input) { return invoke('install_apk_extension', { input: input }); },
    uninstallApkExtension: function (pkg) { return invoke('uninstall_apk_extension', { pkg: pkg }); },
    listApkExtensions: function () { return invoke('list_apk_extensions'); },
    getSourcePreferences: function (sourceId, refresh) { return invoke('get_source_preferences', { sourceId: sourceId, refresh: refresh }); },
    setSourcePreference: function (sourceId, id, value) { return invoke('set_source_preference', { sourceId: sourceId, id: id, value: value }); },
    minimizeAndroidApp: function () { return invoke('minimize_android_app'); },
    setSystemBars: function (dark) { return invoke('set_system_bars', { dark: !!dark }); },

    // External Mihon (index.pb) & Aniyomi (index.min.json) Repositories
    listExternalRepos: function () { return invoke('list_external_repos'); },
    addExternalRepo: function (input) { return invoke('add_external_repo', { input: input }); },
    removeExternalRepo: function (repoId) { return invoke('remove_external_repo', { repoId: repoId }); },
    fetchExternalRepoCatalog: function (repoId) { return invoke('fetch_external_repo_catalog', { repoId: repoId }); },

    // Optional Suwayomi and Anime Bridge check & 1-click extension install + live health ping & host cooldowns
    testSuwayomiConnection: function (url, token) { return invoke('test_suwayomi_connection', { url: url, token: token || null }); },
    installSuwayomiExtension: function (pkgName) { return invoke('install_suwayomi_extension', { pkgName: pkgName }); },
    testAnimeBridge: function (url, token) { return invoke('test_anime_bridge', { url: url || null, token: token || null }); },
    installAnimeBridgeExtension: function (input) { return invoke('install_anime_bridge_extension', { input: input }); },
    uninstallAnimeBridgeExtension: function (pkg) { return invoke('uninstall_anime_bridge_extension', { pkg: pkg }); },
    pingExtensions: function (extraTargets) { return invoke('ping_extensions', { extraTargets: extraTargets }); },
    getHostCooldowns: function () { return invoke('get_host_cooldowns'); },
    clearHostCooldown: function (host, mode) { return invoke('clear_host_cooldown', { host: host || null, mode: mode || null }); },

    // Built-in Mihon/Aniyomi-style auto-updater (progress: 'kaniyomi:update-progress' DOM events)
    checkForUpdates: function () { return invoke('check_for_updates'); },
    downloadAndInstallUpdate: function (input) { return invoke('download_and_install_update', { input: input || {} }); },

    // Diagnostic logs (Ajustes → Avanzado); the export comes back as an ArrayBuffer
    journalWrite: function (entries) { return invoke('journal_write', { entries: entries || [] }); },
    journalRead: function (after) { return invoke('journal_read', { after: after || 0 }); },
    logDiagnostics: function (entries, flush) { return invoke('log_diagnostics', { entries: entries || [], flush: !!flush }); },
    getDiagnosticsStatus: function () { return invoke('get_diagnostics_status'); },
    setDiagnosticsConfig: function (patch) { return invoke('set_diagnostics_config', { patch: patch || {} }); },
    exportDiagnostics: function (input) { return invoke('export_diagnostics', { input: input || {} }); },
    saveFile: function (fileName, mime, dataBase64) { return invoke('save_file', { fileName: fileName, mime: mime, dataBase64: dataBase64 }); },
    shareDiagnostics: function (input, fileName) { return invoke('share_diagnostics', { input: input || {}, fileName: fileName }); },
    clearDiagnostics: function () { return invoke('clear_diagnostics'); },
  };

  Object.defineProperty(window, 'kaniyomi', {
    value: Object.freeze(api),
    writable: false,
    enumerable: true,
    configurable: false,
  });

  // Backend events → DOM events (best effort; requires the core event plugin, enabled by default).
  var EVENTS = ['kaniyomi:extensions-changed', 'kaniyomi:ext-host-ready', 'kaniyomi:update-progress', 'kaniyomi:download-progress', 'kaniyomi:apk-install-progress', 'kaniyomi:host-health'];
  function subscribe() {
    var i = internals();
    if (!i || typeof i.transformCallback !== 'function') return false;
    EVENTS.forEach(function (name) {
      var handler = i.transformCallback(function (evt) {
        try {
          window.dispatchEvent(new CustomEvent(name, { detail: evt && evt.payload }));
        } catch (_) {
          /* ignore */
        }
      });
      i.invoke('plugin:event|listen', { event: name, target: { kind: 'Any' }, handler: handler }).catch(function () {});
    });
    return true;
  }
  if (!subscribe()) {
    waitForInternals(5000).then(subscribe, function () {});
  }
})();
