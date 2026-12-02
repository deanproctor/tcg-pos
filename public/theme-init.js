// Apply saved theme before first paint to avoid a flash of the wrong theme.
// Must be an external file — Manifest V3's default CSP blocks inline scripts.
(function () {
  try {
    chrome.storage.local.get("posTheme", function (r) {
      if (r.posTheme === "light")
        document.documentElement.setAttribute("data-theme", "light");
    });
  } catch (e) {
    // Fallback: check localStorage (non-extension / dev context)
    if (localStorage.getItem("posTheme") === "light")
      document.documentElement.setAttribute("data-theme", "light");
  }
})();
