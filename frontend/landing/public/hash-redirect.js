// Links from before the landing page pointed at the app's hash routes on the
// site root ("/#/market/<id>", "/?demo=1#/"). The app now lives at /app/, so
// send those to "/app/#/..." (query kept) before the landing page paints. A
// classic, blocking script: the CSP allows no inline script.
if (location.hash.indexOf("#/") === 0) location.replace("/app/" + location.search + location.hash);
