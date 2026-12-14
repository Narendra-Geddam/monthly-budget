(() => {
  // Shared helpers for the static Privacy and About pages (work signed in or out).
  const back = document.getElementById("doc-back");
  if (back) back.addEventListener("click", (e) => {
    e.preventDefault();
    if (window.history.length > 1 && document.referrer) { window.history.back(); return; }
    location.href = "dashboard.html";
  });
  const ver = document.getElementById("app-version");
  if (ver) {
    fetch("version.json?t=" + Date.now(), { cache: "no-store" })
      .then((res) => (res && res.ok ? res.json() : null))
      .then((data) => { if (data && data.version) ver.textContent = String(data.version).replace(/^v/i, ""); })
      .catch(() => {});
  }
})();
