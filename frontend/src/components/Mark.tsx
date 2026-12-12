// The Verdict mark, inline: a seal split by a V-shaped seam into the pair a
// unit becomes. The seam is cut by a mask; each copy on a page gets its own
// mask id. Colours come from styles.css (.mark-outer, .mark-wedge).

import { useId } from "react";
import { MARK_OUTER, MARK_SEAM, MARK_SEAM_WIDTH, MARK_VIEWBOX, MARK_WEDGE } from "../../brand/mark";

export function Mark({ size = 28, className }: { size?: number; className?: string }) {
  const id = `seam-${useId().replace(/[^A-Za-z0-9_-]/g, "")}`;
  return (
    <svg
      className={className ? `mark ${className}` : "mark"}
      width={size}
      height={size}
      viewBox={MARK_VIEWBOX}
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        <mask id={id} maskUnits="userSpaceOnUse">
          <rect width="64" height="64" fill="#fff" />
          <path d={MARK_SEAM} fill="none" stroke="#000" strokeWidth={MARK_SEAM_WIDTH} strokeLinejoin="miter" strokeMiterlimit={8} />
        </mask>
      </defs>
      <g mask={`url(#${id})`}>
        <path className="mark-outer" d={MARK_OUTER} />
        <path className="mark-wedge" d={MARK_WEDGE} />
      </g>
    </svg>
  );
}
