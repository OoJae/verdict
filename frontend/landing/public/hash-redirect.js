// Links from before the landing page pointed at the app on the site root: its
// hash routes ("/#/market/<id>", "/?demo=1#/") and its demo ("/?demo=1"). The
// app now lives at /app/, so send those to "/app/" with the query and hash kept,
// before the landing page paints, and again if the hash changes to an old route
// while the page is open. A classic, blocking script: the CSP allows no inline
// script.
(function () {
  function toApp() {
    if (location.hash.indexOf("#/") === 0 || /[?&]demo(=|&|$)/.test(location.search)) {
      location.replace("/app/" + location.search + location.hash);
    }
  }
  toApp();
  addEventListener("hashchange", toApp);
})();
