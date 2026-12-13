(() => {
  const MB = window.MB;
  const { $, escapeHtml, showError, hideError, errorMessage } = MB;
  async function main() {
    const ctx = await MB.bootApp({ title: "Profile" });
    if (!ctx) return;
    const email = (ctx.session && ctx.session.user && ctx.session.user.email) || "";
    const fallbackName = ctx.profile.display_name || (email ? email.split("@")[0] : "You");
    $("profile-name").value = ctx.profile.display_name || fallbackName;
    const heading = $("profile-display-name");
    if (heading) heading.textContent = fallbackName;
    $("profile-email").textContent = email;
    $("profile-email").hidden = !email;
    document.querySelectorAll("[data-panel]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const panel = $("panel-" + btn.getAttribute("data-panel"));
        if (!panel) return;
        panel.hidden = !panel.hidden;
      });
    });
    paintThemePicker();
    MB.bindInstall({ control: $("install-row"), note: $("install-note") });
    const inRoom = !!(ctx.room && ctx.room.id);
    ["row-defaults", "row-leave", "row-invite"].forEach((id) => {
      const el = $(id);
      if (el && !inRoom) el.hidden = true;
    });
    const roomsRow = $("row-rooms");
    if (roomsRow && ctx.rooms && !ctx.rooms.length && !inRoom) roomsRow.querySelector(".row-sub").textContent = "Join or create a room";
    const switchRow = $("row-switch-group");
    if (switchRow) switchRow.addEventListener("click", () => {
      if (MB.openGroupSwitcher) MB.openGroupSwitcher(ctx.rooms);
    });
    $("profile-phone").value = ctx.profile.phone || "";
    $("profile-upi").value = ctx.profile.upi_id || "";
    $("profile-currency").innerHTML = MB.CURRENCIES.map((c) => `<option value="${c.code}">${c.code} (${c.symbol})</option>`).join("");
    $("profile-currency").value = MB.currency;
    const preview = $("avatar-preview");
    preview.innerHTML = ctx.profile.avatar_url
      ? `<img src="${escapeHtml(ctx.profile.avatar_url)}" alt="" loading="lazy">`
      : escapeHtml(MB.initials(fallbackName));
    if (!ctx.profile.avatar_url && MB.avatarSwatch) {
      const sw = MB.avatarSwatch(ctx.uid || fallbackName);
      preview.style.setProperty("--avatar-bg", sw.bg);
      preview.style.setProperty("--avatar-fg", sw.fg);
      preview.style.background = sw.bg;
      preview.style.color = sw.fg;
    }
    if (ctx.profile.avatar_url) preview.className = "avatar avatar-xl";
    function paintPreview(url, name) {
      if (url) {
        preview.className = "avatar avatar-xl";
        preview.innerHTML = `<img src="${escapeHtml(url)}" alt="">`;
      }
      if (MB.patchProfile) {
        MB.patchProfile({ display_name: name || ($("profile-name") && $("profile-name").value) || fallbackName, avatar_url: url });
      } else {
        MB.paintHeaderAvatar({ display_name: name || fallbackName, avatar_url: url });
      }
    }
    $("profile-avatar").addEventListener("change", async (ev) => {
      const input = ev.target;
      const file = input.files && input.files[0];
      input.value = "";
      if (!file) return;
      hideError("avatar-error");
      hideError("profile-error");
      if ($("avatar-ok")) $("avatar-ok").hidden = true;
      preview.classList.add("is-uploading");
      let localUrl = "";
      try {
        if (file.type && file.type.startsWith("image/")) {
          localUrl = URL.createObjectURL(file);
          paintPreview(localUrl, $("profile-name").value);
        }
        const blob = await MB.compressImage(file, 512, 0.82);
        const path = ctx.uid + "/avatar-" + Date.now() + ".jpg";
        const { error: upErr } = await MB.client().storage.from("avatars").upload(path, blob, {
          upsert: true,
          contentType: "image/jpeg",
          cacheControl: "3600",
        });
        if (upErr) throw upErr;
        const { data } = MB.client().storage.from("avatars").getPublicUrl(path);
        const baseUrl = (data && data.publicUrl) || "";
        if (!baseUrl) throw new Error("Could not get a URL for the photo.");
        const url = baseUrl + (baseUrl.indexOf("?") >= 0 ? "&" : "?") + "v=" + Date.now();
        const { data: saved, error } = await MB.client().rpc("update_my_profile", { p_patch: { avatar_url: url } });
        if (error) throw error;
        if (saved) ctx.profile = Object.assign(ctx.profile || {}, saved);
        else ctx.profile.avatar_url = url;
        paintPreview(url, (saved && saved.display_name) || $("profile-name").value);
        try {
          const { data: listed } = await MB.client().storage.from("avatars").list(ctx.uid, { limit: 50 });
          const stale = (listed || [])
            .map((f) => f && f.name)
            .filter((name) => name && (ctx.uid + "/" + name) !== path)
            .map((name) => ctx.uid + "/" + name);
          if (stale.length) await MB.client().storage.from("avatars").remove(stale);
        } catch (cleanupErr) { console.warn(cleanupErr); }
        if ($("avatar-ok")) {
          $("avatar-ok").hidden = false;
          $("avatar-ok").textContent = "Photo updated.";
        }
        if (MB.showToast) MB.showToast("Photo updated.", "ok");
      } catch (err) {
        showError("avatar-error", errorMessage(err));
        if (MB.showToast) MB.showToast(errorMessage(err), "error");
        const fallback = ctx.profile && ctx.profile.avatar_url;
        if (fallback) paintPreview(fallback, $("profile-name").value);
        else {
          preview.className = "avatar-fallback avatar-xl";
          preview.innerHTML = escapeHtml(MB.initials($("profile-name").value || fallbackName));
        }
      } finally {
        preview.classList.remove("is-uploading");
        if (localUrl) URL.revokeObjectURL(localUrl);
      }
    });
    function collectProfileErrors() {
      const nameEl = $("profile-name");
      const errors = [];
      if (!nameEl || !nameEl.value.trim()) errors.push({ el: nameEl, message: "Enter a display name." });
      return errors;
    }
    const validateProfile = MB.bindFormValidation
      ? MB.bindFormValidation($("profile-form"), collectProfileErrors, { button: $("profile-save") })
      : () => true;
    $("profile-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      hideError("profile-error");
      if (!validateProfile(true)) return;
      const name = $("profile-name").value.trim();
      const currency = $("profile-currency").value;
      const phone = $("profile-phone").value.trim();
      const upi = $("profile-upi").value.trim();
      const { data, error } = await MB.client().rpc("update_my_profile", {
        p_patch: { display_name: name, currency, phone, upi_id: upi },
      });
      if (error) return showError("profile-error", errorMessage(error));
      MB.setCurrency(currency);
      const next = data || { display_name: name, currency, phone, upi_id: upi, avatar_url: ctx.profile.avatar_url };
      ctx.profile = Object.assign(ctx.profile || {}, next);
      if (MB.patchProfile) MB.patchProfile(next);
      $("profile-ok").hidden = false;
      $("profile-ok").textContent = "Saved.";
      if ($("profile-display-name")) $("profile-display-name").textContent = name;
      MB.paintHeaderAvatar(ctx.profile);
    });
    MB.bindPasswordRules({ passwordId: "new-password", confirmId: "new-password-confirm", hintId: "pw-hint", matchId: "pw-match", min: 8 });
    $("password-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      hideError("pw-error");
      $("pw-ok").hidden = true;
      const password = $("new-password").value;
      const confirm = $("new-password-confirm").value;
      if (password.length < 8) return showError("pw-error", "Password must be at least 8 characters.");
      if (password !== confirm) return showError("pw-error", "Passwords do not match.");
      const { error } = await MB.client().auth.updateUser({ password });
      if (error) return showError("pw-error", errorMessage(error));
      $("pw-ok").hidden = false;
      $("pw-ok").textContent = "Password updated.";
      $("password-form").reset();
    });
    $("delete-account").addEventListener("click", async () => {
      const typed = prompt("This cannot be undone. Type DELETE to permanently remove your account.");
      if (typed !== "DELETE") return;
      hideError("delete-error");
      try {
        const { error } = await MB.client().rpc("delete_my_account");
        if (error) throw error;
        if (MB.clearCachedState) MB.clearCachedState();
        await MB.client().auth.signOut();
        location.replace("login.html");
      } catch (err) {
        showError("delete-error", errorMessage(err));
      }
    });
    await setupPushCard();

    $("logout").addEventListener("click", async () => {
      if (MB.clearCachedState) MB.clearCachedState();
        await MB.client().auth.signOut();
      location.replace("login.html");
    });
  }

  function paintThemePicker() {
    const list = $("theme-list");
    if (!list) return;
    const check = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    const paint = () => {
      const cur = MB.currentPalette();
      list.innerHTML = MB.PALETTES.map((p) => {
        const sw = p.swatches.map((c) => '<i style="background:' + c + '"></i>').join("");
        return '<button type="button" class="theme-opt' + (p.id === cur ? " is-selected" : "") + '" role="radio" aria-checked="' + (p.id === cur) + '" data-palette-id="' + p.id + '">'
          + '<span class="theme-swatches" aria-hidden="true">' + sw + '</span>'
          + '<span><span class="theme-name">' + escapeHtml(p.name) + '</span><span class="theme-sub">' + escapeHtml(p.sub) + (p.id === "finance" ? " · default" : "") + '</span></span>'
          + '<span class="theme-check" aria-hidden="true">' + check + '</span></button>';
      }).join("");
      document.querySelectorAll("#color-theme [data-mode]").forEach((b) => b.classList.toggle("is-active", b.getAttribute("data-mode") === MB.currentTheme()));
    };
    list.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-palette-id]");
      if (!btn) return;
      MB.setPalette(btn.getAttribute("data-palette-id"));
      paint();
    });
    document.querySelectorAll("#color-theme [data-mode]").forEach((b) => b.addEventListener("click", () => {
      MB.setTheme(b.getAttribute("data-mode"));
      paint();
    }));
    paint();
  }

  async function setupPushCard() {
    const status = $("push-status");
    const toggle = $("push-toggle");
    const state = $("push-state");
    const permEl = $("push-permission");
    const permState = $("push-permission-state");
    const test = $("push-test");
    const hint = $("ios-push-hint");
    if (MB.isIosDevice()) hint.hidden = false;
    let busy = false;
    let isOn = false;
    async function refresh() {
      const supported = "Notification" in window && "PushManager" in window && "serviceWorker" in navigator;
      if (!supported) {
        status.textContent = "This browser does not support phone notifications.";
        state.textContent = "";
        permEl.textContent = "Not supported here";
        permState.textContent = "";
        toggle.disabled = true;
        test.disabled = true;
        return;
      }
      const permission = Notification.permission;
      const sub = await MB.getPushSubscription().catch(() => null);
      isOn = permission === "granted" && !!sub;
      toggle.setAttribute("aria-pressed", String(isOn));
      state.textContent = isOn ? "On" : "Off";
      permState.textContent = permission === "granted" ? "Allowed" : permission === "denied" ? "Blocked" : "Not asked";
      permEl.textContent = permission === "granted" ? "This browser can show alerts" : permission === "denied" ? "Allow notifications for this site in your browser or system settings" : "You will be asked when you turn push alerts on";
      if (MB.isIosDevice() && !MB.isStandaloneApp()) status.textContent = "Add Monthly Budget to your Home Screen first, then turn this on from the installed app.";
      else if (isOn) status.textContent = "On. Room bills, share requests and budget alerts reach this device, even when the app is closed.";
      else if (permission === "denied") status.textContent = "Blocked in your browser settings.";
      else status.textContent = "Off. Tap to get room bills, share requests and budget alerts on this device.";
      toggle.disabled = permission === "denied" && !isOn;
      test.disabled = !isOn;
    }
    toggle.addEventListener("click", async () => {
      if (busy) return;
      busy = true;
      hideError("push-error");
      $("push-ok").hidden = true;
      try {
        if (isOn) {
          await MB.unsubscribePush();
          $("push-ok").textContent = "Push alerts turned off on this device.";
        } else {
          await MB.subscribePush();
          $("push-ok").textContent = "Push alerts turned on.";
        }
        $("push-ok").hidden = false;
      } catch (err) {
        showError("push-error", errorMessage(err));
      } finally {
        busy = false;
        await refresh();
      }
    });
    test.addEventListener("click", async () => {
      if (busy || test.disabled) return;
      busy = true;
      hideError("push-error");
      $("push-ok").hidden = true;
      try {
        const result = await MB.sendTestPush();
        $("push-ok").hidden = false;
        const n = result && result.sent;
        $("push-ok").textContent = n
          ? ("Test sent to this device (" + n + "). Check your notification bar and the in-app inbox.")
          : "Test sent. Check your notification bar and the in-app inbox.";
      } catch (err) {
        showError("push-error", errorMessage(err));
      } finally {
        busy = false;
        await refresh();
      }
    });
    await refresh();
  }
  (MB.runPage ? MB.runPage(main) : main().catch((err) => { console.error(err); MB.showPageError(MB.errorMessage(err)); }));
})();
