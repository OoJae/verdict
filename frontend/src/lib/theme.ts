// The colour theme: Chamber (dark), Vellum (light), or the system's scheme.
// The choice is kept in localStorage and set as data-theme on <html>, which
// brand/tokens.css reads. public/theme-boot.js applies a saved choice before
// the first paint, so the loading screen opens in the same colours.

import { useEffect, useState } from "react";
import { readItem, writeItem } from "./storage";

export type Theme = "light" | "dark" | "system";
export const THEME_KEY = "verdict.theme";
export const THEMES: readonly Theme[] = ["light", "dark", "system"];

/** The choices as the Settings dialog lists them. */
export const THEME_CHOICES: { id: Theme; label: string }[] = [
  { id: "system", label: "Auto" },
  { id: "light", label: "Light" },
  { id: "dark", label: "Dark" },
];

export function useTheme(): [Theme, (t: Theme) => void] {
  const [theme, setTheme] = useState<Theme>(() => {
    const saved = readItem(THEME_KEY);
    return THEMES.includes(saved as Theme) ? (saved as Theme) : "system";
  });
  useEffect(() => {
    const root = document.documentElement;
    if (theme === "system") root.removeAttribute("data-theme");
    else root.setAttribute("data-theme", theme);
    writeItem(THEME_KEY, theme);
  }, [theme]);
  return [theme, setTheme];
}
