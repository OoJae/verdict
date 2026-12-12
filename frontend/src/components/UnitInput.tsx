// A text input with its unit set inside it, in the ledger face ("tUSD",
// "YES", "sets"). The unit is drawn for the eye only: the field's label
// already names it for screen readers.

import type { CSSProperties, InputHTMLAttributes } from "react";

export function UnitInput({ unit, ...input }: { unit: string } & InputHTMLAttributes<HTMLInputElement>) {
  return (
    <span className="input-unit" style={{ "--unit": unit.length } as CSSProperties}>
      <input {...input} />
      <span className="unit" aria-hidden="true">
        {unit}
      </span>
    </span>
  );
}
