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
    $("create-form")?.addEventListener("submit", async (e) => {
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
    $("join-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const { data, error } = await MB.client().rpc("join_room", { p_code: $("join-code").value });
      if (error) return MB.showError("room-error", MB.errorMessage(error));
      if (data.status === "pending") {
        return MB.showError("room-error", "Your request to join " + (data.name || "this room") + " is waiting for approval.");
      }
      MB.setActiveRoomId(data.id);
      MB.flagInstallCard();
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
    $("push-banner-dismiss")?.addEventListener("click", () => {
      try { localStorage.setItem("mb-push-banner-snooze", String(Date.now() + 3 * 24 * 60 * 60 * 1000)); } catch (e) { /* ignore */ }
      banner.hidden = true;
    });
    $("push-banner-enable")?.addEventListener("click", async () => {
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

  // Balance = ALL-TIME (every bill and payment ever). Entries/total = the month chosen at the top.
  function roomStats(room, members, all, userId, month, waiting) {
    const expenses = (all && all.expenses) || [];
    const splits = (all && all.splits) || [];
    const settlements = (all && all.settlements) || [];
    const balances = MB.memberBalances(members || [], expenses, splits, settlements);
    const transfers = MB.myTransfers(balances, userId);
    let owed = 0;
    let owe = 0;
    const lines = [];
    transfers.forEach((t) => {
      if (t.to && t.to.id === userId) {
        owed += Number(t.amount) || 0;
        lines.push({ room, person: t.from, amount: Number(t.amount) || 0, dir: "owed" });
      } else if (t.from && t.from.id === userId) {
        owe += Number(t.amount) || 0;
        lines.push({ room, person: t.to, amount: Number(t.amount) || 0, dir: "owe" });
      }
    });
    const monthExpenses = expenses.filter((e) => MB.inMonth(e, month));
    return {
      room,
      members: members || [],
      data: all || null,
      owed,
      owe,
      net: owed - owe,
      lines,
      entries: monthExpenses.length,
      total: monthExpenses.reduce((s, e) => s + (Number(e && e.amount) || 0), 0),
      waiting: waiting || 0,
      loaded: !!all,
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
    if (!st.loaded) right = `<span class="home-row-amt is-muted">${MB.isOffline() ? "" : "…"}</span>`;
    else if (st.net > CENT) right = `<span class="home-row-label">You are owed</span><span class="home-row-amt is-owed">${escapeHtml(formatMoney(st.net))}</span>`;
    else if (st.net < -CENT) right = `<span class="home-row-label">You owe</span><span class="home-row-amt is-owe">${escapeHtml(formatMoney(-st.net))}</span>`;
    else if (st.waiting > 0) right = `<span class="home-row-label">Not settled</span><span class="home-row-amt is-muted">${st.waiting} bill${st.waiting === 1 ? "" : "s"} to accept</span>`;
    else right = `<span class="home-row-amt is-settled">Settled</span>`;
    const entries = st.loaded ? ("This month: " + st.entries + (st.entries === 1 ? " bill" : " bills") + " · " + formatMoney(st.total)) : (MB.isOffline() ? "" : "Loading…");
    return `<a class="home-row" href="dashboard.html" data-room-id="${escapeHtml(r.id)}">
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
    const entries = info ? ("This month: " + info.count + (info.count === 1 ? " entry" : " entries")) : (MB.isOffline() ? "" : "Loading…");
    return `<a class="home-row" href="personal.html">
      <span class="home-row-icon is-personal" aria-hidden="true">👛</span>
      <span class="home-row-main">
        <span class="home-row-name">Personal expenses</span>
        <span class="home-row-sub">Only you</span>
        <span class="home-row-meta">${escapeHtml(entries)}</span>
      </span>
      <span class="home-row-right"><span class="home-row-label">Spent this month</span><span class="home-row-amt is-personal">${escapeHtml(info ? formatMoney(info.total) : "…")}</span></span>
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
    return "https://wa.me/?text=" + encodeURIComponent("Hi! Just a reminder to settle up for " + name + " on Monthly Budget.");
  }

  let heroStats = [];
  function paintHero(stats) {
    heroStats = stats;
    const owed = stats.reduce((s, x) => s + x.owed, 0);
    const owe = stats.reduce((s, x) => s + x.owe, 0);
    const net = owed - owe;
    const hero = $("hero-status");
    if (!hero) return;
    const state = net > CENT ? "is-owed" : (net < -CENT ? "is-owe" : "is-settled");
    hero.className = "home-balance " + state;
    // One overall line: everything so far, all rooms, all months together.
    $("home-net").textContent = Math.abs(net) < CENT ? "All settled up" : formatMoney(Math.abs(net));
    $("hero-line").textContent = net > CENT
      ? "Friends owe you this in total"
      : (net < -CENT ? "You owe friends this in total" : "You don't owe anyone and nobody owes you");
    paintPeople(stats);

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
        remind.href = genericRemindHref(owedRoom.room);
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
    bindHeroSheet();
    if (settle && !settle.dataset.bound) {
      settle.dataset.bound = "1";
      settle.addEventListener("click", () => {
        const id = settle.getAttribute("data-room-id");
        if (id && id !== MB.getActiveRoomId()) MB.setActiveRoomId(id);
      });
    }
  }

  // ---------- "How this adds up": tap the balance card ----------
  function bindHeroSheet() {
    const hero = $("hero-status");
    if (!hero || hero.dataset.sheetBound) return;
    hero.dataset.sheetBound = "1";
    // Settle up / Remind keep doing their own thing.
    const actions = $("hero-actions");
    if (actions) actions.addEventListener("click", (e) => e.stopPropagation());
    hero.addEventListener("click", (e) => {
      if (e.target.closest && e.target.closest("#hero-actions")) return;
      openBreakdownSheet();
    });
    hero.addEventListener("keydown", (e) => {
      if ((e.key === "Enter" || e.key === " ") && e.target === hero) { e.preventDefault(); openBreakdownSheet(); }
    });
  }

  function shortDate(d) {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(d || ""));
    if (!m) return "";
    return Number(m[3]) + " " + ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][Number(m[2]) - 1];
  }

  // Textbook-style column addition: amounts stacked and right-aligned, a rule, then the total.
  const SYMBOL = () => formatMoney(0).replace(/[\d.,\s\u00a0]/g, "");
  function numFmt(n, cents) {
    const v = Math.abs(n);
    try {
      return v.toLocaleString("en-IN", { minimumFractionDigits: cents ? 2 : 0, maximumFractionDigits: cents ? 2 : 0 });
    } catch (e) { return cents ? v.toFixed(2) : String(Math.round(v)); }
  }
  const hasCents = (list) => list.some((n) => Math.abs(Math.round(n * 100) % 100) > 0);
  // One written line of the sum. sign: +1 or -1 (shown as "−" in front of the number).
  function lineHtml(label, meta, n, cents, cls) {
    const sign = n < 0 ? "−\u2009" : "";
    return `<li class="bd-line${cls ? " " + cls : ""}"><span class="bd-l-label">${escapeHtml(label)}${meta ? `<span class="bd-l-meta">${escapeHtml(meta)}</span>` : ""}</span><span class="bd-l-num">${sign}${escapeHtml(numFmt(n, cents))}</span></li>`;
  }

  const BD_VISIBLE = 6;
  function personHtml(p, idx, room) {
    const f = MB.firstName(p.name);
    const settled = Math.abs(p.final) < 0.005;
    // Orient every number toward the heading, so the sum reads as positive: "Amith owes you" or "You owe Prasad".
    const dir = (p.final > 0.004 || (settled && p.direct >= 0)) ? 1 : -1;
    const owed = dir > 0;
    const heading = settled ? "Nothing to pay " + f : (owed ? f + " owes you" : "You owe " + f);
    const amtCls = settled ? "is-muted" : (owed ? "is-owed" : "is-owe");
    const cents = hasCents([p.final, p.direct, p.adjust].concat(p.items.map((it) => it.amount)));
    const key = "bd-" + room.id.slice(0, 8) + "-" + idx;
    const lines = p.items.map((it) => {
      const v = it.amount * dir;
      if (it.kind === "payment") {
        const mine = it.paidBy === MB.uid();
        return lineHtml(mine ? "You paid " + f : f + " paid you", shortDate(it.date) ? " · " + shortDate(it.date) : "", v, cents);
      }
      const who = it.paidBy === MB.uid() ? "you paid" : f + " paid";
      return lineHtml(it.label, " · " + [shortDate(it.date), who].filter(Boolean).join(" · "), v, cents);
    });
    let note = "";
    let tail = "";
    if (Math.abs(p.adjust) >= 0.005) {
      const via = p.via.map((n) => MB.firstName(n));
      const names = via.length ? (via.length === 1 ? via[0] : via.slice(0, -1).join(", ") + " and " + via[via.length - 1]) : "";
      tail = `<div class="bd-rule is-thin" aria-hidden="true"></div><ul class="bd-lines">${lineHtml("Bills and payments between you two", "", p.direct * dir, cents, "is-sub")}${lineHtml("Netted across the room", "", p.adjust * dir, cents, "is-adjust")}</ul>`;
      note = `<p class="bd-note">Balances in ${escapeHtml(room.name || "this room")} are netted together${names ? " (" + escapeHtml(names) + (via.length === 1 ? " is" : " are") + " in between)" : ""}, so payments go to fewer people. That moves ${escapeHtml(formatMoney(Math.abs(p.adjust)))}.</p>`;
    }
    const shown = lines.slice(0, BD_VISIBLE).join("");
    const extra = lines.slice(BD_VISIBLE);
    const more = extra.length
      ? `<ul class="bd-lines bd-lines-more" hidden>${extra.join("")}</ul><button type="button" class="bd-more" data-more="${extra.length}">Show ${extra.length} more</button>`
      : "";
    const none = p.items.length ? "" : `<p class="bd-none">No bills or payments directly between you and ${escapeHtml(f)}.</p>`;
    const total = settled ? formatMoney(0) : formatMoney(Math.abs(p.final));
    return `<div class="bd-person">
      <button type="button" class="bd-person-head" aria-expanded="true" aria-controls="${key}">
        <span class="bd-person-text">${escapeHtml(heading)}</span>
        <span class="bd-amt bd-collapsed-amt ${amtCls}">${escapeHtml(total)}</span>
        <span class="bd-chev" aria-hidden="true"></span>
      </button>
      <div class="bd-detail" id="${key}">
        ${none}
        <ul class="bd-lines">${shown}</ul>${more}${tail}
        <div class="bd-rule" aria-hidden="true"></div>
        <div class="bd-total"><span>Total</span><span class="bd-l-num ${amtCls}">${escapeHtml(total)}</span></div>
        ${note}
      </div>
    </div>`;
  }

  function notCountedHtml(list) {
    if (!list.length) return "";
    return `<div class="bd-pending"><p class="bd-pending-title">Not counted yet</p><ul class="bd-items">${list.map((n) => {
      const f = MB.firstName(n.name);
      const what = n.kind === "payment" ? (n.amount > 0 ? "You paid " + f : f + " paid you") : n.label;
      const sub = [shortDate(n.date), n.why].filter(Boolean).join(" · ");
      return `<li class="bd-item"><span class="bd-item-main"><span class="bd-item-title">${escapeHtml(what)}</span><span class="bd-item-sub">${escapeHtml(sub)}</span></span><span class="bd-amt is-muted">${escapeHtml(formatMoney(Math.abs(n.amount)))}</span></li>`;
    }).join("")}</ul></div>`;
  }

  function breakdownHtml(stats) {
    const uid = MB.uid();
    const rooms = stats.filter((x) => x.loaded).map((x) => ({ st: x, b: MB.pairBreakdown(x.members, x.data.expenses, x.data.splits, x.data.settlements, uid) }));
    // The totals are the card's own numbers; the people below must add up to them.
    const owed = stats.reduce((s, x) => s + x.owed, 0);
    const owe = stats.reduce((s, x) => s + x.owe, 0);
    const net = owed - owe;
    const sumOwed = rooms.reduce((s, r) => s + r.b.owed, 0);
    const sumOwe = rooms.reduce((s, r) => s + r.b.owe, 0);
    if (Math.abs(sumOwed - owed) > 0.005 || Math.abs(sumOwe - owe) > 0.005) console.warn("Breakdown does not match the card", { owed, owe, sumOwed, sumOwe });
    const netCls = net > CENT ? "is-owed" : (net < -CENT ? "is-owe" : "is-muted");
    const topCents = hasCents([owed, owe, net]);
    let html = `<section class="bd-sum" aria-label="The total">
      <ul class="bd-lines">${lineHtml("You are owed", "", owed, topCents)}${lineHtml("You owe", "", -owe, topCents)}</ul>
      <div class="bd-rule" aria-hidden="true"></div>
      <div class="bd-total"><span>Overall</span><span class="bd-l-num ${netCls}">${escapeHtml(Math.abs(net) < CENT ? formatMoney(0) : (net < 0 ? "−\u2009" : "") + SYMBOL() + numFmt(net, topCents))}</span></div>
      <p class="bd-small">Your own personal spending isn't included.</p>
    </section>`;
    const shown = rooms.filter((r) => r.b.people.length || r.b.notCounted.length);
    if (!shown.length) html += `<p class="bd-empty">Nothing to add up yet. You don't owe anyone and nobody owes you.</p>`;
    shown.forEach((r) => {
      const multi = rooms.length > 1;
      const rn = r.st.room.name || "Room";
      const roomNet = r.b.net;
      html += `<section class="bd-room">
        <div class="bd-room-head"><h3>${escapeHtml(multi ? rn : "Who it comes from")}</h3>${r.b.people.length ? `<span class="bd-amt ${roomNet > CENT ? "is-owed" : (roomNet < -CENT ? "is-owe" : "is-muted")}">${escapeHtml(Math.abs(roomNet) < CENT ? formatMoney(0) : signedMoney(roomNet))}</span>` : ""}</div>
        ${r.b.people.length ? `<div class="bd-people">${r.b.people.map((p, i) => personHtml(p, i, r.st.room)).join("")}</div>` : `<p class="bd-empty is-small">Nothing owed here.</p>`}
        ${notCountedHtml(r.b.notCounted)}
      </section>`;
    });
    return html;
  }

  function openBreakdownSheet() {
    if (!heroStats.length) return;
    MB.closeActionSheet();
    const back = document.createElement("div");
    back.className = "sheet-backdrop";
    back.id = "action-sheet";
    back.innerHTML = `<div class="sheet action-sheet bd-sheet" role="dialog" aria-modal="true" aria-labelledby="action-sheet-title">
      <header class="sheet-head">
        <p class="sheet-title" id="action-sheet-title">How this adds up</p>
        <button type="button" class="sheet-close" id="action-sheet-close" aria-label="Close">${MB.ICONS.close}</button>
      </header>
      <div class="sheet-body">${breakdownHtml(heroStats)}</div>
    </div>`;
    back.addEventListener("click", (e) => { if (e.target === back) MB.closeActionSheet(); });
    back.querySelectorAll(".bd-person-head").forEach((btn) => {
      btn.addEventListener("click", () => {
        const open = btn.getAttribute("aria-expanded") === "true";
        btn.setAttribute("aria-expanded", open ? "false" : "true");
        const panel = document.getElementById(btn.getAttribute("aria-controls"));
        if (panel) panel.hidden = open;
      });
    });
    back.querySelectorAll(".bd-more").forEach((btn) => {
      btn.addEventListener("click", () => {
        const list = btn.previousElementSibling;
        const open = !list.hidden;
        list.hidden = open;
        btn.textContent = open ? "Show " + btn.getAttribute("data-more") + " more" : "Show fewer";
      });
    });
    document.body.appendChild(back);
    const closeBtn = $("action-sheet-close");
    if (closeBtn) closeBtn.addEventListener("click", () => MB.closeActionSheet());
    const onEsc = (e) => {
      if (!document.getElementById("action-sheet")) { window.removeEventListener("keydown", onEsc); return; }
      if (e.key === "Escape") { window.removeEventListener("keydown", onEsc); MB.closeActionSheet(); }
    };
    window.addEventListener("keydown", onEsc);
    try { closeBtn.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
  }

  // One row per person: "Amith owes you ₹307.33".
  function paintPeople(stats) {
    const host = $("people-list");
    const section = $("people-section");
    if (!host || !section) return;
    const lines = [];
    stats.forEach((x) => (x.lines || []).forEach((l) => lines.push(l)));
    lines.sort((a, b) => b.amount - a.amount);
    section.hidden = !lines.length;
    const multiRoom = stats.filter((x) => x.loaded).length > 1;
    host.innerHTML = lines.map((l) => {
      const name = MB.firstName((l.person && (l.person.name || l.person.display_name)) || "Roommate");
      const text = l.dir === "owed" ? (name + " owes you") : ("You owe " + name);
      const room = multiRoom && l.room ? (l.room.name || "Room") : "";
      return `<a class="home-row people-row" href="settle.html" data-room-id="${escapeHtml(l.room.id)}">
        <span class="home-row-main"><span class="home-row-name">${escapeHtml(text)}</span>${room ? `<span class="home-row-sub">${escapeHtml(room)}</span>` : ""}</span>
        <span class="home-row-amt ${l.dir === "owed" ? "is-owed" : "is-owe"}">${escapeHtml(formatMoney(l.amount))}</span>
      </a>`;
    }).join("");
    host.querySelectorAll("[data-room-id]").forEach((row) => {
      row.addEventListener("click", () => {
        const id = row.getAttribute("data-room-id");
        if (id && id !== MB.getActiveRoomId()) MB.setActiveRoomId(id);
      });
    });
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
    const byRoom = {};
    if (!expenseIds.length) return { count: 0, roomId: null, byRoom };
    const { data: exps, error: exErr } = await MB.client().from("room_expenses").select("id, room_id").in("id", expenseIds);
    if (exErr) throw exErr;
    const mine = (exps || []).filter((e) => ids.has(e.room_id));
    mine.forEach((e) => { byRoom[e.room_id] = (byRoom[e.room_id] || 0) + 1; });
    const roomIds = Object.keys(byRoom);
    return { count: mine.length, roomId: roomIds.length === 1 ? roomIds[0] : null, byRoom };
  }

  function paintWaiting(info) {
    const row = $("pending-section");
    if (!row) return;
    const n = (info && info.count) || 0;
    row.hidden = n < 1;
    if (n < 1) return;
    $("pending-text").textContent = n + (n === 1 ? " bill to accept" : " bills to accept");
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

  // The last Home numbers are kept on this device, so Home can show them instantly
  // while the fresh numbers are fetched. They are replaced as soon as the fresh ones arrive.
  const HOME_CACHE_PREFIX = "monthly-budget-home:";
  function readHomeCache(uid, month) {
    try {
      const w = JSON.parse(localStorage.getItem(HOME_CACHE_PREFIX + uid) || "null");
      return w && w.month === month && w.payload ? w.payload : null;
    } catch (e) { return null; }
  }
  function writeHomeCache(uid, month, payload) {
    try { localStorage.setItem(HOME_CACHE_PREFIX + uid, JSON.stringify({ month, at: Date.now(), payload })); } catch (e) { /* ignore */ }
  }

  // Separate queries, only used if the one-call database function is unavailable.
  async function fetchHomeSlow(rooms, month) {
    const [waiting, personal] = await Promise.all([
      loadWaiting(rooms).catch((err) => { console.warn(err); return null; }),
      loadPersonal(month).catch((err) => { console.warn(err); return { count: 0, total: 0 }; }),
    ]);
    const byRoom = (waiting && waiting.byRoom) || {};
    const out = { rooms: {}, personal };
    await Promise.all(rooms.map(async (r) => {
      try {
        const [members, data] = await Promise.all([MB.loadMembers(r.id), MB.loadAllRoomDataSlow(r.id)]);
        out.rooms[r.id] = { members, data, waiting: byRoom[r.id] || 0 };
      } catch (err) { console.warn(err); }
    }));
    return out;
  }

  async function fetchHome(rooms, month) {
    const b = MB.monthBounds(month);
    const fast = await MB.loadHomeData(rooms.map((r) => r.id), b.start, b.end);
    if (!fast) return fetchHomeSlow(rooms, month);
    const spent = (fast.personal || []).filter((r) => r && r.type === "expense");
    return { rooms: fast.rooms, personal: { count: spent.length, total: spent.reduce((s, r) => s + (Number(r.amount) || 0), 0) } };
  }

  function paintHome(rooms, payload, uid, month) {
    const all = rooms.map((r) => {
      const p = payload.rooms[r.id];
      return p ? roomStats(r, p.members, p.data, uid, month, p.waiting) : roomStats(r, [], null, uid, month, 0);
    });
    paintHero(all.filter((x) => x.loaded));
    // v54: Personal "Spent this month" also includes my counted share of room bills (same rule as the Personal tab).
    const own = payload.personal || { count: 0, total: 0 };
    let shareCount = 0;
    let shareCents = 0;
    rooms.forEach((r) => {
      const p = payload.rooms[r.id];
      if (!p || !p.data) return;
      const ex = (p.data.expenses || []).filter((e) => MB.inMonth(e, month));
      MB.roomShareRows(ex, p.data.splits || [], uid, rooms).filter((x) => x.counted).forEach((x) => { shareCount += 1; shareCents += Math.round(x.amount * 100); });
    });
    paintRooms(all, { count: own.count + shareCount, total: Math.round(Number(own.total || 0) * 100 + shareCents) / 100 });
    const withWaiting = rooms.filter((r) => payload.rooms[r.id] && payload.rooms[r.id].waiting > 0);
    const count = withWaiting.reduce((n, r) => n + payload.rooms[r.id].waiting, 0);
    paintWaiting({ count, roomId: withWaiting.length === 1 ? withWaiting[0].id : null });
  }

  async function main() {
    const ctx = await MB.bootApp({ title: "Home" });
    if (!ctx) return;
    setupPushBanner().catch(() => {});
    $("home-create-room")?.addEventListener("click", () => MB.openCreateGroupSheet());
    if (!ctx.room) return renderNoRoom();
    revealRoomDashboard();
    if (window.MBNeedsHome) window.MBNeedsHome.paint(ctx).catch(() => {});
    if (!$("hero-status") || !$("room-list")) {
      location.reload();
      return;
    }
    // Balances are all-time. The only month-based numbers on Home are "This month" spending, always the current month.
    const homeMonth = MB.todayISO().slice(0, 7);
    const rooms = (ctx.rooms || []).filter((r) => r && !r.archived_at);
    if (!rooms.some((r) => r.id === ctx.room.id)) rooms.unshift(ctx.room);

    // Invites and join requests load alongside, they never hold the numbers back.
    const extras = Promise.all([
      ctx.isAdmin ? renderJoinRequests(ctx.room.id, ctx.joinRequests).catch((e) => console.warn(e)) : null,
      renderMyInvites("dash-content"),
    ]);

    // 1. Show the last known numbers right away.
    let cached = readHomeCache(ctx.uid, homeMonth);
    // v70: an expense that was just added (still being sent) is shown at once.
    try {
      if (cached && localStorage.getItem("mb-fast-pending") === "1" && window.MBOffline && window.MBOffline.mergeHome) cached = await window.MBOffline.mergeHome(cached);
    } catch (e) { /* ignore */ }
    let shown = "";
    if (cached && rooms.every((r) => cached.rooms && cached.rooms[r.id])) {
      try { paintHome(rooms, cached, ctx.uid, homeMonth); shown = JSON.stringify(cached); } catch (e) { console.warn(e); }
    }
    // 2. Fetch the fresh numbers (one call) and replace them if anything changed.
    const fresh = await fetchHome(rooms, homeMonth);
    const sig = JSON.stringify(fresh);
    if (sig !== shown) paintHome(rooms, fresh, ctx.uid, homeMonth);
    if (Object.keys(fresh.rooms).length === rooms.length) writeHomeCache(ctx.uid, homeMonth, fresh);
    await extras;
  }

  (MB.runPage ? MB.runPage(main) : main().catch((err) => { console.error(err); MB.showPageError(MB.errorMessage(err)); }));
})();
