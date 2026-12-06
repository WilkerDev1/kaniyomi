/**
 * Preferences that need the Rust core to do their job. While a flag is `false` the screen says so
 * instead of pretending the option works; flip it when the core consumes the value.
 */
export const CORE_SUPPORT = {
  /** Sources and proxy send `prefs.customUserAgent`. */
  customUserAgent: false,
  /** The HTTP client resolves names through `prefs.dohProvider`. */
  dohProvider: false,
  /** The native player loads `prefs.mpvScripts` and `customButtonsLua()`. */
  mpvScripts: false,
};
