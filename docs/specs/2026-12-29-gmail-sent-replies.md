# Replies sent straight from Gmail

So a lead's conversation has both sides. Trigger `gmail.sent`: an email the mailbox sent in a thread
the app already handled, whether it was written in Gmail or sent by Formelab (an automation, an
action or `formelab.gmail.send`).

- Only `save` or `action`: never `reply` or `notify`. An action's `email`, `notify` and `schedule`
  steps are left out, as for imports, so it can't loop.
- The Sent box is read only for mailboxes given to an app with such an automation, and only messages
  in that app's threads are saved. One in a thread whose first email hasn't run yet is opened, and
  skipped if the app doesn't take that thread.
- Adding the trigger changes the app's automations, so the mailbox owner approves them again.
- `{{conversation}}` is the thread's conversation. Recipients don't become the conversation's people.
- Imports run it on sent messages that follow the first matched email of a thread.
- Not covered: an email you write first, in a new thread, from Gmail. The app doesn't have that
  thread, so it isn't read. A thread already handled before this shipped is covered from then on.
