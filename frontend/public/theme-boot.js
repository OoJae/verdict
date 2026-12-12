// The theme the visitor saved in the app (App.tsx, useTheme: "light", "dark",
// or "system", which sets nothing), applied before the first paint so the
// loading screen and the app open in the same colours. A classic, blocking
// script: the page's CSP allows no inline script. Storage can be blocked.
try {
  var theme = localStorage.getItem("verdict.theme");
  if (theme === "light" || theme === "dark") document.documentElement.setAttribute("data-theme", theme);
} catch (e) {
  // No saved theme can be read: the system's scheme applies.
}
