(() => {
  const MB = window.MB;
  const { $, escapeHtml, formatMoney } = MB;



  function revealRoomDashboard() {
    const empty = $("dash-empty");
    if (empty) {
      empty.hidden = true;
      empty.innerHTML = "";
    }
    const content = $("dash-content");
    if (!content) return;
    const stayHidden = new Set(["dash-empty", "push-banner", "onboard-invites", "join-pending-banner", "admin-joins", "pending-section"]);
    [...content.children].forEach((el) => {
      if (stayHidden.has(el.id)) return;
      el.hidden = false;
    });
  }

  function renderNoRoom() {
    const content = $("dash-content");
    if (!content) return;
    let host = $("dash-empty");
    if (!host) {
      host = document.createElement("div");
      host.id = "dash-empty";
      content.insertBefore(host, content.firstChild);
    }
    [...content.children].forEach((el) => {
      if (el.id !== "dash-empty") el.hidden = true;
    });
    host.hidden = false;
    host.innerHTML = `
      <section class="card">
        <h2>Set up your group</h2>
        <p class="card-sub">Create a group for home, friends, or a trip, or enter a 6-character invite code.</p>
        <form id="create-form" style="margin-top:16px">
          <label class="field"><span>Name</span><input type="text" id="new-room-name" maxlength="80" placeholder="e.g. Home, Goa trip" required /></label>
          <div class="field">
            <span>Type</span>
            <div class="group-type-grid" id="new-room-types">${(MB.GROUP_TYPES || []).map((t) => `<button type="button" class="group-type-opt${t.id === "home" ? " is-active" : ""}" data-type="${t.id}" aria-pressed="${t.id === "home" ? "true" : "false"}"><span aria-hidden="true">${t.emoji}</span><span>${escapeHtml(t.label)}</span></button>`).join("")}</div>
            <input type="hidden" id="new-room-type" value="home" />
          </div>
          <div id="trip-dates" hidden class="filters">
            <label class="field"><span>Start</span><input type="date" id="new-room-start" /></label>
            <label class="field"><span>End</span><input type="date" id="new-room-end" /></label>
          </div>
          <button type="submit" class="primary-btn">Create group</button>
        </form>
        <form id="join-form" style="margin-top:18px">
          <label class="field"><span>Invite code</span><input type="text" id="join-code" maxlength="6" placeholder="ABC123" autocapitalize="characters" /></label>
          <button type="submit" class="secondary-btn">Join group</button>
        </form>
        <p class="form-error" id="room-error" hidden></p>
      </section>`;
    const typeInput = $("new-room-type");
    const typeGrid = $("new-room-types");
    if (typeGrid && typeInput) {
      typeGrid.querySelectorAll("[data-type]").forEach((btn) => {
        btn.addEventListener("click", () => {
          typeInput.value = btn.getAttribute("data-type");
          typeGrid.querySelectorAll("[data-type]").forEach((b) => {
            const on = b === btn;
            b.classList.toggle("is-active", on);
            b.setAttribute("aria-pressed", on ? "true" : "false");
          });
          $("trip-dates").hidden = typeInput.value !== "trip";
        });
      });
    }
    $("create-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const name = $("new-room-name").value.trim();
      const typ = ($("new-room-type") && $("new-room-type").value) || "home";
      const { data, error } = await MB.client().rpc("create_room", {
        p_name: name,
        p_type: typ,
        p_start_date: typ === "trip" ? ($("new-room-start").value || null) : null,
        p_end_date: typ === "trip" ? ($("new-room-end").value || null) : null,
      });
      if (error) return MB.showError("room-error", MB.errorMessage(error));
      MB.setActiveRoomId(data.id);
      location.reload();
    });
    $("join-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const { data, error } = await MB.client().rpc("join_room", { p_code: $("join-code").value });
      if (error) return MB.showError("room-error", MB.errorMessage(error));
      if (data.status === "pending") {
        return MB.showError("room-error", "Your request to join " + (data.name || "this room") + " is waiting for approval.");
      }
      MB.setActiveRoomId(data.id);
      location.reload();
    });
    renderMyInvites().catch((e) => console.warn(e));
    const pendingJoin = (() => { try { return JSON.parse(sessionStorage.getItem("monthly-budget-join-pending") || "null"); } catch (e) { return null; } })();
    if (pendingJoin && pendingJoin.status === "pending") {
      const err = document.getElementById("room-error");
      if (err) { err.hidden = false; err.textContent = "Your request to join " + (pendingJoin.name || "the room") + " is waiting for approval."; }
    }
  }

  async function renderMyInvites(hostId) {
    const host = document.getElementById(hostId || "dash-content");
    try {
      const { data, error } = await MB.client().rpc("list_my_invites");
      if (error) throw error;
      const rows = Array.isArray(data) ? data : (data ? [data] : []);
      if (!rows.length) return;
      const box = document.getElementById("onboard-invites") || (() => {
        const s = document.createElement("section");
        s.className = "card";
        s.id = "onboard-invites";
        host.insertBefore(s, host.firstChild);
        return s;
      })();
      box.hidden = false;
      box.innerHTML = `<header class="card-head"><h2>Invites for you</h2></header>` + rows.map((i) => `
        <div class="pending-card" data-invite="${escapeHtml(i.id)}">
          <div><div class="item-title">${escapeHtml(i.room_name)}</div><div class="item-sub">Invited to your email ${escapeHtml(i.email)}</div></div>
          <div class="btn-row compact">
            <button type="button" class="primary-btn" data-accept-inv="${escapeHtml(i.id)}">Accept</button>
            <button type="button" class="danger-btn ghost" data-decline-inv="${escapeHtml(i.id)}">Decline</button>
          </div>
        </div>`).join("");
      box.querySelectorAll("[data-accept-inv], [data-decline-inv]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const accept = btn.hasAttribute("data-accept-inv");
          const id = btn.getAttribute("data-accept-inv") || btn.getAttribute("data-decline-inv");
          const { data, error } = await MB.client().rpc("respond_to_invite", { p_invite_id: id, p_accept: accept });
          if (error) return MB.showPageError(MB.errorMessage(error));
          if (accept && data && data.id) MB.setActiveRoomId(data.id);
          location.reload();
        });
      });
    } catch (e) { console.warn(e); }
  }

  async function renderJoinRequests(roomId, preloaded) {
    const box = document.getElementById("admin-joins");
    const list = document.getElementById("join-request-list");
    if (!box || !list) return;
    let data = preloaded;
    if (!data) {
      const res = await MB.client().from("join_requests").select("id, user_id, status, created_at").eq("room_id", roomId).eq("status", "pending").order("created_at");
      if (res.error || !res.data || !res.data.length) return;
      data = res.data;
    }
    if (!data.length) return;
    const ids = data.map((r) => r.user_id);
    const needNames = data.some((r) => !r.display_name);
    let profiles = [];
    if (needNames && ids.length) {
      const res = await MB.client().from("profiles").select("id, display_name, avatar_url").in("id", ids);
      profiles = res.data || [];
    }
    box.hidden = false;
    list.innerHTML = data.map((r) => {
      const p = profiles.find((x) => x.id === r.user_id) || {};
      const person = { id: r.user_id, display_name: r.display_name || p.display_name || "Someone", avatar_url: r.avatar_url || p.avatar_url };
      return `<div class="pending-card">
        <div><div class="item-title">${MB.personChip(person, null, "md")}</div><div class="item-sub">Asked to join with the room code</div></div>
        <div class="btn-row compact">
          <button type="button" class="primary-btn" data-approve="${escapeHtml(r.id)}">Approve</button>
          <button type="button" class="danger-btn ghost" data-reject="${escapeHtml(r.id)}">Reject</button>
        </div>
      </div>`;
    }).join("");
    list.querySelectorAll("[data-approve], [data-reject]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const approve = btn.hasAttribute("data-approve");
        const id = btn.getAttribute("data-approve") || btn.getAttribute("data-reject");
        const { error } = await MB.client().rpc(approve ? "approve_join_request" : "reject_join_request", { p_request_id: id });
        if (error) return MB.showPageError(MB.errorMessage(error));
        location.reload();
      });
    });
  }


  async function setupPushBanner() {
    const banner = $("push-banner");
    if (!banner) return;
    const snoozedUntil = (() => { try { return Number(localStorage.getItem("mb-push-banner-snooze") || 0); } catch (e) { return 0; } })();
    const optedOut = (() => { try { return localStorage.getItem("mb-push-opted-out") === "1"; } catch (e) { return false; } })();
    if (optedOut || snoozedUntil > Date.now()) { banner.hidden = true; return; }
    const st = MB.pushStatus ? await MB.pushStatus() : { supported: false };
    // Show whenever this device is not actually registered, even if it was enabled before.
    if (!st.supported || (st.permission === "granted" && st.subscribed)) { banner.hidden = true; return; }
    if (MB.isIosDevice()) {
      const hint = $("dash-ios-hint");
      if (hint) hint.hidden = false;
    }
    const sub = banner.querySelector(".card-sub");
    if (sub) {
      sub.textContent = st.permission === "denied"
        ? "Notifications are blocked for this app. Turn them on in your phone's settings for Monthly Budget (or Chrome), then tap Enable. You'll hear about new shares and payments right away."
        : "Turn on notifications on this phone so you hear about new shares to accept and payments right away, even when the app is closed.";
    }
    banner.hidden = false;
    if (banner.dataset.bound) return;
    banner.dataset.bound = "1";
    $("push-banner-dismiss").addEventListener("click", () => {
      try { localStorage.setItem("mb-push-banner-snooze", String(Date.now() + 3 * 24 * 60 * 60 * 1000)); } catch (e) { /* ignore */ }
      banner.hidden = true;
    });
    $("push-banner-enable").addEventListener("click", async () => {
      const err = $("push-banner-error");
      if (err) { err.hidden = true; err.textContent = ""; }
      try {
        await MB.subscribePush();
        banner.hidden = true;
        if (MB.toast) MB.toast("Notifications are on for this phone.");
      } catch (e) {
        if (err) { err.hidden = false; err.textContent = MB.errorMessage(e); }
      }
    });
  }

  const CENT = 0.005;

  function roomStats(room, members, packed, userId) {
    const expenses = (packed && packed.expenses) || [];
    const splits = (packed && packed.splits) || [];
    const settlements = (packed && packed.settlements) || [];
    const balances = MB.memberBalances(members || [], expenses, splits, settlements);
    const transfers = MB.myTransfers(balances, userId, expenses, splits, settlements);
    let owed = 0;
    let owe = 0;
    transfers.forEach((t) => {
      if (t.to && t.to.id === userId) owed += Number(t.amount) || 0;
      else if (t.from && t.from.id === userId) owe += Number(t.amount) || 0;
    });
    const headline = MB.balanceHeadline(userId, balances, expenses, splits, settlements);
    return {
      room,
      members: members || [],
      owed,
      owe,
      net: owed - owe,
      entries: expenses.length,
      total: expenses.reduce((s, e) => s + (Number(e && e.amount) || 0), 0),
      headline,
      loaded: !!packed,
    };
  }

  function memberNames(members, userId) {
    const others = (members || []).filter((m) => m.id !== userId).map((m) => MB.firstName(m.display_name || "Member"));
    const shown = others.slice(0, 3);
    const extra = others.length - shown.length;
    return ["You"].concat(shown).join(", ") + (extra > 0 ? " +" + extra : "");
  }

  function signedMoney(n) {
    if (Math.abs(n) < CENT) return formatMoney(0);
    return (n > 0 ? "+" : "−") + formatMoney(Math.abs(n));
  }

  function roomRowHtml(st) {
    const r = st.room;
    const meta = MB.roomTypeMeta(r.type);
    let right;
    if (!st.loaded) right = `<span class="home-row-amt is-muted">…</span>`;
    else if (st.net > CENT) right = `<span class="home-row-label">You are owed</span><span class="home-row-amt is-owed">${escapeHtml(formatMoney(st.net))}</span>`;
    else if (st.net < -CENT) right = `<span class="home-row-label">You owe</span><span class="home-row-amt is-owe">${escapeHtml(formatMoney(-st.net))}</span>`;
    else right = `<span class="home-row-amt is-settled">Settled</span>`;
    const entries = st.loaded ? (st.entries + (st.entries === 1 ? " entry" : " entries") + " · Total " + formatMoney(st.total)) : "Loading…";
    return `<a class="home-row" href="room.html" data-room-id="${escapeHtml(r.id)}">
      <span class="home-row-icon" aria-hidden="true">${meta.emoji}</span>
      <span class="home-row-main">
        <span class="home-row-name">${escapeHtml(r.name || "Room")}</span>
        <span class="home-row-sub">${escapeHtml(memberNames(st.members, MB.uid()))}</span>
        <span class="home-row-meta">${escapeHtml(entries)}</span>
      </span>
      <span class="home-row-right">${right}</span>
    </a>`;
  }

  function personalRowHtml(info) {
    const entries = info ? (info.count + (info.count === 1 ? " entry" : " entries") + " this month") : "Loading…";
    return `<a class="home-row" href="personal.html">
      <span class="home-row-icon is-personal" aria-hidden="true">👛</span>
      <span class="home-row-main">
        <span class="home-row-name">Personal expenses</span>
        <span class="home-row-sub">Only you</span>
        <span class="home-row-meta">${escapeHtml(entries)}</span>
      </span>
      <span class="home-row-right"><span class="home-row-label">Total logged</span><span class="home-row-amt is-personal">${escapeHtml(info ? formatMoney(info.total) : "…")}</span></span>
    </a>`;
  }

  function bindRoomRows() {
    const list = $("room-list");
    if (!list || list.dataset.bound) return;
    list.dataset.bound = "1";
    list.addEventListener("click", (e) => {
      const row = e.target.closest && e.target.closest("[data-room-id]");
      if (!row) return;
      const id = row.getAttribute("data-room-id");
      if (id && id !== MB.getActiveRoomId()) MB.setActiveRoomId(id);
    });
  }

  function genericRemindHref(room) {
    const name = (room && room.name) || "our room";
    const period = (room && MB.isTripRoom(room)) ? "this trip" : "this month";
    return "https://wa.me/?text=" + encodeURIComponent("Hi! Just a reminder to settle up for " + name + " on Monthly Budget " + period + ".");
  }

  function paintHero(stats) {
    const owed = stats.reduce((s, x) => s + x.owed, 0);
    const owe = stats.reduce((s, x) => s + x.owe, 0);
    const net = owed - owe;
    const hero = $("hero-status");
    if (!hero) return;
    const state = net > CENT ? "is-owed" : (net < -CENT ? "is-owe" : "is-settled");
    hero.className = "home-balance " + state;
    $("home-net").textContent = signedMoney(net);
    $("hero-line").textContent = net > CENT
      ? "Overall, friends owe you " + formatMoney(net)
      : (net < -CENT ? "Overall, you owe " + formatMoney(-net) : "You're all settled up");
    $("tot-owed").textContent = formatMoney(owed);
    $("tot-owe").textContent = formatMoney(owe);

    const settle = $("hero-settle");
    const oweRoom = stats.filter((x) => x.owe > CENT).sort((a, b) => b.owe - a.owe)[0];
    if (settle) {
      settle.hidden = !oweRoom;
      if (oweRoom) settle.setAttribute("data-room-id", oweRoom.room.id);
    }
    const remind = $("hero-remind");
    const owedRoom = stats.filter((x) => x.owed > CENT).sort((a, b) => b.owed - a.owed)[0];
    if (remind) {
      if (owedRoom) {
        const h = owedRoom.headline;
        const single = h && h.counterpart && (h.lines || []).filter((l) => l.direction === "owed").length === 1;
        remind.href = (single && MB.remindWhatsAppHref(h, owedRoom.room)) || genericRemindHref(owedRoom.room);
        remind.innerHTML = (MB.ICONS && MB.ICONS.wa ? MB.ICONS.wa : "") + "<span>Remind</span>";
        remind.hidden = false;
      } else {
        remind.hidden = true;
      }
    }
    if (settle) settle.classList.toggle("is-primary", net < -CENT);
    if (remind) remind.classList.toggle("is-primary", net >= -CENT);
    const actions = $("hero-actions");
    if (actions) actions.hidden = (!settle || settle.hidden) && (!remind || remind.hidden);
    if (settle && !settle.dataset.bound) {
      settle.dataset.bound = "1";
      settle.addEventListener("click", () => {
        const id = settle.getAttribute("data-room-id");
        if (id && id !== MB.getActiveRoomId()) MB.setActiveRoomId(id);
      });
    }
  }

  function paintRooms(stats, personal) {
    const list = $("room-list");
    if (!list) return;
    list.innerHTML = stats.map(roomRowHtml).join("") + personalRowHtml(personal);
    bindRoomRows();
  }

  async function loadPersonal(month) {
    const b = MB.monthBounds(month);
    const rows = await MB.loadPersonalRange(b.start, b.end);
    const spent = (rows || []).filter((r) => r && r.type === "expense");
    return { count: spent.length, total: spent.reduce((s, r) => s + (Number(r.amount) || 0), 0) };
  }

  async function loadWaiting(rooms) {
    const ids = new Set((rooms || []).map((r) => r.id));
    const { data: splits, error } = await MB.client().from("expense_splits")
      .select("expense_id").eq("user_id", MB.uid()).eq("status", "pending");
    if (error) throw error;
    const expenseIds = [...new Set((splits || []).map((s) => s.expense_id))];
    if (!expenseIds.length) return { count: 0, roomId: null };
    const { data: exps, error: exErr } = await MB.client().from("room_expenses").select("id, room_id").in("id", expenseIds);
    if (exErr) throw exErr;
    const mine = (exps || []).filter((e) => ids.has(e.room_id));
    const roomIds = [...new Set(mine.map((e) => e.room_id))];
    return { count: mine.length, roomId: roomIds.length === 1 ? roomIds[0] : null };
  }

  function paintWaiting(info) {
    const row = $("pending-section");
    if (!row) return;
    const n = (info && info.count) || 0;
    row.hidden = n < 1;
    if (n < 1) return;
    $("pending-text").textContent = n + (n === 1 ? " bill waiting for you" : " bills waiting for you");
    if (info.roomId) row.setAttribute("data-room-id", info.roomId);
    else row.removeAttribute("data-room-id");
    if (!row.dataset.bound) {
      row.dataset.bound = "1";
      row.addEventListener("click", () => {
        const id = row.getAttribute("data-room-id");
        if (id && id !== MB.getActiveRoomId()) MB.setActiveRoomId(id);
      });
    }
  }

  async function main() {
    const ctx = await MB.bootApp({ title: "Home", month: true });
    if (!ctx) return;
    setupPushBanner().catch(() => {});
    if (!ctx.room) return renderNoRoom();
    revealRoomDashboard();
    if (!$("hero-status") || !$("room-list")) {
      location.reload();
      return;
    }
    const rooms = (ctx.rooms || []).filter((r) => r && !r.archived_at);
    if (!rooms.some((r) => r.id === ctx.room.id)) rooms.unshift(ctx.room);
    const activeMembers = (ctx.members && ctx.members.length) ? ctx.members : await MB.loadMembers(ctx.room.id);
    const activePacked = (ctx.expenses && ctx.splits) ? ctx : await MB.loadMonthData(ctx.room.id, ctx.month, ctx.room);
    const activeStats = roomStats(ctx.room, activeMembers, activePacked, ctx.uid);

    // First paint: the active room is ready now; others fill in below.
    const initial = rooms.map((r) => (r.id === ctx.room.id ? activeStats : roomStats(r, [], null, ctx.uid)));
    paintHero(initial.filter((x) => x.loaded));
    paintRooms(initial, null);
    const waitingFallback = (MB.pendingWithExpense ? MB.pendingWithExpense(ctx.pending, ctx.expenses) : (ctx.pending || [])).length;
    paintWaiting({ count: waitingFallback, roomId: waitingFallback ? ctx.room.id : null });

    const others = rooms.filter((r) => r.id !== ctx.room.id);
    const [otherStats, personal, waiting] = await Promise.all([
      Promise.all(others.map(async (r) => {
        try {
          const [members, packed] = await Promise.all([MB.loadMembers(r.id), MB.loadMonthData(r.id, ctx.month, r)]);
          return roomStats(r, members, packed, ctx.uid);
        } catch (err) {
          console.warn(err);
          return roomStats(r, [], { expenses: [], splits: [], settlements: [] }, ctx.uid);
        }
      })),
      loadPersonal(ctx.month).catch((err) => { console.warn(err); return { count: 0, total: 0 }; }),
      loadWaiting(rooms).catch((err) => { console.warn(err); return null; }),
    ]);
    const byId = new Map(otherStats.map((x) => [x.room.id, x]));
    const all = rooms.map((r) => (r.id === ctx.room.id ? activeStats : byId.get(r.id))).filter(Boolean);
    paintHero(all);
    $("tot-personal").textContent = formatMoney(personal.total);
    paintRooms(all, personal);
    if (waiting) paintWaiting(waiting);

    if (ctx.isAdmin) await renderJoinRequests(ctx.room.id, ctx.joinRequests);
    await renderMyInvites("dash-content");
  }

  (MB.runPage ? MB.runPage(main) : main().catch((err) => { console.error(err); MB.showPageError(MB.errorMessage(err)); }));
})();
