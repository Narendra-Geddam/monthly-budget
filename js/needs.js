/* v67: shared shopping lists. Room needs (everyone in the room) and Personal needs (only you). */
(() => {
  const MB = window.MB;
  const { $, escapeHtml } = MB;
  const SUGGEST = [["DMart", "🛒"], ["Zepto", "⚡"], ["Country Delight", "🥛"], ["Blinkit", "🛍️"], ["BigBasket", "🧺"], ["Vegetables", "🥦"]];
  const CHECK = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M5 12.5 10 17l9-10" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const BACK = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d="M15.5 5 8.5 12l7 7" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const DOTS = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><circle cx="6" cy="12" r="1.7" fill="currentColor"/><circle cx="12" cy="12" r="1.7" fill="currentColor"/><circle cx="18" cy="12" r="1.7" fill="currentColor"/></svg>';
  const CLOSE = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>';

  function storeEmoji(name) {
    const n = String(name || "").toLowerCase();
    if (/d\s?-?mart/.test(n)) return "🛒";
    if (/zepto/.test(n)) return "⚡";
    if (/country|milk|dairy/.test(n)) return "🥛";
    if (/blinkit/.test(n)) return "🛍️";
    if (/big\s?basket/.test(n)) return "🧺";
    if (/veg|sabzi|sabji|kirana/.test(n)) return "🥦";
    if (/fruit/.test(n)) return "🍎";
    if (/medic|pharm/.test(n)) return "💊";
    if (/meat|chicken|fish|egg/.test(n)) return "🍗";
    return "📝";
  }
  const uuid = () => (window.crypto && crypto.randomUUID ? crypto.randomUUID() : "xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx".replace(/x/g, () => (Math.random() * 16 | 0).toString(16)));

  const S = { ctx: null, uid: null, room: null, scope: "room", listId: null, lists: [], items: [], names: {}, busy: 0, celebrated: {} };
  const sb = () => MB.client();
  const cacheKey = () => "mb-needs:" + S.uid + ":" + S.scope + ":" + (S.scope === "room" && S.room ? S.room.id : "");

  function readCache() {
    try { const c = JSON.parse(localStorage.getItem(cacheKey()) || "null"); if (c && Array.isArray(c.lists)) { S.lists = c.lists; S.items = c.items || []; return true; } } catch (e) { /* ignore */ }
    S.lists = []; S.items = []; return false;
  }
  function writeCache() { try { localStorage.setItem(cacheKey(), JSON.stringify({ lists: S.lists, items: S.items, at: Date.now() })); } catch (e) { /* ignore */ } }

  async function fetchData() {
    if (S.scope === "room" && !S.room) { S.lists = []; S.items = []; return; }
    let q = sb().from("needs_lists").select("id, room_id, owner_id, scope, name, created_at, completed_at").eq("scope", S.scope);
    if (S.scope === "room") q = q.eq("room_id", S.room.id);
    const { data: lists, error } = await q.order("created_at", { ascending: true });
    if (error) throw error;
    const ids = (lists || []).map((l) => l.id);
    let items = [];
    if (ids.length) {
      const r = await sb().from("needs_items").select("id, list_id, text, qty, added_by, checked, checked_by, checked_at, created_at").in("list_id", ids).order("created_at", { ascending: true });
      if (r.error) throw r.error;
      items = r.data || [];
    }
    S.lists = (lists || []).filter((l) => S.scope !== "personal" || l.owner_id === S.uid);
    S.items = items;
    writeCache();
  }

  const itemsOf = (listId) => S.items.filter((i) => i.list_id === listId);
  function sortedItems(listId) {
    const all = itemsOf(listId);
    const open = all.filter((i) => !i.checked).sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
    const done = all.filter((i) => i.checked).sort((a, b) => String(a.checked_at || "").localeCompare(String(b.checked_at || "")));
    return open.concat(done);
  }
  function whoLabel(id) {
    if (!id) return "";
    if (id === S.uid) return "You";
    return S.names[id] || "Former member";
  }
  function countLine(listId) {
    const all = itemsOf(listId);
    const open = all.filter((i) => !i.checked).length;
    const done = all.length - open;
    if (!all.length) return "No items yet";
    if (!open) return "All done ✓";
    return open + " to buy" + (done ? " · " + done + " done" : "");
  }

  // ---------- rendering ----------
  function paintScope() {
    document.querySelectorAll(".needs-scope [data-scope]").forEach((b) => {
      const on = b.getAttribute("data-scope") === S.scope;
      b.classList.toggle("is-active", on);
      b.setAttribute("aria-selected", on ? "true" : "false");
    });
    const note = $("needs-note");
    if (note) note.textContent = S.scope === "room"
      ? (S.room ? "Everyone in " + (S.room.name || "the room") + " can see, add and tick these." : "Join or create a room to share lists.")
      : "Only you can see these lists.";
  }

  function render() {
    paintScope();
    const view = $("needs-view");
    if (!view) return;
    if (S.listId && !S.lists.some((l) => l.id === S.listId)) S.listId = null;
    view.innerHTML = S.listId ? detailHtml() : indexHtml();
    if (!S.listId) document.title = (S.scope === "room" ? "Room needs" : "Personal needs") + " · Monthly Budget";
  }

  function indexHtml() {
    if (S.scope === "room" && !S.room) {
      return '<div class="needs-empty"><p class="needs-empty-emoji" aria-hidden="true">🏠</p><p>Join or create a room first.</p><a class="primary-btn" href="dashboard.html">Go to Home</a></div>';
    }
    const cards = S.lists.slice().sort((a, b) => {
      const oa = itemsOf(a.id).filter((i) => !i.checked).length, ob = itemsOf(b.id).filter((i) => !i.checked).length;
      if (!!oa !== !!ob) return oa ? -1 : 1;
      return String(a.created_at).localeCompare(String(b.created_at));
    }).map((l) => {
      const open = itemsOf(l.id).filter((i) => !i.checked);
      const preview = open.slice(0, 4).map((i) => i.text).join(", ");
      const done = itemsOf(l.id).length && !open.length;
      return '<a class="home-row needs-list-card' + (done ? " is-done" : "") + '" href="needs.html?scope=' + S.scope + "&list=" + escapeHtml(l.id) + '" data-open-list="' + escapeHtml(l.id) + '">'
        + '<span class="home-row-icon" aria-hidden="true">' + storeEmoji(l.name) + "</span>"
        + '<span class="home-row-main"><span class="home-row-name">' + escapeHtml(l.name) + "</span>"
        + '<span class="home-row-sub">' + escapeHtml(countLine(l.id)) + "</span>"
        + (preview ? '<span class="home-row-meta">' + escapeHtml(preview) + "</span>" : "")
        + "</span>"
        + (open.length ? '<span class="needs-count" aria-label="' + open.length + ' to buy">' + open.length + "</span>" : "")
        + '<span class="home-chevron" aria-hidden="true"></span></a>';
    }).join("");
    const empty = S.lists.length ? "" : '<div class="needs-empty"><p class="needs-empty-emoji" aria-hidden="true">🛒</p><p>' + (S.scope === "room" ? "No room lists yet. Start one for your next DMart or Zepto run." : "No personal lists yet.") + "</p></div>";
    return empty + '<div class="home-list needs-lists">' + cards + '<button type="button" class="needs-new" id="needs-new"><span aria-hidden="true">＋</span> New list</button></div>';
  }

  function detailHtml() {
    const l = S.lists.find((x) => x.id === S.listId);
    document.title = l.name + " · Monthly Budget";
    const items = sortedItems(l.id);
    const checked = items.filter((i) => i.checked).length;
    const allDone = items.length > 0 && checked === items.length;
    const rows = items.map((i) => {
      const who = S.scope === "room" ? whoLabel(i.added_by) : "";
      return '<div class="needs-item' + (i.checked ? " is-checked" : "") + '" role="checkbox" tabindex="0" aria-checked="' + (i.checked ? "true" : "false") + '" data-item="' + escapeHtml(i.id) + '">'
        + '<span class="needs-check" aria-hidden="true">' + CHECK + "</span>"
        + '<span class="needs-item-main"><span class="needs-item-text">' + escapeHtml(i.text) + "</span>"
        + (i.qty ? '<span class="needs-qty">' + escapeHtml(i.qty) + "</span>" : "") + "</span>"
        + (who ? '<span class="needs-by">' + escapeHtml(who) + "</span>" : "")
        + '<button type="button" class="needs-item-more" data-item-more="' + escapeHtml(i.id) + '" aria-label="Edit or delete ' + escapeHtml(i.text) + '">' + DOTS + "</button></div>";
    }).join("");
    return '<div class="needs-detail-head">'
      + '<button type="button" class="needs-back" id="needs-back" aria-label="All lists">' + BACK + "</button>"
      + '<span class="home-row-icon needs-detail-icon" aria-hidden="true">' + storeEmoji(l.name) + "</span>"
      + '<div class="needs-detail-title"><h2>' + escapeHtml(l.name) + '</h2><p id="needs-count-line">' + escapeHtml(countLine(l.id)) + "</p></div>"
      + '<button type="button" class="needs-icon-btn" id="needs-list-menu" aria-label="List options">' + DOTS + "</button></div>"
      + (allDone ? '<div class="needs-done-banner" role="status"><span aria-hidden="true">🎉</span><span><strong>Shopping done!</strong> Everything on ' + escapeHtml(l.name) + " is checked off.</span></div>" : "")
      + '<form class="needs-add" id="needs-add" autocomplete="off"><input id="needs-add-input" type="text" maxlength="120" enterkeyhint="done" placeholder="Add an item, then press Enter" aria-label="New item" /><button type="submit" class="primary-btn needs-add-btn">Add</button></form>'
      + (items.length ? '<div class="needs-items">' + rows + "</div>" : '<p class="needs-hint">Add milk, veggies, snacks… anything for the next ' + escapeHtml(l.name) + " run.</p>")
      + (checked ? '<button type="button" class="text-btn needs-clear" id="needs-clear">Clear ' + checked + " checked</button>" : "");
  }

  // ---------- navigation ----------
  function setUrl(push) {
    const qs = "?scope=" + S.scope + (S.listId ? "&list=" + S.listId : "");
    try { history[push ? "pushState" : "replaceState"]({ needs: 1, scope: S.scope, list: S.listId }, "", "needs.html" + qs); } catch (e) { /* ignore */ }
  }
  function openList(id, push) {
    S.listId = id; setUrl(push !== false); render(); window.scrollTo(0, 0);
  }
  function backToIndex() {
    if (history.state && history.state.needs && history.state.list) history.back();
    else { S.listId = null; setUrl(false); render(); }
  }
  async function switchScope(scope) {
    if (scope === S.scope) return;
    S.scope = scope; S.listId = null; setUrl(false);
    readCache(); render();
    await refresh();
  }

  // ---------- writes ----------
  function fail(err) {
    console.warn(err);
    MB.showToast("Couldn't save that. Check your connection and try again.", "error");
  }
  async function guarded(fn) {
    S.busy++;
    try { return await fn(); } finally { S.busy--; }
  }

  function celebrate(listId) {
    const items = itemsOf(listId);
    if (!items.length || items.some((i) => !i.checked)) return;
    if (S.celebrated[listId]) return;
    S.celebrated[listId] = true;
    const l = S.lists.find((x) => x.id === listId);
    MB.showToast(S.scope === "room" ? "🎉 Shopping done! Everyone in the room gets a notification." : "🎉 All done on " + (l ? l.name : "your list") + "!", "ok");
  }

  async function toggleItem(id) {
    const it = S.items.find((i) => i.id === id);
    if (!it || it._saving) return;
    const was = it.checked;
    it.checked = !was; it.checked_at = it.checked ? new Date().toISOString() : null; it.checked_by = it.checked ? S.uid : null; it._saving = true;
    if (!it.checked) delete S.celebrated[it.list_id];
    render();
    if (it.checked) celebrate(it.list_id);
    const { error } = await guarded(() => sb().from("needs_items").update({ checked: it.checked }).eq("id", id));
    it._saving = false;
    if (error) { it.checked = was; delete S.celebrated[it.list_id]; render(); return fail(error); }
    writeCache();
  }

  async function addItem(text) {
    text = String(text || "").trim().slice(0, 120);
    if (!text || !S.listId) return;
    const row = { id: uuid(), list_id: S.listId, text, qty: null, added_by: S.uid, checked: false, checked_by: null, checked_at: null, created_at: new Date().toISOString() };
    S.items.push(row); delete S.celebrated[S.listId];
    render();
    const input = $("needs-add-input"); if (input) input.focus();
    const { error } = await guarded(() => sb().from("needs_items").insert({ id: row.id, list_id: row.list_id, text: row.text, added_by: S.uid }));
    if (error) { S.items = S.items.filter((i) => i.id !== row.id); render(); const inp = $("needs-add-input"); if (inp && !inp.value) inp.value = text; return fail(error); }
    writeCache();
  }

  async function createList(name) {
    name = String(name || "").trim().slice(0, 40);
    if (!name) return;
    const row = { id: uuid(), room_id: S.scope === "room" ? S.room.id : null, owner_id: S.uid, scope: S.scope, name, created_at: new Date().toISOString(), completed_at: null };
    const { error } = await guarded(() => sb().from("needs_lists").insert(row));
    if (error) return fail(error);
    S.lists.push(row); writeCache();
    openList(row.id, true);
    setTimeout(() => { const i = $("needs-add-input"); if (i) i.focus(); }, 60);
  }

  async function renameList(id, name) {
    name = String(name || "").trim().slice(0, 40);
    const l = S.lists.find((x) => x.id === id);
    if (!l || !name || name === l.name) return;
    const old = l.name; l.name = name; render();
    const { error } = await guarded(() => sb().from("needs_lists").update({ name }).eq("id", id));
    if (error) { l.name = old; render(); return fail(error); }
    writeCache();
  }

  async function deleteList(id) {
    const l = S.lists.find((x) => x.id === id);
    if (!l) return;
    const ok = await MB.confirmAction({ title: "Delete " + l.name + "?", message: S.scope === "room" ? "The list and its items go away for everyone in the room." : "The list and its items will be removed.", confirmLabel: "Delete list" });
    if (!ok) return;
    const { error } = await guarded(() => sb().from("needs_lists").delete().eq("id", id));
    if (error) return fail(error);
    S.lists = S.lists.filter((x) => x.id !== id); S.items = S.items.filter((i) => i.list_id !== id); writeCache();
    S.listId = null; setUrl(false); render();
    MB.showToast("List deleted", "ok");
  }

  async function clearChecked(id) {
    const n = itemsOf(id).filter((i) => i.checked).length;
    if (!n) return;
    const ok = await MB.confirmAction({ title: "Clear " + n + " checked item" + (n === 1 ? "" : "s") + "?", message: "Unchecked items stay on the list.", confirmLabel: "Clear checked" });
    if (!ok) return;
    const { error } = await guarded(() => sb().from("needs_items").delete().eq("list_id", id).eq("checked", true));
    if (error) return fail(error);
    S.items = S.items.filter((i) => !(i.list_id === id && i.checked)); writeCache(); render();
  }

  async function editItem(id, text, qty) {
    const it = S.items.find((i) => i.id === id);
    text = String(text || "").trim().slice(0, 120); qty = String(qty || "").trim().slice(0, 20) || null;
    if (!it || !text) return;
    const old = { text: it.text, qty: it.qty };
    it.text = text; it.qty = qty; render();
    const { error } = await guarded(() => sb().from("needs_items").update({ text, qty }).eq("id", id));
    if (error) { Object.assign(it, old); render(); return fail(error); }
    writeCache();
  }

  async function deleteItem(id) {
    const it = S.items.find((i) => i.id === id);
    if (!it) return;
    S.items = S.items.filter((i) => i.id !== id); render();
    const { error } = await guarded(() => sb().from("needs_items").delete().eq("id", id));
    if (error) { S.items.push(it); render(); return fail(error); }
    writeCache();
    if (itemsOf(it.list_id).length && !it.checked) celebrate(it.list_id);
  }

  // ---------- sheets ----------
  function closeSheet() { const el = $("needs-sheet"); if (el) el.remove(); window.removeEventListener("keydown", onSheetKey); }
  function onSheetKey(e) { if (e.key === "Escape") closeSheet(); }
  function openSheet(title, bodyHtml, bind) {
    closeSheet();
    const back = document.createElement("div");
    back.className = "sheet-backdrop"; back.id = "needs-sheet";
    back.innerHTML = '<div class="sheet needs-sheet" role="dialog" aria-modal="true" aria-labelledby="needs-sheet-title"><header class="sheet-head"><p class="sheet-title" id="needs-sheet-title">' + escapeHtml(title) + '</p><button type="button" class="sheet-close" data-sheet-close aria-label="Close">' + CLOSE + '</button></header><div class="sheet-body">' + bodyHtml + "</div></div>";
    back.addEventListener("click", (e) => { if (e.target === back || (e.target.closest && e.target.closest("[data-sheet-close]"))) closeSheet(); });
    document.body.appendChild(back);
    window.addEventListener("keydown", onSheetKey);
    if (bind) bind(back);
    return back;
  }

  function openNewListSheet() {
    const taken = new Set(S.lists.map((l) => l.name.toLowerCase()));
    const chips = SUGGEST.map(([n, e]) => '<button type="button" class="needs-suggest' + (taken.has(n.toLowerCase()) ? " is-taken" : "") + '" data-suggest="' + escapeHtml(n) + '"><span aria-hidden="true">' + e + "</span>" + escapeHtml(n) + "</button>").join("");
    openSheet("New list", '<p class="needs-sheet-label">Quick pick</p><div class="needs-suggest-grid">' + chips + '</div>'
      + '<p class="needs-sheet-label">Or name it yourself</p><form class="needs-add needs-sheet-form" id="needs-new-form"><input id="needs-new-name" type="text" maxlength="40" placeholder="e.g. Swiggy Instamart" aria-label="List name" /><button type="submit" class="primary-btn needs-add-btn">Create</button></form>', (el) => {
      el.querySelectorAll("[data-suggest]").forEach((b) => b.addEventListener("click", () => {
        const n = b.getAttribute("data-suggest");
        const existing = S.lists.find((l) => l.name.toLowerCase() === n.toLowerCase());
        closeSheet();
        if (existing) openList(existing.id, true); else createList(n);
      }));
      el.querySelector("#needs-new-form").addEventListener("submit", (e) => {
        e.preventDefault();
        const v = el.querySelector("#needs-new-name").value.trim();
        if (!v) return el.querySelector("#needs-new-name").focus();
        closeSheet(); createList(v);
      });
    });
  }

  function openFormSheet(title, fields, submitLabel, onSubmit) {
    const body = '<form class="needs-form" id="needs-form">' + fields.map((f) => '<label class="field"><span>' + escapeHtml(f.label) + '</span><input type="text" name="' + f.name + '" maxlength="' + f.max + '" value="' + escapeHtml(f.value || "") + '" placeholder="' + escapeHtml(f.placeholder || "") + '" /></label>').join("")
      + '<button type="submit" class="primary-btn needs-form-submit">' + escapeHtml(submitLabel) + "</button></form>";
    openSheet(title, body, (el) => {
      const form = el.querySelector("#needs-form");
      const first = form.querySelector("input"); if (first) { first.focus(); try { first.setSelectionRange(first.value.length, first.value.length); } catch (e) { /* ignore */ } }
      form.addEventListener("submit", (e) => {
        e.preventDefault();
        const vals = {}; form.querySelectorAll("input").forEach((i) => { vals[i.name] = i.value; });
        if (!String(vals[fields[0].name] || "").trim()) return first.focus();
        closeSheet(); onSubmit(vals);
      });
    });
  }

  function itemMenu(id) {
    const it = S.items.find((i) => i.id === id);
    if (!it) return;
    MB.openActionSheet({
      title: it.text,
      items: [
        { label: it.checked ? "Mark as not bought" : "Mark as bought", onSelect: () => toggleItem(id) },
        { label: "Edit item", onSelect: () => openFormSheet("Edit item", [{ name: "text", label: "Item", max: 120, value: it.text }, { name: "qty", label: "Quantity (optional)", max: 20, value: it.qty || "", placeholder: "e.g. 2 kg, 1 pack" }], "Save", (v) => editItem(id, v.text, v.qty)) },
        { label: "Delete item", danger: true, onSelect: () => deleteItem(id) },
      ],
    });
  }
  function listMenu() {
    const l = S.lists.find((x) => x.id === S.listId);
    if (!l) return;
    const checked = itemsOf(l.id).filter((i) => i.checked).length;
    MB.openActionSheet({
      title: l.name,
      items: [
        { label: "Rename list", onSelect: () => openFormSheet("Rename list", [{ name: "name", label: "List name", max: 40, value: l.name }], "Save", (v) => renameList(l.id, v.name)) },
        checked ? { label: "Clear " + checked + " checked", onSelect: () => clearChecked(l.id) } : null,
        { label: "Delete list", danger: true, onSelect: () => deleteList(l.id) },
      ].filter(Boolean),
    });
  }

  // ---------- events ----------
  let pressTimer = null, pressFired = false, pressStart = null;
  function bindEvents() {
    document.querySelectorAll(".needs-scope [data-scope]").forEach((b) => b.addEventListener("click", () => switchScope(b.getAttribute("data-scope"))));
    const view = $("needs-view");
    view.addEventListener("click", (e) => {
      const t = e.target;
      const open = t.closest("[data-open-list]");
      if (open) { e.preventDefault(); return openList(open.getAttribute("data-open-list"), true); }
      if (t.closest("#needs-new")) return openNewListSheet();
      if (t.closest("#needs-back")) return backToIndex();
      if (t.closest("#needs-list-menu")) return listMenu();
      if (t.closest("#needs-clear")) return clearChecked(S.listId);
      const more = t.closest("[data-item-more]");
      if (more) { e.stopPropagation(); return itemMenu(more.getAttribute("data-item-more")); }
      const row = t.closest("[data-item]");
      if (row) {
        if (pressFired) { pressFired = false; return; }
        return toggleItem(row.getAttribute("data-item"));
      }
    });
    view.addEventListener("keydown", (e) => {
      const row = e.target.closest && e.target.closest("[data-item]");
      if (row && e.target === row && (e.key === " " || e.key === "Enter")) { e.preventDefault(); toggleItem(row.getAttribute("data-item")); }
    });
    view.addEventListener("submit", (e) => {
      if (e.target.id !== "needs-add") return;
      e.preventDefault();
      const input = $("needs-add-input");
      const v = input.value; input.value = "";
      addItem(v);
    });
    // Long-press an item for edit/delete.
    view.addEventListener("pointerdown", (e) => {
      const row = e.target.closest && e.target.closest("[data-item]");
      if (!row || e.target.closest("[data-item-more]")) return;
      pressFired = false; pressStart = { x: e.clientX, y: e.clientY };
      clearTimeout(pressTimer);
      pressTimer = setTimeout(() => { pressFired = true; if (navigator.vibrate) { try { navigator.vibrate(12); } catch (err) { /* ignore */ } } itemMenu(row.getAttribute("data-item")); }, 520);
    });
    const cancel = () => clearTimeout(pressTimer);
    view.addEventListener("pointerup", cancel);
    view.addEventListener("pointercancel", cancel);
    view.addEventListener("pointermove", (e) => { if (pressStart && Math.hypot(e.clientX - pressStart.x, e.clientY - pressStart.y) > 10) cancel(); });
    view.addEventListener("contextmenu", (e) => { if (e.target.closest && e.target.closest("[data-item]")) e.preventDefault(); });
    window.addEventListener("popstate", (e) => {
      const st = e.state || {};
      const params = new URLSearchParams(location.search);
      const scope = st.scope || params.get("scope") || S.scope;
      if (scope !== S.scope) { S.scope = scope; readCache(); }
      S.listId = st.list || params.get("list") || null;
      closeSheet(); render();
    });
    document.addEventListener("visibilitychange", () => { if (!document.hidden) refreshSoon(); });
    window.addEventListener("focus", refreshSoon);
  }

  let refreshTimer = null;
  function refreshSoon() { clearTimeout(refreshTimer); refreshTimer = setTimeout(refresh, 350); }
  async function refresh() {
    if (S.busy) return refreshSoon();
    try {
      const before = JSON.stringify([S.lists, S.items]);
      await fetchData();
      if (S.busy) return refreshSoon();
      if (JSON.stringify([S.lists, S.items]) !== before) {
        const active = document.activeElement && document.activeElement.id === "needs-add-input";
        const val = active ? document.activeElement.value : "";
        render();
        if (active) { const i = $("needs-add-input"); if (i) { i.value = val; i.focus(); } }
      }
    } catch (err) { console.warn(err); }
  }

  function subscribe() {
    try {
      const ch = sb().channel("needs-" + S.uid + "-" + Date.now());
      ch.on("postgres_changes", { event: "*", schema: "public", table: "needs_items" }, refreshSoon)
        .on("postgres_changes", { event: "*", schema: "public", table: "needs_lists" }, refreshSoon)
        .subscribe();
    } catch (err) { console.warn(err); }
  }

  async function main() {
    const ctx = await MB.bootApp({ title: "Needs" });
    if (!ctx) return;
    S.ctx = ctx; S.uid = ctx.uid; S.room = ctx.room || null;
    const params = new URLSearchParams(location.search);
    S.scope = params.get("scope") === "personal" || !S.room ? "personal" : "room";
    if (params.get("scope") === "room") S.scope = "room";
    S.listId = params.get("list") || null;
    setUrl(false);
    bindEvents();
    readCache();
    render();
    if (S.room) MB.loadMembers(S.room.id).then((ms) => { (ms || []).forEach((m) => { S.names[m.id] = MB.firstName ? MB.firstName(m.display_name) : String(m.display_name || "").split(" ")[0]; }); render(); }).catch(() => {});
    try { await fetchData(); } catch (err) { console.warn(err); if (!S.lists.length) MB.showToast("Couldn't load your lists. Pull down or reopen to try again.", "error"); }
    render();
    // Lists already finished when the page opened don't toast again.
    S.lists.forEach((l) => { const it = itemsOf(l.id); if (it.length && it.every((i) => i.checked)) S.celebrated[l.id] = true; });
    subscribe();
  }
  (MB.runPage ? MB.runPage(main) : main().catch((err) => { console.error(err); MB.showPageError(MB.errorMessage(err)); }));
})();
