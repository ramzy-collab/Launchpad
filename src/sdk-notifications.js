/* Formelab SDK: push notifications, loaded by formelab.notifications the first time it's used. No build step. */
(function () {
  "use strict";
  // Formelab's service worker is /_platform/sw.js at scope "/"; an app with its own worker adds
  // importScripts("/_platform/push-sw.js") to it instead (see src/push-sw.js).
  var PLATFORM_SW = "/_platform/sw.js";
  var nav = navigator;

  window.__formelabNotifications = function (call) {
    var browserCanPush = function () {
      return "serviceWorker" in nav && "PushManager" in window && "Notification" in window && window.isSecureContext !== false;
    };
    var isApple = function () {
      return /iPhone|iPad|iPod/.test(nav.userAgent || "") || (nav.platform === "MacIntel" && nav.maxTouchPoints > 1);
    };
    var standalone = function () {
      return nav.standalone === true || matchMedia("(display-mode: standalone)").matches;
    };
    function fail(code, message, hint) {
      var e = new Error(message);
      e.code = code;
      e.hint = hint || "";
      return e;
    }
    function keyBytes(b64) {
      var s = b64.replace(/-/g, "+").replace(/_/g, "/");
      while (s.length % 4) s += "=";
      var raw = atob(s), out = new Uint8Array(raw.length);
      for (var i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
      return out;
    }
    function sameKey(sub, key) {
      var k = sub && sub.options && sub.options.applicationServerKey;
      if (!k) return false;
      var a = new Uint8Array(k), b = keyBytes(key);
      if (a.length !== b.length) return false;
      for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
      return true;
    }
    var info = null;
    // { available, publicKey } from Formelab; signedOut for guests from the public link.
    function serverInfo() {
      if (!info) {
        info = call("GET", "notifications").catch(function (e) {
          info = null;
          if (e.status === 401) return { available: false, publicKey: null, signedOut: true };
          throw e;
        });
      }
      return info;
    }
    function scriptOf(reg) {
      var w = reg.active || reg.waiting || reg.installing;
      return w ? new URL(w.scriptURL).pathname : "";
    }
    function activeWorker(reg) {
      if (reg.active) return Promise.resolve(reg);
      return new Promise(function (resolve, reject) {
        var w = reg.installing || reg.waiting;
        if (!w) return reject(fail("worker_failed", "The service worker didn't start."));
        w.addEventListener("statechange", function () {
          if (w.state === "activated") resolve(reg);
          else if (w.state === "redundant") reject(fail("worker_failed", "The service worker didn't start."));
        });
      });
    }
    // Whether the app's own worker imported /_platform/push-sw.js (it answers this message).
    function handlesPush(reg) {
      return new Promise(function (resolve) {
        var ch = new MessageChannel(), done = false;
        ch.port1.onmessage = function (e) { done = true; resolve(!!(e.data && e.data.type === "formelab:push-pong")); };
        setTimeout(function () { if (!done) resolve(false); }, 2000);
        reg.active.postMessage({ type: "formelab:push-ping" }, [ch.port2]);
      });
    }
    // The worker notifications use: the app's own at "/" if it imported Formelab's push handling,
    // else Formelab's. An app's own worker is never replaced.
    function registration(create) {
      return nav.serviceWorker.getRegistration("/").then(function (reg) {
        if (reg && reg.scope !== location.origin + "/") reg = null;
        if (reg && scriptOf(reg) !== PLATFORM_SW) {
          return activeWorker(reg).then(handlesPush).then(function (ok) {
            if (ok) return reg;
            throw fail("worker_conflict", "This app has its own service worker, which doesn't handle Formelab notifications.",
              'Add importScripts("/_platform/push-sw.js"); as the first line of the app\'s service worker file, publish, then reload the app.');
          });
        }
        if (reg) return activeWorker(reg);
        if (!create) return null;
        return nav.serviceWorker.register(PLATFORM_SW, { scope: "/" }).then(activeWorker);
      });
    }
    function current() {
      if (!browserCanPush()) return Promise.resolve(null);
      return registration(false).then(function (reg) { return reg ? reg.pushManager.getSubscription() : null; }, function () { return null; });
    }

    return {
      supported: function () {
        if (!browserCanPush()) return Promise.resolve(false);
        return serverInfo().then(function (i) { return !!i.available; }, function () { return false; });
      },
      status: function () {
        var can = browserCanPush();
        return Promise.all([can ? serverInfo().catch(function () { return { available: false }; }) : { available: false }, current()]).then(function (r) {
          return {
            supported: can && !!r[0].available,
            available: !!r[0].available,
            signedIn: !r[0].signedOut,
            needsInstall: !can && isApple() && !standalone() && "serviceWorker" in nav,
            permission: "Notification" in window ? Notification.permission : "unsupported",
            subscribed: !!r[1]
          };
        });
      },
      // `asked`: the permission request the SDK made at once, during the tap.
      subscribe: function (asked) {
        if (!browserCanPush()) {
          return Promise.reject(isApple() && !standalone()
            ? fail("install_required", "On iPhone and iPad, notifications work once the app is on the Home Screen.", "Tap Share, then Add to Home Screen, and open the app from its icon.")
            : fail("unsupported", "This browser can't get notifications.", "Try another browser, or check formelab.notifications.status() first."));
        }
        return Promise.resolve(asked).then(function (p) {
          if (p !== "granted") {
            throw fail("permission_denied", p === "denied" ? "Notifications are blocked for this app." : "Notifications weren't allowed.",
              "Turn them on in the browser's or the phone's settings for this app, then try again.");
          }
          return Promise.all([serverInfo(), registration(true)]);
        }).then(function (r) {
          var i = r[0], reg = r[1];
          if (i.signedOut) throw fail("sign_in_required", "Sign in to turn on notifications.", "Call formelab.signIn().");
          if (!i.available) throw fail("not_available", "Push notifications aren't available on Formelab yet.");
          return reg.pushManager.getSubscription().then(function (sub) {
            if (sub && sameKey(sub, i.publicKey)) return sub;
            return (sub ? sub.unsubscribe() : Promise.resolve()).then(function () {
              return reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(i.publicKey) }).catch(function (e) {
                // The browser couldn't reach its push service: private windows, some in-app browsers, no connection.
                throw fail("subscribe_failed", "This browser couldn't turn on notifications (" + (e && e.message ? e.message : "no reason given") + ").",
                  "Private and incognito windows often can't get notifications. Try a normal window, check the connection, then try again.");
              });
            });
          });
        }).then(function (sub) {
          return call("POST", "notifications/subscriptions", sub.toJSON());
        });
      },
      unsubscribe: function () {
        return current().then(function (sub) {
          if (!sub) return { removed: 0 };
          return call("POST", "notifications/unsubscribe", { endpoint: sub.endpoint }).then(function (r) {
            return sub.unsubscribe().then(function () { return r; }, function () { return r; });
          });
        });
      },
      subscribed: function () { return current().then(function (s) { return !!s; }); },
      permission: function () { return "Notification" in window ? Notification.permission : "unsupported"; },
      send: function (o) { return call("POST", "notifications/send", o || {}); },
      "devices.list": function () { return call("GET", "notifications/devices"); },
      "devices.remove": function (id) { return call("DELETE", "notifications/devices/" + encodeURIComponent(id)); },
      "preferences.get": function () { return call("GET", "notifications/preferences"); },
      "preferences.set": function (p) { return call("PUT", "notifications/preferences", p || {}); },
      // fn({ title, body, url, topic, tag }) for each notification that arrives while the app is
      // open; resolves to a function that stops listening.
      onMessage: function (fn) {
        if (!("serviceWorker" in nav)) return function () {};
        var h = function (e) { if (e.data && e.data.type === "formelab:notification") fn(e.data.notification); };
        nav.serviceWorker.addEventListener("message", h);
        return function () { nav.serviceWorker.removeEventListener("message", h); };
      }
    };
  };
})();
