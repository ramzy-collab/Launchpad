# Push Lab, version 2

The test app at https://push-lab-p3up.formelab.app/ (space `ramzy`, path `push-lab`), rebuilt on
`formelab.notifications`. It keeps its own service worker (`sw.js`), which imports Formelab's push
handling with `importScripts("/_platform/push-sw.js")`: it tests the path for apps that already have
a worker. (Apps without one get `/_platform/sw.js` registered for them; the test plan covers that
with a second app.)

**Publish only after the push notifications change is deployed** and the Push notifications
feature is on for the app's owner: before that, `/_platform/push-sw.js` doesn't exist and the
worker would fail to install.

Publish both files (replacing the current version), for example with the MCP `publish` tool
(`namespace: "ramzy"`, `mount_path: "push-lab"`) or `scripts/publish.sh`.

Then follow "Closed-app delivery on iPhone" in
`docs/test-plans/2026-12-03-push-notifications.md` (cases CD-01 to CD-08).
