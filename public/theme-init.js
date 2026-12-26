// Apply saved theme before first paint to avoid a flash of the wrong theme.
// Must be an external file — Manifest V3's default CSP blocks inline scripts.
// Default theme is light; dark is applied only when explicitly stored.
(function () {
  // Synchronous pre-paint read avoids a Dark-to-Light FOUC when :root is dark.
  let cached = null;
  try { cached = localStorage.getItem("posTheme"); } catch { /* ignore */ }
  document.documentElement.setAttribute("data-theme", cached === "dark" ? "dark" : "light");

  // Reconcile with authoritative extension storage.
  try {
    chrome.storage.local.get("posTheme", function (r) {
      const theme = r.posTheme === "dark" ? "dark" : "light";
      document.documentElement.setAttribute("data-theme", theme);
      try { localStorage.setItem("posTheme", theme); } catch { /* ignore */ }
    });
  } catch { /* non-extension / dev context */ }
})();
