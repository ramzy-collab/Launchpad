// Formelab push notifications in an app's service worker (src/push.ts). Served at
// /_platform/push-sw.js on every app's host, for apps with a service worker of their own:
//   importScripts("/_platform/push-sw.js");
// and, with a few lines added, as /_platform/sw.js, the worker formelab.notifications.subscribe()
// registers for apps without one. It shows each push Formelab sends, opens or focuses the app
// on a tap, and keeps the subscription on Formelab when the browser renews it. It has no fetch
// handler, so it never changes how the app's pages load.
"use strict";

(function () {
  var MOUNT = { "x-formelab-mount": "/" };

  function sameOriginUrl(raw) {
    try {
      var u = new URL(raw || "/", self.location.origin);
      return u.origin === self.location.origin ? u.href : self.location.origin + "/";
    } catch (e) {
      return self.location.origin + "/";
    }
  }

  self.addEventListener("push", function (event) {
    var d = {};
    try {
      d = event.data ? event.data.json() : {};
    } catch (e) {
      d = { body: event.data ? event.data.text() : "" };
    }
    // iPhones and Safari stop delivering to a worker that receives a push without showing a
    // notification, so every push shows one.
    var title = typeof d.title === "string" && d.title ? d.title : "New notification";
    var options = {
      body: typeof d.body === "string" ? d.body : "",
      data: { url: sameOriginUrl(d.url), topic: d.topic || null, sentAt: d.sentAt || Date.now() },
      timestamp: d.sentAt || Date.now()
    };
    if (d.icon) options.icon = d.icon;
    if (d.tag) {
      options.tag = d.tag;
      options.renotify = true;
    }
    event.waitUntil(
      self.registration.showNotification(title, options).then(function () {
        // Pages of the app that are open hear about it too (formelab.notifications.onMessage).
        return self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(function (list) {
          list.forEach(function (c) {
            c.postMessage({ type: "formelab:notification", notification: { title: title, body: options.body, url: options.data.url, topic: options.data.topic, tag: d.tag || null } });
          });
        });
      })
    );
  });

  self.addEventListener("notificationclick", function (event) {
    event.notification.close();
    var url = sameOriginUrl(event.notification.data && event.notification.data.url);
    event.waitUntil(
      self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(function (list) {
        var i;
        for (i = 0; i < list.length; i++) {
          if (list[i].url === url && "focus" in list[i]) return list[i].focus();
        }
        for (i = 0; i < list.length; i++) {
          var c = list[i];
          if (new URL(c.url).origin === self.location.origin && "focus" in c) {
            return c.focus().then(function (focused) {
              if (!focused || !("navigate" in focused)) return self.clients.openWindow(url);
              // navigate() works only on pages this worker controls; otherwise open the page.
              return focused.navigate(url).catch(function () {
                return self.clients.openWindow(url);
              });
            });
          }
        }
        return self.clients.openWindow(url);
      })
    );
  });

  // The browser renewed the subscription: tell Formelab the new one, replacing the old.
  self.addEventListener("pushsubscriptionchange", function (event) {
    var old = event.oldSubscription && event.oldSubscription.endpoint;
    event.waitUntil(
      fetch("/_api/notifications", { headers: MOUNT, credentials: "same-origin" })
        .then(function (r) { return r.json(); })
        .then(function (info) {
          if (!info || !info.publicKey) return;
          var raw = atob(info.publicKey.replace(/-/g, "+").replace(/_/g, "/") + "==".slice(0, (4 - (info.publicKey.length % 4)) % 4));
          var key = new Uint8Array(raw.length);
          for (var i = 0; i < raw.length; i++) key[i] = raw.charCodeAt(i);
          return self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }).then(function (sub) {
            var body = sub.toJSON();
            body.replaces = old || null;
            return fetch("/_api/notifications/subscriptions", {
              method: "POST",
              credentials: "same-origin",
              headers: { "x-formelab-mount": "/", "content-type": "application/json" },
              body: JSON.stringify(body)
            });
          });
        })
        .catch(function () {})
    );
  });

  // formelab.notifications.subscribe() asks an app's own worker whether it imported this file.
  self.addEventListener("message", function (event) {
    if (event.data && event.data.type === "formelab:push-ping" && event.ports && event.ports[0]) {
      event.ports[0].postMessage({ type: "formelab:push-pong", version: 1 });
    }
  });
})();
