// Geometry for the picture of the page that the glass bars bend: how much extra to draw
// while the page scrolls, and when an earlier picture can simply be slid along instead of
// being drawn again. Kept free of imports and of the DOM so it can be tested directly.

export type Box = { left: number; top: number; width: number; height: number };
/** A picture taken of `Box` when the page was scrolled to scrollX/scrollY. */
export type Capture = Box & { scrollX: number; scrollY: number; follows: boolean };

/** Extra page drawn in the direction of travel, and a little the other way for small reversals. */
export const SCAN_AHEAD = 480;
export const SCAN_BEHIND = 120;

export const intersects = (a: Box, b: Box) =>
  a.left < b.left + b.width && a.left + a.width > b.left && a.top < b.top + b.height && a.top + a.height > b.top;

/**
 * How far above and below the bar to draw while the page scrolls. `direction` is the sign of
 * the last scroll step (positive: the page moves up, so what is below the bar arrives next).
 * Never more than the page can still scroll, so nothing is drawn that cannot arrive.
 */
export function overscan(direction: number, scrollY: number, maxScrollY: number): { above: number; below: number } {
  const above = direction < 0 ? SCAN_AHEAD : SCAN_BEHIND, below = direction > 0 ? SCAN_AHEAD : SCAN_BEHIND;
  return { above: Math.max(0, Math.min(above, Math.ceil(scrollY))), below: Math.max(0, Math.min(below, Math.ceil(maxScrollY - scrollY))) };
}

export function grow(need: Box, scan: { above: number; below: number }): Box {
  return { left: need.left, top: need.top - scan.above, width: need.width, height: need.height + scan.above + scan.below };
}

/** Where an earlier picture lies on screen now that the page has scrolled on. */
export function shifted(capture: Capture, scrollX: number, scrollY: number): Box {
  return { left: capture.left - (scrollX - capture.scrollX), top: capture.top - (scrollY - capture.scrollY), width: capture.width, height: capture.height };
}

/**
 * Whether an earlier picture still holds everything behind the bar (`need`). Once the page
 * has moved, only a picture whose contents all travel with the page can be reused.
 */
export function covers(capture: Capture, need: Box, scrollX: number, scrollY: number): boolean {
  const moved = scrollX !== capture.scrollX || scrollY !== capture.scrollY;
  if (moved && !capture.follows) return false;
  const box = shifted(capture, scrollX, scrollY), slack = .5;
  return need.left >= box.left - slack && need.top >= box.top - slack &&
    need.left + need.width <= box.left + box.width + slack && need.top + need.height <= box.top + box.height + slack;
}

/** How one element in an ancestor chain is held in place. */
export type Hold = 'fixed' | 'sticky' | 'scroller' | 'plain';
/**
 * Given an element and its ancestors, innermost first: does it move one-for-one with the
 * page? Something pinned to the window does not. Something that sticks inside a scrolling
 * list does, because the list itself travels with the page.
 */
export function followsPage(chain: Iterable<Hold>): boolean {
  let stuck = false;
  for (const hold of chain) {
    if (hold === 'fixed') return false;
    if (hold === 'sticky') stuck = true;
    else if (hold === 'scroller') stuck = false;
  }
  return !stuck;
}
