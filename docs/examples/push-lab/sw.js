// Push Lab's own service worker. Formelab's push handling (showing notifications, opening the
// app on a tap, renewing the subscription) comes from the platform; this file adds nothing else.
importScripts("/_platform/push-sw.js");
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
