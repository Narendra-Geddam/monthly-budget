/* v67: Room needs / Personal needs cards on Home. */
(() => {
  const MB = window.MB;
  if (!MB) return;
  const { $, escapeHtml } = MB;
  const key = (uid, roomId) => "mb-needs-home:" + uid + ":" + (roomId || "");

  async function fetchSummary(uid, roomId) {
    const { data: lists, error } = await MB.client().from("needs_lists").select("id, name, scope, room_id, owner_id, created_at");
    if (error) throw error;
    const mine = (lists || []).filter((l) => (l.scope === "personal" ? l.owner_id === uid : l.room_id === roomId));
    const ids = mine.map((l) => l.id);
    let items = [];
    if (ids.length) {
      const r = await MB.client().from("needs_items").select("list_id, checked").in("list_id", ids);
      if (r.error) throw r.error;
      items = r.data || [];
    }
    const open = {};
    items.forEach((i) => { if (!i.checked) open[i.list_id] = (open[i.list_id] || 0) + 1; });
    const build = (scope) => {
      const ls = mine.filter((l) => l.scope === scope);
      const top = ls.filter((l) => open[l.id]).sort((a, b) => open[b.id] - open[a.id]).slice(0, 2).map((l) => ({ name: l.name, n: open[l.id] }));
      return { lists: ls.length, open: ls.reduce((n, l) => n + (open[l.id] || 0), 0), top };
    };
    return { room: build("room"), personal: build("personal") };
  }

  function rowHtml(scope, s, room) {
    const isRoom = scope === "room";
    const meta = !s ? "Loading…"
      : s.top.length ? s.top.map((t) => t.name + " · " + t.n + (t.n === 1 ? " item" : " items")).join("  ·  ")
      : s.lists ? "Everything's bought" : (isRoom ? "Tap to start a DMart or Zepto list" : "Tap to start a list");
    const right = !s ? '<span class="home-row-amt is-muted">…</span>'
      : s.open ? '<span class="home-row-label">To buy</span><span class="home-row-amt is-personal">' + s.open + "</span>"
      : '<span class="home-row-amt is-settled">All set</span>';
    return '<a class="home-row needs-home-row" href="needs.html?scope=' + scope + '">'
      + '<span class="home-row-icon' + (isRoom ? "" : " is-personal") + '" aria-hidden="true">' + (isRoom ? "🛒" : "📝") + "</span>"
      + '<span class="home-row-main"><span class="home-row-name">' + (isRoom ? "Room needs" : "Personal needs") + "</span>"
      + '<span class="home-row-sub">' + escapeHtml(isRoom ? ((room && room.name ? room.name + " · " : "") + "everyone can add") : "Only you") + "</span>"
      + '<span class="home-row-meta">' + escapeHtml(meta) + "</span></span>"
      + '<span class="home-row-right">' + right + "</span></a>";
  }

  function paint(sum, room) {
    const host = $("needs-home-list");
    const sec = $("needs-section");
    if (!host || !sec) return;
    host.innerHTML = rowHtml("room", sum && sum.room, room) + rowHtml("personal", sum && sum.personal, room);
    sec.hidden = false;
  }

  async function run(ctx) {
    if (!ctx || !ctx.uid || !ctx.room) return;
    const k = key(ctx.uid, ctx.room.id);
    let shown = "";
    try { const c = JSON.parse(localStorage.getItem(k) || "null"); if (c) { paint(c, ctx.room); shown = JSON.stringify(c); } else paint(null, ctx.room); } catch (e) { paint(null, ctx.room); }
    try {
      const fresh = await fetchSummary(ctx.uid, ctx.room.id);
      const sig = JSON.stringify(fresh);
      if (sig !== shown) paint(fresh, ctx.room);
      try { localStorage.setItem(k, sig); } catch (e) { /* ignore */ }
    } catch (err) { console.warn(err); }
  }

  let lastCtx = null;
  window.MBNeedsHome = { paint(ctx) { lastCtx = ctx; return run(ctx); } };
  document.addEventListener("visibilitychange", () => { if (!document.hidden && lastCtx) run(lastCtx); });
})();
