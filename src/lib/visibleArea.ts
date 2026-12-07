/**
 * The on-screen keyboard covers the page without resizing it: fixed layers keep their full height and
 * the browser only moves the part of the page that is visible. This writes to `--viewport-top` and
 * `--viewport-bottom` how much of each edge is out of sight; `--visible-*` in `index.css` combines them
 * with the keyboard size that Android reports.
 */
export function startVisibleArea(): void {
  const viewport = window.visualViewport;
  if (!viewport) return;
  const { style } = document.documentElement;
  const update = () => {
    // Zoomed in, most of the page is out of sight, and not because of a keyboard.
    const zoomed = viewport.scale > 1.01;
    const top = zoomed ? 0 : Math.max(0, viewport.offsetTop);
    const bottom = zoomed ? 0 : Math.max(0, window.innerHeight - viewport.height - top);
    style.setProperty('--viewport-top', `${top}px`);
    style.setProperty('--viewport-bottom', `${bottom}px`);
  };
  viewport.addEventListener('resize', update);
  viewport.addEventListener('scroll', update);
  update();
}
