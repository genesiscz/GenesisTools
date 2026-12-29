---
status: Accepted
date: 2026-12-29 18:58
---

# The terminal reads X in the user's browser through a port that the extension keeps open, and can ask for posts only

`tools x` could read as the user in two ways: over the debug port of their browser, which needs a restart of it, and in a
profile of its own, which needs a second sign-in. The owner chose the third one: the GenesisTools extension, which already
runs in his browser. It could call the computer (native messaging), but nothing on the computer could call it.

## Evidence

Measured on 2026-12-29 in a headless Brave with the built extension:

- Ten public posts, read at once through hidden tabs of X's real page: 6.5 s, never more than 6 tabs, none left.
- A hidden tab draws no frame, so a page that loads its next replies while it scrolls stops at the first ones. On a played
  page: 10 of 50 replies without our handling, 50 of 50 with it.
- The host process takes about 85 MB of memory and 0.04 s of CPU in 46 s of waiting. The worker answered after that wait.
- Calls of one connection of our RPC layer are answered in order. Ten reads on a shared connection blocked each other for
  good, because the reads that waited for a tab stood before the calls that would have closed one.

## Decision

1. **The extension opens one native port and keeps it**, only while the user allows x.com. The native host at its other
   end offers a socket in a private folder (`startServiceHost`), and the terminal connects there. A port that is open keeps
   the extension's worker awake.
2. **It can be asked for a post and for nothing else.** `open` takes the id of a post, and the extension builds the
   address itself. Whoever reaches the socket can read X posts as the user, but no other page of theirs, unlike with a debug
   port. Commands for other sites would be a new decision.
3. **x.com is an optional permission.** One button in the options gives it and takes it back. Without it no host
   runs, and no script ever runs in X's page.
4. **Only our own tabs are touched.** The page's scripts are put into a tab that we opened, never registered for x.com, so
   the user's own X tabs stay as they are. They hear what X's page receives and send nothing themselves.
5. **One connection per tab.** A reader that dies takes its tab with it. At most 6 tabs are open for the whole computer.
6. **The reader is the same as for the other browsers.** `StatusPage` (`src/x/lib/browser/status-page.ts`) has two
   implementations, one over the DevTools protocol and one over this socket, so when to scroll and when to stop is decided in
   one place.
7. **All drivers that read as the user share one budget** (`pool` in `XLimit`), because X sees one account.

Main disadvantage: a process of about 85 MB runs as long as the browser does, once x.com is allowed. A page that waits for
an element to become visible, instead of a scroll, would load no further replies in a hidden tab; the answer then says that
there are more.

## Considered

- **Open an address of the extension from the terminal (`open -a`).** Rejected: the browser shows the new tab in front of
  what the user reads.
- **Let the worker ask every 30 seconds whether there is work.** Rejected: a read would wait up to 30 seconds, and every
  question starts a process.
- **The `debugger` permission.** Rejected: it could read every tab, and the browser shows a warning bar while it is used.
- **`webRequest`.** Not possible: it gives no answer bodies.
- **Fetch X's API from the extension with the user's cookies.** Rejected for the reason in
  [0157](0157-x-is-read-through-drivers-that-say-what-they-can-give.md): the program would sign its own requests as the user.
