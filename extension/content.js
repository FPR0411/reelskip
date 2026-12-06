(() => {
  "use strict";
  globalThis.__reelskipV1?.destroy();
  const lifetime = new AbortController();
  let cleanup;
  function boot() {
    cleanup?.();
    const controller = globalThis.ReelSkipContent({
      hostId: "reelskip-extension-root",
      request: (payload) => chrome.runtime.sendMessage(payload),
      subscribe(listener) {
        const receive = (data, sender) => {
          if (sender.id === chrome.runtime.id) {
            listener(data);
          }
        };
        chrome.runtime.onMessage.addListener(receive);
        return () => chrome.runtime.onMessage.removeListener(receive);
      },
    });
    const panel = globalThis.ReelSkipPlayerPanel({
      id: "reelskip-extension-panel",
      mount(root) {
        const unmount = globalThis.ReelSkipPopup({
          root,
          async background() {
            // Public in-page snapshot only; credentials and settings writes stay in options.html.
            const state = controller.control({ action: "state" });
            return { video: state.video, settings: state.settings };
          },
          command(_tabId, data) {
            // control() is sync for playback actions and may return a Promise for
            // async reads (e.g. transcript); resolve either into the message shape.
            return Promise.resolve(controller.control(data)).then(
              (result) => ({ ok: true, data: result }),
              (error) => ({
                ok: false,
                error: { code: error.code || "MESSAGE", message: error.message },
              }),
            );
          },
          openOptions: () => chrome.runtime.sendMessage({ type: "OPEN_OPTIONS" }),
        });
        return { destroy: unmount };
      },
    });
    const danmaku = globalThis.ReelSkipDanmaku?.({
      enabled: () => {
        try {
          return Boolean(controller.control({ action: "state" }).settings?.danmakuSkip);
        } catch {
          return false;
        }
      },
    });
    const onControl = (data, sender, respond) => {
      if (sender.id !== chrome.runtime.id || data.type !== "REELSKIP_CONTROL") {
        return;
      }
      if (sender.url !== chrome.runtime.getURL("popup.html")) {
        respond({ ok: false, error: { code: "SENDER", message: "操作来源应为扩展弹窗。" } });
        return;
      }
      // control() is synchronous for playback actions; only async reads (transcript)
      // return a Promise. Respond synchronously when possible so callers keep order.
      let result;
      try {
        result = controller.control(data);
      } catch (error) {
        respond({ ok: false, error: { code: error.code || "MESSAGE", message: error.message } });
        return true;
      }
      const fail = (error) =>
        respond({ ok: false, error: { code: error.code || "MESSAGE", message: error.message } });
      if (result && typeof result.then === "function") {
        result.then((value) => respond({ ok: true, data: value }), fail);
      } else {
        respond({ ok: true, data: result });
      }
      return true;
    };
    chrome.runtime.onMessage.addListener(onControl);
    cleanup = () => {
      danmaku?.destroy();
      panel.destroy();
      chrome.runtime.onMessage.removeListener(onControl);
      controller.destroy();
    };
  }
  window.addEventListener("pagehide", () => cleanup?.(), { signal: lifetime.signal });
  window.addEventListener(
    "pageshow",
    (event) => {
      if (event.persisted) {
        boot();
      }
    },
    { signal: lifetime.signal },
  );
  globalThis.__reelskipV1 = {
    destroy() {
      lifetime.abort();
      cleanup?.();
    },
  };
  boot();
})();
