---
status: Accepted
date: 2026-12-19 00:15
---

# Keep one native control process per live application session

A script can opt into a resident AX process. It passes the same see and act arguments through the
existing snapshot parser and delivery checks. This avoids launching the helper for every action and
permits a window observer to outlive a single request. A separate executor would have to reproduce
modal admission, foreground protection and clipboard recovery.

A resident process has a cost. Command state and input admission must reset at each boundary.
The session ends after five minutes, a transport error, owner disposal, or a native refusal that leaves the
delivery unknown. After a refusal that says that nothing was sent, or that the user took over, it stays open (0087).
No reconnect repeats an action. The existing one-shot commands remain independent.
