(() => {
  const MB = window.MB;
  const { $, escapeHtml } = MB;
  async function main() {
    const ctx = await MB.bootApp({ title: "Appearance" });
    if (!ctx) return;
    const list = $("theme-list");
    const check = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    const paint = () => {
      if (!list) return;
      const cur = MB.currentPalette();
      list.innerHTML = MB.PALETTES.map((p) => {
        const sw = p.swatches.map((c) => '<i style="background:' + c + '"></i>').join("");
        return '<button type="button" class="theme-opt' + (p.id === cur ? " is-selected" : "") + '" role="radio" aria-checked="' + (p.id === cur) + '" data-palette-id="' + p.id + '">'
          + '<span class="theme-swatches" aria-hidden="true">' + sw + '</span>'
          + '<span><span class="theme-name">' + escapeHtml(p.name) + '</span><span class="theme-sub">' + escapeHtml(p.sub) + (p.id === "finance" ? " · default" : "") + '</span></span>'
          + '<span class="theme-check" aria-hidden="true">' + check + '</span></button>';
      }).join("");
      document.querySelectorAll("#mode-group [data-mode]").forEach((b) => {
        const on = b.getAttribute("data-mode") === MB.currentTheme();
        b.classList.toggle("is-active", on);
        b.setAttribute("aria-pressed", String(on));
      });
    };
    list?.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-palette-id]");
      if (!btn) return;
      MB.setPalette(btn.getAttribute("data-palette-id"));
      paint();
    });
    document.querySelectorAll("#mode-group [data-mode]").forEach((b) => b.addEventListener("click", () => {
      MB.setTheme(b.getAttribute("data-mode"));
      paint();
    }));
    window.addEventListener("mb-theme-change", paint);
    paint();
  }
  (MB.runPage ? MB.runPage(main) : main().catch((err) => { console.error(err); MB.showPageError(MB.errorMessage(err)); }));
})();
