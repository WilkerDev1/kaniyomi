/**
 * Whether the last thing used was a pointer (finger, mouse, pen) or the keyboard, in `data-input` of
 * `<html>`. The focus ring in `index.css` depends on it: browsers draw one around whatever a script focuses
 * when nothing had the focus before, so a screen opened with a tap showed it on «Volver».
 */
const TEXT_FIELD = 'input:not([type="checkbox"], [type="radio"], [type="range"], [type="button"], [type="submit"]), textarea, [contenteditable="true"]';

/** Typing is not moving around with the keyboard (the on-screen one also sends keys), except for Tab. */
export function isNavigationKey(e: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey'>, inTextField: boolean): boolean {
  if (e.key === 'Tab') return true;
  if (inTextField || e.ctrlKey || e.metaKey || e.altKey) return false;
  return !['Control', 'Shift', 'Alt', 'Meta', 'Unidentified', 'Process', 'GoBack', 'BrowserBack'].includes(e.key);
}

export function startInputModality(): void {
  const { dataset } = document.documentElement;
  window.addEventListener('pointerdown', () => (dataset.input = 'pointer'), true);
  window.addEventListener(
    'keydown',
    (e) => {
      if (isNavigationKey(e, e.target instanceof Element && e.target.matches(TEXT_FIELD))) dataset.input = 'keyboard';
    },
    true,
  );
}
