// Apply saved theme before first paint to avoid a flash of the wrong theme.
// Must be an external file — Manifest V3's default CSP blocks inline scripts.
// Default theme is light; dark is applied only when explicitly stored.
(function () {
  try {
    chrome.storage.local.get("posTheme", function (r) {
      if (r.posTheme === "dark")
        document.documentElement.setAttribute("data-theme", "dark");
      else
        document.documentElement.setAttribute("data-theme", "light");
    });
  } catch (e) {
    // Fallback: check localStorage (non-extension / dev context)
    const saved = localStorage.getItem("posTheme");
    document.documentElement.setAttribute("data-theme", saved === "dark" ? "dark" : "light");
  }
})();
