// A tab list with its panel, and a row of radio chips, both with the keyboard
// behaviour screen-reader users expect: one Tab stop for the group, arrow keys
// (and Home, End) to move between items.

import { useId, useRef, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { arrowTarget } from "../lib/tabs";

export interface TabItem<T extends string> {
  id: T;
  label: string;
  /** Shown dimmer: the action is not available now (its panel says why). */
  dim?: boolean;
  /** Why, as the tab's title. */
  title?: string;
}

function useArrows<T extends string>(items: { id: T }[], selected: T, onSelect: (t: T) => void) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const current = Math.max(0, items.findIndex((i) => i.id === selected));
  const onKeyDown = (e: KeyboardEvent) => {
    const to = arrowTarget(e.key, current, items.length);
    if (to === null) return;
    e.preventDefault();
    onSelect(items[to]!.id);
    refs.current[to]?.focus();
  };
  const ref = (i: number) => (el: HTMLButtonElement | null) => {
    refs.current[i] = el;
  };
  return { onKeyDown, ref, current };
}

/** Where the sliding indicator sits: the chosen item's place among `count` equal columns. */
const slide = (index: number, count: number) => ({ "--i": index, "--n": count }) as CSSProperties;

export function Tabs<T extends string>({
  items,
  selected,
  onSelect,
  label,
  children,
}: {
  items: TabItem<T>[];
  selected: T;
  onSelect: (t: T) => void;
  /** What the tabs choose between, for screen readers. */
  label: string;
  children: ReactNode;
}) {
  const base = useId();
  const { onKeyDown, ref, current } = useArrows(items, selected, onSelect);
  const tabId = (t: T) => `${base}tab-${t}`;
  const panelId = `${base}panel`;
  return (
    <>
      <div className="tabs" role="tablist" aria-label={label} onKeyDown={onKeyDown} style={slide(current, items.length)}>
        {items.map((t, i) => (
          <button
            key={t.id}
            ref={ref(i)}
            type="button"
            role="tab"
            id={tabId(t.id)}
            aria-selected={t.id === selected}
            aria-controls={panelId}
            tabIndex={t.id === selected ? 0 : -1}
            className={`tab ${t.id === selected ? "active" : ""} ${t.dim ? "dim" : ""}`}
            title={t.title}
            onClick={() => onSelect(t.id)}
          >
            {t.label}
          </button>
        ))}
        <span className="tabs-indicator" aria-hidden="true" />
      </div>
      <div className="tab-body" role="tabpanel" id={panelId} aria-labelledby={tabId(selected)}>
        {children}
      </div>
    </>
  );
}

export function RadioChips<T extends string>({
  items,
  value,
  onChange,
  label,
}: {
  items: { id: T; label: string }[];
  value: T;
  onChange: (t: T) => void;
  label: string;
}) {
  const { onKeyDown, ref, current } = useArrows(items, value, onChange);
  return (
    <div className="chips seg" role="radiogroup" aria-label={label} onKeyDown={onKeyDown} style={slide(current, items.length)}>
      <span className="seg-thumb" aria-hidden="true" />
      {items.map((it, i) => (
        <button
          key={it.id}
          ref={ref(i)}
          type="button"
          role="radio"
          aria-checked={value === it.id}
          tabIndex={value === it.id ? 0 : -1}
          className={`chip ${value === it.id ? "active" : ""}`}
          onClick={() => onChange(it.id)}
        >
          {it.label}
        </button>
      ))}
    </div>
  );
}
