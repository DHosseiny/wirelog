"use strict";

(async () => {
  const loader = document.currentScript;
  const {build, gate, entry} = loader.dataset;
  const scope = new URL("./", loader.src);
  const workerURL = new URL("wirelog-worker.js?access=github", scope).href;
  const form = document.getElementById("unlock");
  const button = form.querySelector("button");
  const field = document.getElementById("credential");
  const error = document.getElementById("error");
  const lifetime = new AbortController();
  const embedded = window.parent !== window;
  let session;
  let credential = "";

  // Discard the previous website-password session when upgrading an existing tab.
  try { sessionStorage.removeItem("wirelog.unlock:" + scope.pathname); } catch { /* Storage is optional. */ }
  if (!embedded && entry === "candles/index.html") {
    location.replace(new URL("./#candles" + location.search, scope).href);
    return;
  }

  function showError(reason) {
    error.textContent = reason;
    error.hidden = false;
  }
  function forget() {
    session = undefined;
    credential = "";
    field.value = "";
  }
  function disconnect() {
    forget();
    lifetime.abort();
    document.documentElement.hidden = true;
    location.reload();
  }
  window.addEventListener("pagehide", event => {
    forget();
    lifetime.abort();
    if (event.persisted) document.documentElement.hidden = true;
  });
  window.addEventListener("pageshow", event => { if (event.persisted) location.reload(); });

  async function activate(key, token = "") {
    const response = await fetch(new URL("locked/" + build + "/" + entry + ".bin", scope), {
      credentials: "omit", redirect: "error", signal: lifetime.signal,
    });
    if (!response.ok) throw new Error("The site was updated. Refresh this page and try again.");
    const encrypted = new Uint8Array(await response.arrayBuffer());
    const file = await crypto.subtle.decrypt({
      name: "AES-GCM", iv: encrypted.subarray(0, 12), additionalData: new TextEncoder().encode(entry),
    }, key, encrypted.subarray(12));
    if (lifetime.signal.aborted) return;
    session = {build, key};
    credential = token;
    if (!embedded) {
      window.wirelogAccess = Object.freeze({credential: () => credential, disconnect});
    }
    // The original document uses deferred classic scripts and ES modules. Attach the
    // complete DOM before running them, in source order, at their original URLs.
    const unlocked = new DOMParser().parseFromString(new TextDecoder().decode(file), "text/html");
    const scripts = [...unlocked.querySelectorAll("script")];
    scripts.forEach(script => script.remove());
    document.documentElement.replaceWith(document.adoptNode(unlocked.documentElement));
    try {
      for (const original of scripts) {
        const script = document.createElement("script");
        for (const {name, value} of original.attributes) script.setAttribute(name, value);
        script.textContent = original.textContent;
        const loaded = script.src ? new Promise((resolve, reject) => {
          script.onload = resolve;
          script.onerror = () => reject(new Error("The panel could not load."));
        }) : Promise.resolve();
        document.head.append(script);
        await loaded;
      }
    } catch {
      disconnect();
    }
  }

  function allowedParent() {
    if (!embedded || entry !== "candles/index.html") return false;
    try {
      const parent = window.parent;
      return parent === window.top && parent.location.origin === scope.origin &&
        [scope.pathname, scope.pathname + "index.html"].includes(parent.location.pathname) &&
        parent.document.querySelector("iframe.candle-viewer")?.contentWindow === window;
    } catch { return false; }
  }
  if (embedded) {
    form.hidden = true;
    if (!allowedParent()) {
      showError("Open Wirelog in its own tab to connect.");
      return;
    }
  } else {
    window.addEventListener("message", event => {
      if (event.origin !== scope.origin || event.data !== "wirelog-candle-session" || !event.ports[0]) return;
      const frame = document.querySelector("iframe.candle-viewer");
      if (!frame || event.source !== frame.contentWindow) return;
      try {
        const path = event.source.location.pathname;
        if (path !== scope.pathname + "candles/" && path !== scope.pathname + "candles/index.html") return;
      } catch { return; }
      event.ports[0].postMessage(session || null);
    });
  }
  if (!navigator.serviceWorker || !globalThis.crypto?.subtle) {
    showError("Open Wirelog in a browser that supports secure connections and service workers.");
    return;
  }
  navigator.serviceWorker.addEventListener("message", event => {
    if (event.source?.scriptURL !== workerURL || event.data !== "wirelog-github-session" || !event.ports[0]) return;
    event.ports[0].postMessage(session || null);
  });
  try {
    await navigator.serviceWorker.register(workerURL, {scope: scope.href, updateViaCache: "none"});
    await navigator.serviceWorker.ready;
    if (navigator.serviceWorker.controller?.scriptURL !== workerURL) {
      await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
          navigator.serviceWorker.removeEventListener("controllerchange", check);
          reject(new Error("The browser could not open the protected site."));
        }, 12000);
        function check() {
          if (navigator.serviceWorker.controller?.scriptURL !== workerURL) return;
          clearTimeout(timeout);
          navigator.serviceWorker.removeEventListener("controllerchange", check);
          resolve();
        }
        navigator.serviceWorker.addEventListener("controllerchange", check);
        check();
      });
    }
  } catch {
    showError("The browser could not start the protected site. Allow service workers and refresh this page.");
    return;
  }

  if (embedded) {
    const channel = new MessageChannel();
    try {
      const shared = await new Promise(resolve => {
        const timer = setTimeout(() => resolve(null), 5000);
        channel.port1.onmessage = event => { clearTimeout(timer); resolve(event.data); };
        window.parent.postMessage("wirelog-candle-session", scope.origin, [channel.port2]);
      });
      if (shared?.build !== build || !shared.key) throw new Error("Reconnect from the main Wirelog tab.");
      await activate(shared.key);
    } catch {
      showError("Refresh the main Wirelog tab and reconnect to open the candle viewer.");
    } finally {
      channel.port1.close();
    }
    return;
  }
  button.disabled = false;
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (button.disabled) return;
    button.disabled = true;
    error.hidden = true;
    try {
      const token = field.value.trim();
      field.value = "";
      if (!token) throw new Error("Enter a GitHub access token.");
      const response = await fetch(gate + "/unlock", {
        method: "POST", headers: {"Content-Type": "application/json", Authorization: "Bearer " + token},
        body: JSON.stringify({build}), credentials: "omit", referrerPolicy: "no-referrer",
        redirect: "error", cache: "no-store", signal: lifetime.signal,
      });
      if (response.status === 401) throw new Error("GitHub could not verify this token. Check it and try again.");
      if (response.status === 403) throw new Error("This token does not have access to the Wirelog repository.");
      if (response.status === 429) throw new Error("Too many requests. Please try again later.");
      if (!response.ok) throw new Error("GitHub connection is unavailable. Please try again.");
      const {key: encoded} = await response.json();
      if (typeof encoded !== "string" || !/^[\w-]{43}$/.test(encoded)) throw new Error("Could not unlock this build.");
      const bytes = Uint8Array.from(atob(encoded.replace(/-/g, "+").replace(/_/g, "/") + "="), c => c.charCodeAt(0));
      const key = await crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["decrypt"]);
      await activate(key, token);
    } catch (reason) {
      forget();
      if (!lifetime.signal.aborted) {
        showError(reason instanceof TypeError ? "Unable to reach the GitHub connection service. Please try again." : reason.message);
      }
    } finally {
      field.value = "";
      button.disabled = false;
    }
  });
})();
