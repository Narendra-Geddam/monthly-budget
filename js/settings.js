(() => {
  const MB = window.MB;
  const { $, showError, hideError, errorMessage } = MB;
  async function main() {
    const ctx = await MB.bootApp({ title: "Settings" });
    if (!ctx) return;
    const appearanceSub = $("appearance-row-sub");
    const paintAppearance = () => {
      if (!appearanceSub) return;
      const p = MB.PALETTES.find((x) => x.id === MB.currentPalette()) || MB.PALETTES[0];
      appearanceSub.textContent = p.name + " · " + (MB.currentTheme() === "dark" ? "Dark" : "Light");
    };
    paintAppearance();
    window.addEventListener("mb-theme-change", paintAppearance);
    window.addEventListener("pageshow", paintAppearance);
    MB.bindInstall({ control: $("install-row"), note: $("install-note") });
    const defaults = $("row-defaults");
    if (defaults && !(ctx.room && ctx.room.id)) defaults.hidden = true;
    await setupPushCard();
  }

  async function setupPushCard() {
    if (!$("push-toggle") || !$("push-status")) return; // older cached page without these rows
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
    toggle?.addEventListener("click", async () => {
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
    test?.addEventListener("click", async () => {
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
        const raw = errorMessage(err) || "";
        const friendly = /failed to send a request|failed to fetch|networkerror|load failed|edge function|not configured|unauthorized/i.test(raw)
          ? "Couldn't send a test right now. Push alerts are still on."
          : raw;
        showError("push-error", friendly);
      } finally {
        busy = false;
        await refresh();
      }
    });
    await refresh();
  }
  (MB.runPage ? MB.runPage(main) : main().catch((err) => { console.error(err); MB.showPageError(MB.errorMessage(err)); }));
})();
