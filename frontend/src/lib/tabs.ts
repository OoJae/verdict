// Keyboard movement in a tab list or a radio group (WAI-ARIA authoring
// practices): Left and Right (Up and Down too) move to the previous and next
// item and wrap around, Home and End go to either end.

/** The index a key moves to from `current` among `count` items, or null for a key that does not move. */
export function arrowTarget(key: string, current: number, count: number): number | null {
  if (count <= 0) return null;
  switch (key) {
    case "ArrowRight":
    case "ArrowDown":
      return (current + 1) % count;
    case "ArrowLeft":
    case "ArrowUp":
      return (current - 1 + count) % count;
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return null;
  }
}
