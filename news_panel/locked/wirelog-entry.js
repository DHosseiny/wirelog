"use strict";

(async () => {
  const loader = document.currentScript;
  const {build, gate, entry} = loader.dataset;
  const scope = new URL("./", loader.src);
  const workerURL = new URL("wirelog-worker.js", scope).href;
  const storageName = "wirelog.unlock:" + scope.pathname;
  const form = document.getElementById("unlock");
  const button = form.querySelector("button");
  const field = document.getElementById("password");
  const error = document.getElementById("error");
  let session;

  function showError(reason) {
    error.textContent = reason;
    error.hidden = false;
  }
  function forget() {
    session = undefined;
    try { sessionStorage.removeItem(storageName); } catch { /* Storage may be disabled. */ }
  }
  async function activate(encoded, expires) {
    if (!/^[\w-]{43}$/.test(encoded) || !Number.isFinite(expires) || expires <= Date.now()) {
      throw new Error("Please sign in again.");
    }
    const bytes = Uint8Array.from(atob(encoded.replace(/-/g, "+").replace(/_/g, "/") + "="), c => c.charCodeAt(0));
    const key = await crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["decrypt"]);
    const response = await fetch(new URL("locked/" + build + "/" + entry + ".bin", scope), {credentials: "omit"});
    if (!response.ok) throw new Error("The site was updated. Refresh this page and try again.");
    const encrypted = new Uint8Array(await response.arrayBuffer());
    const file = await crypto.subtle.decrypt({
      name: "AES-GCM", iv: encrypted.subarray(0, 12), additionalData: new TextEncoder().encode(entry),
    }, key, encrypted.subarray(12));
    session = {build, key, expires};
    try { sessionStorage.setItem(storageName, JSON.stringify({build, key: encoded, expires})); } catch { /* In-memory access still works. */ }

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
      const notice = document.createElement("p");
      notice.setAttribute("role", "alert");
      notice.textContent = "The panel could not load. Refresh the page to try again.";
      document.body.replaceChildren(notice);
    }
  }

  if (!navigator.serviceWorker || !globalThis.crypto?.subtle) {
    showError("Open Wirelog in a browser that supports secure connections and service workers.");
    return;
  }
  navigator.serviceWorker.addEventListener("message", event => {
    if (event.source?.scriptURL !== workerURL || event.data !== "wirelog-session" || !event.ports[0]) return;
    event.ports[0].postMessage(session?.expires > Date.now() ? session : null);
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

  try {
    const saved = JSON.parse(sessionStorage.getItem(storageName) || "null");
    if (saved?.build === build && saved.expires > Date.now()) {
      await activate(saved.key, saved.expires);
      return;
    }
  } catch { /* A missing or expired session returns to the password form. */ }
  forget();
  button.disabled = false;
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (button.disabled) return;
    button.disabled = true;
    error.hidden = true;
    try {
      const response = await fetch(gate + "/unlock", {
        method: "POST", headers: {"Content-Type": "application/json"},
        body: JSON.stringify({password: field.value, build}), credentials: "omit",
        referrerPolicy: "no-referrer", redirect: "error", cache: "no-store",
      });
      if (response.status === 401 || response.status === 403) throw new Error("Incorrect password.");
      if (response.status === 429) throw new Error("Too many attempts. Please try again later.");
      if (!response.ok) throw new Error("Sign-in is unavailable. Please try again.");
      const {key} = await response.json();
      await activate(key, Date.now() + 8 * 60 * 60 * 1000);
    } catch (reason) {
      forget();
      showError(reason instanceof TypeError ? "Unable to reach the sign-in service. Please try again." : reason.message);
    } finally {
      field.value = "";
      button.disabled = false;
    }
  });
})();
