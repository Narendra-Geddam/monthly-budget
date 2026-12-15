(() => {
  const MB = window.MB;
  const { $, escapeHtml, formatMoney } = MB;

  const KINDS = [
    { id: "mine", label: "For me" },
    { id: "all", label: "Everyone" },
    { id: "expenses", label: "Expenses" },
    { id: "payments", label: "Payments" },
    { id: "shares", label: "My shares" },
    { id: "members", label: "Members" },
    { id: "alerts", label: "Alerts" },
  ];

  let rooms = [];
  let people = new Map();
  let scope = "all";
  let kind = "mine";
  let person = "";
  let cursor = null;
  let cursorId = null;
  let hasMore = false;
  let loading = false;
  let firstPaint = true;
  let items = [];

  const SCOPE_KEY = "monthly-budget-activity-scope";

  function isValidScope(id) {
    return id === "all" || id === "personal" || !!(id && rooms.some((r) => r.id === id));
  }

  // The room in the header switcher / drawer, or "All rooms" when none is selected.
  function currentRoomScope() {
    const id = MB.getActiveRoomId && MB.getActiveRoomId();
    if (id && rooms.some((r) => r.id === id)) return id;
    return "all";
  }

  function readSavedScope() {
    try { return JSON.parse(sessionStorage.getItem(SCOPE_KEY) || "null"); }
    catch (e) { return null; }
  }

  function rememberScope(explicit) {
    try {
      sessionStorage.setItem(SCOPE_KEY, JSON.stringify({
        scope,
        activeRoom: MB.getActiveRoomId && MB.getActiveRoomId(),
        explicit: !!explicit,
      }));
    } catch (e) { /* ignore */ }
  }

  // Default to the header room. Keep an explicit pick (including All rooms) only while
  // that same header room is still selected; a drawer switch starts fresh on the new room.
  function initialScope() {
    const current = currentRoomScope();
    const active = MB.getActiveRoomId && MB.getActiveRoomId();
    const saved = readSavedScope();
    if (saved && saved.explicit && saved.activeRoom === active && isValidScope(saved.scope)) return saved.scope;
    const q = new URLSearchParams(location.search);
    const fromUrl = q.get("room") || q.get("scope");
    if (fromUrl && fromUrl === current) return current;
    return current;
  }

  function rememberPeople(list) {
    (list || []).forEach((p) => {
      if (!p) return;
      const id = p.id || p.user_id;
      if (!id) return;
      const prev = people.get(id) || {};
      people.set(id, {
        id,
        display_name: p.display_name || p.name || p.actor_name || prev.display_name,
        avatar_url: p.avatar_url || p.actor_avatar || prev.avatar_url,
      });
    });
  }

  function roomOf(roomId) {
    return (rooms || []).find((r) => r.id === roomId) || null;
  }

  function nameOf(userId, fallback) {
    if (!userId) return fallback || "Someone";
    if (userId === MB.uid()) return "You";
    const p = people.get(userId);
    return (p && p.display_name) || fallback || "Someone";
  }

  function actorName(row) {
    if (row.actor_id && row.actor_id === MB.uid()) return "You";
    return row.actor_name || nameOf(row.actor_id, "Someone");
  }

  function actorChip(row) {
    return MB.personChip({
      id: row.actor_id,
      display_name: actorName(row),
      avatar_url: row.actor_avatar,
    }, null, "sm");
  }

  function relativeTime(iso) {
    if (!iso) return "";
    const then = new Date(iso).getTime();
    if (!Number.isFinite(then)) return "";
    const sec = Math.round((Date.now() - then) / 1000);
    if (sec < 45) return "Just now";
    if (sec < 90) return "1 min ago";
    if (sec < 3600) return Math.floor(sec / 60) + " min ago";
    if (sec < 5400) return "1 hour ago";
    if (sec < 86400) return Math.floor(sec / 3600) + " hours ago";
    const time = new Date(iso).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" });
    return time;
  }

  function dayKey(iso) {
    return (MB.localDayKey || function (value) {
      const d = value ? new Date(value) : null;
      if (!d || !Number.isFinite(d.getTime())) return String(value || "").slice(0, 10);
      return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
    })(iso);
  }
  function dayHeading(iso) {
    return MB.friendlyDate(dayKey(iso));
  }
  function groupByDay(rows) {
    const list = (rows || []).slice().sort((a, b) => {
      const ta = new Date(a && a.created_at || 0).getTime();
      const tb = new Date(b && b.created_at || 0).getTime();
      return (Number.isFinite(tb) ? tb : 0) - (Number.isFinite(ta) ? ta : 0);
    });
    const groups = [];
    list.forEach((row) => {
      const key = dayKey(row.created_at);
      const heading = dayHeading(row.created_at);
      const last = groups[groups.length - 1];
      if (last && (last.key === key || last.heading === heading)) last.rows.push(row);
      else groups.push({ key, heading, rows: [row] });
    });
    return groups;
  }

  function detail(row) {
    return row.detail && typeof row.detail === "object" ? row.detail : {};
  }

  function expenseName(d) {
    return (d && (d.description || d.title || d.name)) || "";
  }

  function shareOf(row) {
    if (row.my_share != null && row.my_share !== "") return Number(row.my_share);
    const d = detail(row);
    if (d.share_amount != null) return Number(d.share_amount);
    const uid = MB.uid();
    if (d.shares && uid && d.shares[uid] != null) return Number(d.shares[uid]);
    return null;
  }

  function typeOf(row) {
    const a = row.action || "";
    if (/settlement|payment/.test(a)) return "payment";
    if (/member|join|role|room_created|left|removed/.test(a)) return "member";
    if (/budget|alert|remind|settings|code_reset/.test(a)) return "alert";
    return "expense";
  }

  function badgeSvg(type) {
    if (type === "payment") return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7.5h16v12H4z" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linejoin="round"/><path d="M15 13.5h4" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"/></svg>`;
    if (type === "member") return `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="8" r="3.2" fill="none" stroke="currentColor" stroke-width="2.6"/><path d="M5 19c1.2-3 3.6-4.5 7-4.5s5.8 1.5 7 4.5" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"/></svg>`;
    if (type === "alert") return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4 21 20H3L12 4z" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linejoin="round"/><path d="M12 10v5M12 17.5v.5" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"/></svg>`;
    return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 3h10v18H7z" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linejoin="round"/><path d="M9 8h6M9 12h6M9 16h4" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"/></svg>`;
  }

  function impact(row) {
    const d = detail(row);
    const uid = MB.uid();
    const action = row.action;
    const share = shareOf(row);
    const amount = d.amount != null ? Number(d.amount) : null;
    const paidBy = d.paid_by;
    const none = null;
    const pill = (amt, kind) => {
      const n = Number(amt) || 0;
      if (n < 0.005) return none;
      if (kind === "get") return { amt: "+" + formatMoney(n), label: "you get", cls: "is-good" };
      if (kind === "owe") return { amt: "−" + formatMoney(n), label: "you owe", cls: "is-bad" };
      if (kind === "paid") return { amt: "−" + formatMoney(n), label: "paid", cls: "is-bad" };
      if (kind === "spend") return { amt: "−" + formatMoney(n), label: "", cls: "is-bad" };
      if (kind === "income") return { amt: "+" + formatMoney(n), label: "", cls: "is-good" };
      return none;
    };
    if (action === "settlement_recorded" || action === "settlement_confirmed") {
      const sett = row._settlement;
      if (sett && (sett.status === "voided" || sett.voided_at)) return none;
      const amt = Number(d.amount) || 0;
      if (d.to === uid) return pill(amt, "get");
      if (d.from === uid) return pill(amt, "paid");
      return none;
    }
    if (action === "settlement_voided") {
      const amt = Number(d.amount) || 0;
      if (d.to === uid) return { amt: "−" + formatMoney(amt), label: "reversed", cls: "is-bad" };
      if (d.from === uid) return { amt: "+" + formatMoney(amt), label: "reversed", cls: "is-good" };
      return none;
    }
    if (action === "share_accepted" || action === "share_forced") {
      const accepted = d.share_amount != null && d.share_amount !== "" ? Number(d.share_amount) : (share != null ? Number(share) : null);
      const subject = d.user_id;
      if (accepted == null || Number.isNaN(accepted)) return none;
      if (paidBy === uid) return pill(accepted, "get");
      if (subject === uid || (!subject && (row.actor_id === uid || (share != null && share > 0)))) return pill(accepted, "owe");
      return none;
    }
    if (["expense_added", "expense_edited"].includes(action)) {
      if (share == null || Number.isNaN(Number(share))) return none;
      if (paidBy === uid) {
        const back = Math.max(0, (amount != null ? amount : Number(share)) - Number(share));
        return back > 0.004 ? pill(back, "get") : none;
      }
      if (Number(share) > 0.004) return pill(share, "owe");
      return none;
    }
    if (action === "expense_deleted") {
      if (share == null) return none;
      if (paidBy === uid) {
        const back = Math.max(0, (amount != null ? amount : Number(share)) - Number(share));
        return back > 0.004 ? { amt: "−" + formatMoney(back), label: "reversed", cls: "is-bad" } : none;
      }
      if (Number(share) > 0.004) return { amt: "+" + formatMoney(share), label: "reversed", cls: "is-good" };
      return none;
    }
    if (action === "personal_added" || action === "personal_edited") {
      const amt = Number(d.amount) || 0;
      return d.type === "income" ? pill(amt, "income") : pill(amt, "spend");
    }
    return none;
  }

  function sentence(row) {
    const d = detail(row);
    const actor = actorName(row);
    const exp = expenseName(d);
    const amt = d.amount != null ? formatMoney(d.amount) : "";
    const expBit = exp || d.category || "an expense";
    const uid = MB.uid();
    const share = shareOf(row);
    const paidBy = d.paid_by;
    const payerName = paidBy ? nameOf(paidBy) : actor;
    function oweBit() {
      if (share == null || !(Number(share) > 0.004)) return "";
      if (paidBy && paidBy === uid) {
        const back = Math.max(0, (d.amount != null ? Number(d.amount) : Number(share)) - Number(share));
        if (back > 0.004) return " · you get " + formatMoney(back);
        return "";
      }
      if (Number(share) > 0.004) return " · you owe " + formatMoney(share);
      return "";
    }
    switch (row.action) {
      case "expense_added":
      case "share_accepted":
      case "share_declined":
      case "share_forced":
        return payerName + " added " + expBit + oweBit();
      case "expense_edited":
        return payerName + " updated " + expBit + oweBit();
      case "expense_deleted":
        return (exp || "An expense") + " was deleted" + (amt ? " · " + amt : "");
      case "settlement_recorded":
      case "settlement_confirmed":
      case "settlement_rejected":
      case "settlement_voided": {
        const other = d.to === uid ? nameOf(d.from, "a roommate") : nameOf(d.to, "a roommate");
        if (d.from === uid) return "You paid " + other + (amt ? " " + amt : "");
        if (d.to === uid) return nameOf(d.from, actor) + " paid you" + (amt ? " " + amt : "");
        return nameOf(d.from, actor) + " paid " + nameOf(d.to, "a roommate") + (amt ? " " + amt : "");
      }
      case "member_joined":
        return actor + " joined the room";
      case "member_left":
        return actor + " left the room";
      case "member_removed":
        return actor + " removed " + nameOf(row.target_id, "a roommate");
      case "role_changed":
        return actor + " updated a roommate's permissions";
      case "join_approved":
        return actor + " approved a join request";
      case "join_rejected":
        return actor + " declined a join request";
      case "room_created":
        return actor + " created " + (d.name || row.room_name || "the room");
      case "code_reset":
        return actor + " reset the invite code";
      case "settings_updated":
        return actor + " updated room settings";
      case "budget_warning":
        return d.title || ("Budget 80% reached" + (d.category ? " for " + d.category : ""));
      case "budget_exceeded":
        return d.title || ("Budget exceeded" + (d.category ? " for " + d.category : ""));
      case "personal_added":
        return (row.actor_id === uid ? "You" : actor) + " added a personal " + (d.type === "income" ? "income" : "expense") + (exp ? " · " + exp : "") + (amt ? " · " + amt : "");
      case "personal_edited":
        return (row.actor_id === uid ? "You" : actor) + " edited a personal " + (d.type === "income" ? "income" : "expense") + (exp ? " · " + exp : "");
      case "personal_deleted":
        return (row.actor_id === uid ? "You" : actor) + " deleted a personal " + (d.type === "income" ? "income" : "expense") + (exp ? " · " + exp : "");
      default: {
        const a = (row.action || "updated something").replace(/_/g, " ");
        if (/remind/i.test(a)) return actor + " reminded " + nameOf(d.user_id || d.to, "a roommate");
        return actor + " " + a;
      }
    }
  }

  function subline(row) {
    const d = detail(row);
    const parts = [];
    if (d.category) parts.push(d.category);
    const t = (MB.formatEventTime ? MB.formatEventTime(row.created_at) : relativeTime(row.created_at));
    if (t) parts.push(t);
    if (row.room_name) parts.push(row.room_name);
    return parts.join(" · ");
  }

  function hrefFor(row) {
    const id = row.target_id;
    const href = MB.activityDetailHref;
    if (row.target_type === "expense" && id) return href ? href("expense", id) : ("add-expense.html?id=" + encodeURIComponent(id));
    if (row.target_type === "settlement" && id) return href ? href("settlement", id) : "settle.html";
    if (row.target_type === "personal" && id) return href ? href("personal", id) : ("add-expense.html?mode=personal&id=" + encodeURIComponent(id));
    if (row.id && href) return href("event", row.id);
    if (row.action && row.action.indexOf("budget") === 0) return row.room_id ? "analytics.html" : "personal.html";
    if (row.target_type === "user" || (row.action && row.action.indexOf("member") === 0) || row.action === "join_approved") return "members.html";
    if (row.room_id && (row.target_type === "room" || row.action === "settings_updated" || row.action === "code_reset")) return "room.html";
    return "activity.html";
  }

  function media(row) {
    const mine = row.actor_id && row.actor_id === MB.uid();
    const headerAvatar = mine ? document.querySelector(".top-avatar") : null;
    const person = {
      id: row.actor_id,
      display_name: mine
        ? (row.actor_name || (people.get(row.actor_id) && people.get(row.actor_id).display_name) || (headerAvatar && (headerAvatar.textContent || "").trim()) || "You")
        : actorName(row),
      avatar_url: row.actor_avatar || (row.actor_id && people.get(row.actor_id) && people.get(row.actor_id).avatar_url),
    };
    const type = typeOf(row);
    return `<span class="activity-avatar">${MB.avatarHtml(person, "md")}<span class="activity-badge is-${type}" title="${escapeHtml(type)}">${badgeSvg(type)}</span></span>`;
  }

  function statusLabel(row) {
    const key = String(row && row.item_status || "").toLowerCase();
    if (!key) return "";
    if (key === "waiting" || key === "pending") return "Waiting";
    if (key === "accepted") return "Accepted";
    if (key === "declined" || key === "rejected") return "Declined";
    if (key === "confirmed") return "Confirmed";
    if (key === "undone" || key === "voided") return "Undone";
    if (key === "deleted") return "Deleted";
    return key.charAt(0).toUpperCase() + key.slice(1);
  }

  function statusKey(row) {
    const key = String(row && row.item_status || "").toLowerCase();
    if (key === "pending") return "waiting";
    if (key === "voided") return "undone";
    if (key === "rejected") return "declined";
    return key;
  }

  function groupKey(row) {
    if (!row) return "";
    if (row.target_type && row.target_id && /^(expense|settlement|personal)$/.test(row.target_type)) {
      return row.target_type + ":" + row.target_id;
    }
    return "";
  }

  function pickPrimary(group) {
    const rank = (row) => {
      const a = row && row.action || "";
      if (a === "expense_deleted" || a === "personal_deleted") return 0;
      if (/^(expense_added|expense_edited|personal_added|personal_edited|settlement_recorded)$/.test(a)) return 1;
      return 2;
    };
    return group.slice().sort((a, b) => {
      const rd = rank(a) - rank(b);
      if (rd) return rd;
      const ta = new Date(a.created_at || 0).getTime();
      const tb = new Date(b.created_at || 0).getTime();
      return (Number.isFinite(tb) ? tb : 0) - (Number.isFinite(ta) ? ta : 0);
    })[0] || group[0];
  }

  function inferStatus(group, primary) {
    if (primary && primary.item_status) return primary.item_status;
    const actions = group.map((r) => r.action);
    if (actions.includes("expense_deleted") || actions.includes("personal_deleted")) return "deleted";
    const sett = (primary && primary._settlement) || group.map((r) => r._settlement).find(Boolean);
    if (sett) {
      const st = String(sett.status || "").toLowerCase();
      if (st === "voided" || st === "void" || sett.voided_at) return "undone";
      if (st === "rejected" || st === "declined") return "declined";
      if (st === "confirmed" || st === "received" || st === "completed" || sett.confirmed_at) return "confirmed";
      return "waiting";
    }
    if (actions.includes("settlement_voided")) return "undone";
    if (actions.includes("settlement_rejected")) return "rejected";
    if (actions.includes("settlement_confirmed")) return "confirmed";
    if (actions.some((a) => String(a).indexOf("settlement") === 0)) return "waiting";
    return primary && primary.item_status || "";
  }

  function isPersonalAction(row) {
    return /^(personal_added|personal_edited|personal_deleted)$/.test((row && row.action) || "");
  }

  function isShareAction(row) {
    return /^(share_accepted|share_declined|share_forced)$/.test((row && row.action) || "");
  }

  function shareInvolvesViewer(row, uid) {
    if (!row || !uid) return false;
    const d = detail(row);
    return row.actor_id === uid || d.user_id === uid || d.paid_by === uid;
  }

  function visibleRows(rows) {
    const uid = MB.uid();
    const personYou = !!(person && uid && person === uid);
    const tightShares = kind === "mine" || personYou;
    return (rows || []).filter((row) => {
      if (isPersonalAction(row) && row.actor_id !== uid) return false;
      if (tightShares && isShareAction(row) && !shareInvolvesViewer(row, uid)) return false;
      return true;
    });
  }

  function groupFeedItems(rows) {
    const buckets = new Map();
    const order = [];
    (rows || []).forEach((row) => {
      const key = groupKey(row);
      if (!key) {
        order.push({ key: "solo:" + (row && row.id || order.length), rows: [row] });
        return;
      }
      if (!buckets.has(key)) {
        const g = { key, rows: [] };
        buckets.set(key, g);
        order.push(g);
      }
      buckets.get(key).rows.push(row);
    });
    return order.map((g) => {
      if (g.rows.length === 1 && !groupKey(g.rows[0])) return g.rows[0];
      const primary = pickPrimary(g.rows);
      const latest = g.rows.slice().sort((a, b) => {
        const ta = new Date(a.created_at || 0).getTime();
        const tb = new Date(b.created_at || 0).getTime();
        return (Number.isFinite(tb) ? tb : 0) - (Number.isFinite(ta) ? ta : 0);
      })[0] || primary;
      const out = Object.assign({}, primary);
      out.created_at = latest.created_at || primary.created_at;
      if (latest._proofUrl && !out._proofUrl) out._proofUrl = latest._proofUrl;
      if (latest._settlement && !out._settlement) out._settlement = latest._settlement;
      if (out.my_share == null) {
        const withShare = g.rows.find((r) => r.my_share != null && r.my_share !== "");
        if (withShare) out.my_share = withShare.my_share;
      }
      out.item_status = inferStatus(g.rows, out);
      return out;
    });
  }

  function renderFeed() {
    const host = $("activity-feed");
    const feedItems = groupFeedItems(visibleRows(items));
    if (!feedItems.length) {
      if (hasMore && !loading) {
        loadPage(false);
        return;
      }
      host.innerHTML = MB.emptyState({
        art: "images/illu-house.webp",
        title: "No activity yet",
        text: "Add an expense or invite a roommate — updates will show up here.",
        href: "add-expense.html",
        cta: "Add an expense",
      });
      $("activity-more-wrap").hidden = true;
      return;
    }
    const groups = groupByDay(feedItems);
    host.innerHTML = groups.map((g) => `
      <section class="activity-day">
        <h3 class="day-heading">${escapeHtml(g.heading)}</h3>
        <div class="list">
          ${g.rows.map((row) => {
            const typ = typeOf(row);
            const href = hrefFor(row);
            const thumb = row._proofUrl ? MB.proofThumbHtml(row._proofUrl, "Payment screenshot") : "";
            const st = statusLabel(row);
            const sk = statusKey(row);
            const chip = st
              ? `<span class="activity-state status-pill is-${escapeHtml(sk || "pending")}">${escapeHtml(st)}</span>`
              : "";
            const cls = "list-item activity-item" + (typ === "member" ? " is-member" : "") + (chip ? "" : " is-neutral");
            const label = sentence(row);
            return `<div class="${cls}" data-href="${escapeHtml(href)}">
              ${MB.rowLink ? MB.rowLink(href, label) : `<a class="row-link" href="${escapeHtml(href)}" aria-label="${escapeHtml(label)}"></a>`}
              ${media(row)}
              <div class="activity-copy">
                <div class="item-title">${escapeHtml(label)}</div>
                <div class="item-sub">${escapeHtml(subline(row))}</div>
                ${thumb}
              </div>
              ${chip}
            </div>`;
          }).join("")}
        </div>
      </section>`).join("");
    $("activity-more-wrap").hidden = !hasMore;
    if (MB.bindProofLightbox) MB.bindProofLightbox(host);
  }

  function paintFilters() {
    const scopeEl = $("scope-filter");
    const kindEl = $("kind-filter");
    if (!scopeEl || !kindEl) return;
    const scopes = [{ id: "all", label: "All rooms" }]
      .concat(rooms.map((r) => ({ id: r.id, label: r.name || "Room" })))
      .concat([{ id: "personal", label: "Personal" }]);
    scopeEl.innerHTML = scopes.map((s) =>
      `<option value="${escapeHtml(s.id)}"${scope === s.id ? " selected" : ""}>${escapeHtml(s.label)}</option>`
    ).join("");
    kindEl.innerHTML = KINDS.map((k) =>
      `<option value="${escapeHtml(k.id)}"${kind === k.id ? " selected" : ""}>${escapeHtml(k.label)}</option>`
    ).join("");
    const sub = $("activity-sub");
    if (sub) {
      sub.textContent = kind === "all" ? "Everything in the room." : (kind === "mine" ? "Things that involve you." : "");
      sub.hidden = !sub.textContent;
    }
    if (!scopeEl.dataset.bound) {
      scopeEl.dataset.bound = "1";
      scopeEl.addEventListener("change", () => {
        scope = scopeEl.value;
        rememberScope(true);
        syncFilterUrl();
        reload();
      });
    }
    if (!kindEl.dataset.bound) {
      kindEl.dataset.bound = "1";
      kindEl.addEventListener("change", () => {
        kind = kindEl.value;
        syncFilterUrl();
        reload();
      });
    }
    const personEl = $("person-filter");
    if (personEl) {
      const opts = [{ id: "", label: "Anyone" }];
      const seen = new Set();
      const sourceRooms = scope === "all" ? rooms : rooms.filter((r) => r.id === scope);
      sourceRooms.forEach((r) => {});
      people.forEach((p, id) => {
        if (!id || seen.has(id) || id === "undefined") return;
        seen.add(id);
        opts.push({ id, label: p.display_name || "Member" });
      });
      if (!opts.some((o) => o.id === person)) person = "";
      personEl.innerHTML = opts.map((o) =>
        `<option value="${escapeHtml(o.id)}"${person === o.id ? " selected" : ""}>${escapeHtml(o.label)}</option>`
      ).join("");
      if (!personEl.dataset.bound) {
        personEl.dataset.bound = "1";
        personEl.addEventListener("change", () => {
          person = personEl.value;
          syncFilterUrl();
          reload();
        });
      }
    }
  }
  function syncFilterUrl() {
    const q = new URLSearchParams(location.search);
    if (kind && kind !== "mine") q.set("kind", kind); else q.delete("kind");
    if (person) q.set("person", person); else q.delete("person");
    if (scope && scope !== "all") q.set("room", scope); else q.delete("room");
    const next = location.pathname + (q.toString() ? "?" + q.toString() : "") + location.hash;
    history.replaceState(null, "", next);
  }

  async function loadPage(reset) {
    if (loading) return;
    loading = true;
    try {
      const params = {
        p_kind: kind,
        p_cursor: reset ? null : cursor,
        p_cursor_id: reset ? null : cursorId,
        p_limit: 30,
        p_person_id: person || null,
      };
      if (scope === "all") {
        params.p_room_ids = null;
        params.p_include_personal = true;
      } else if (scope === "personal") {
        params.p_room_ids = [];
        params.p_include_personal = true;
      } else {
        params.p_room_ids = [scope];
        params.p_include_personal = false;
      }
      // v70: the last first page is shown at once (unless something was changed since), then replaced if it differs.
      const cacheKey = reset ? "mb-act:" + (MB.profile && MB.profile.id || "") + ":" + JSON.stringify(params) : null;
      let shownSig = "";
      if (reset && firstPaint && cacheKey) {
        try {
          const w = JSON.parse(localStorage.getItem(cacheKey) || "null");
          const lastWrite = Number(localStorage.getItem("mb-last-write") || 0);
          if (w && w.items && w.items.length && w.at > lastWrite) {
            items = w.items; hasMore = !!w.hasMore;
            const l0 = items[items.length - 1];
            cursor = l0 ? l0.created_at : null; cursorId = l0 ? l0.id : null;
            renderFeed();
            shownSig = JSON.stringify(w.items);
          }
        } catch (e) { /* ignore */ }
      }
      firstPaint = false;
      const { data, error } = await MB.client().rpc("get_activity", params);
      if (error) throw error;
      const payload = data && data.items ? data : { items: Array.isArray(data) ? data : [], has_more: false };
      const batch = payload.items || [];
      const extraIds = [];
      batch.forEach((r) => {
        const d = r.detail && typeof r.detail === "object" ? r.detail : {};
        [r.actor_id, d.paid_by, d.from, d.to, d.user_id, r.target_type === "user" ? r.target_id : null].forEach((id) => {
          if (id && !people.has(id)) extraIds.push(id);
        });
      });
      const missing = [...new Set(extraIds)];
      const settleIds = [...new Set(batch.filter((r) => r.target_type === "settlement" && r.target_id).map((r) => r.target_id))];
      // Both lookups go out together (one round trip instead of two).
      const [profRes, settRes] = await Promise.all([
        missing.length ? MB.client().from("profiles").select("id, avatar_url, display_name").in("id", missing) : Promise.resolve({ data: null }),
        settleIds.length ? MB.client().from("settlements").select("id, room_id, from_user, to_user, amount, status, confirmed_at, voided_at, voided_by, proof_path, created_at").in("id", settleIds) : Promise.resolve({ data: null }),
      ]);
      if (missing.length) rememberPeople(profRes.data);
      batch.forEach((r) => {
        const pr = r.actor_id && people.get(r.actor_id);
        if (!pr) return;
        if (!r.actor_avatar) r.actor_avatar = pr.avatar_url;
        if (!r.actor_name) r.actor_name = pr.display_name;
      });
      if (settleIds.length) {
        const settles = settRes.data;
        const settById = new Map((settles || []).map((s) => [s.id, s]));
        batch.forEach((r) => {
          if (r.target_type === "settlement" && r.target_id && settById.has(r.target_id)) {
            r._settlement = settById.get(r.target_id);
          }
        });
        await Promise.all(batch.map(async (r) => {
          const path = (detail(r) && detail(r).proof_path) || (r._settlement && r._settlement.proof_path);
          if (!path) return;
          try { r._proofUrl = await MB.signedReceiptUrl(path); } catch (e) { r._proofUrl = ""; }
        }));
      }
      if (reset) items = batch;
      else items = items.concat(batch);
      hasMore = !!payload.has_more;
      const last = items[items.length - 1];
      cursor = last ? last.created_at : null;
      cursorId = last ? last.id : null;
      let freshSig = "";
      if (reset && cacheKey) {
        try {
          const keep = batch.map((r) => { const c = Object.assign({}, r); delete c._proofUrl; return c; });
          freshSig = JSON.stringify(keep);
          localStorage.setItem(cacheKey, JSON.stringify({ at: Date.now(), hasMore, items: keep }));
        } catch (e) { /* ignore */ }
      }
      if (!(reset && shownSig && freshSig === shownSig && !batch.some((r) => r._proofUrl))) renderFeed();
    } catch (err) {
      if (reset) {
        $("activity-feed").innerHTML = `<p class="empty">${escapeHtml(MB.errorMessage(err))}</p>`;
      }
    } finally {
      loading = false;
    }
  }

  function reload() {
    cursor = null;
    cursorId = null;
    items = [];
    loadPage(true);
  }

  MB.groupActivityDays = groupByDay;
  MB.activityDayKey = dayKey;

  async function main() {
    const ctx = await MB.bootApp({ title: "Activity" });
    if (!ctx) return;
    rooms = (ctx.rooms || []).filter((r) => !r.archived_at);
    rememberPeople(ctx.members);
    const q = new URLSearchParams(location.search);
    if (q.get("kind")) kind = q.get("kind");
    if (q.get("person")) person = q.get("person");
    scope = initialScope();
    paintFilters();
    syncFilterUrl();
    if (MB.bindActivityDetail) MB.bindActivityDetail();
    $("activity-more")?.addEventListener("click", () => loadPage(false));
    const sentinel = $("activity-more-wrap");
    if ("IntersectionObserver" in window && sentinel) {
      const io = new IntersectionObserver((entries) => {
        if (entries.some((e) => e.isIntersecting) && hasMore && !loading) loadPage(false);
      }, { rootMargin: "160px" });
      io.observe(sentinel);
    }
    if (MB.parseActivityHash && MB.parseActivityHash()) {
      MB.routeActivityDetail();
    }
    await loadPage(true);
    if (MB.parseActivityHash && MB.parseActivityHash()) MB.routeActivityDetail();
  }
  (MB.runPage ? MB.runPage(main) : main().catch((err) => { console.error(err); MB.showPageError(MB.errorMessage(err)); }));
})();
