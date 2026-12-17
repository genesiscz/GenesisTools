---
status: Accepted
date: 2026-12-16
---

# A stored link names the file, and one table of openers decides the app that opens it

The owner asked that the paths the work web shows open the file on this Mac, and that the app that opens them is one
choice he can change later for every place: a server default that a person's own setting overrides. Before this, an
attachment's path was text with a copy button, a link to a path in an item's text opened a page of the dashboard
that does not exist (`/Users/…/TestFirst.md#L70` under the dashboard's own address), and a `File.ts:12` in a comment
was linked by the server to one fixed app (the router's Genesis Markdown link).

The store and the wire name the file and never the app. `show.links` answers a file of the item's checkout as its
whole path with `#L<line>` (`src/utils/work/text-links.ts`), and an attachment, a pointer and the Where of an item
keep the path as it was written.

The apps are one table, `PATH_OPENERS: Record<PathOpenerId, PathOpener>`
(`src/utils/browser-router/path-openers.ts`): Genesis Markdown, Cursor, VS Code, Zed, Finder and "no link". Each
entry says which kinds of path it opens and the link templates it takes on this Mac (`{path}`, `{line}`), or why it
opens nothing here. A new opener is one entry, and the type refuses a table without it. The kinds of path are a
note, a source file, a folder and any other file, judged by the name alone (`pathKind`,
`src/utils/app-links/path-links.ts`). The read `openers` of the method table answers the table's facts and the opener
of each kind; a reader builds a link from a template with the pure functions of `path-links.ts`, so a web page and
the server build the same link.

The opener of a kind has three layers, the later one wins: the built-in one (`DEFAULT_PATH_OPENERS`), this Mac's
machine file (`machine.links.paths.<kind>`, written through `machineSet`), and the person's own
(`links.paths.<kind>` in the web settings, where "default" takes the layer below). The dashboard has one owner and
no sign-in, so the web settings document is the person's layer today. When the dashboard gets users, that layer is
read per user and `chosenOpeners(facts, own)` (`src/work/ui/lib/backend-links.ts`) stays as it is. A choice that
cannot open the kind gives way to the layer below.

On the web, every link whose target comes from stored data goes through one component, `BackendLink`, and a stored
markdown text through `BackendMarkdown` (`src/work/ui/components/BackendLink.tsx`): a web address opens as it is, a
route of the dashboard stays in it, and a path takes the link of its opener or says in its tooltip why it has none.
A click on a web page reaches an app by the app's own scheme, and the router's https link only through the browser
extension, so an opener's scheme goes first and Finder, which only the router serves, is off without the extension.

Main disadvantage: nothing reads the disk. The kind of a path comes from its name (a file with no extension reads
as a folder), a link can name a file that is gone, and an editor is offered whether or not it is installed.

Rejected: the server resolves every link into a final address with the read of the item (a change of the person's
choice would need every item read again, and each read shape would grow a map of links); a free link template in
the settings (any scheme could be typed, and nothing could check it); a server action that opens the path instead
of a link (a stored path of an app or a script would start it, and an action is no link: it has no address to copy
and no Cmd-click); the router's https link for every opener (from a web page it reaches the app only with the
browser extension).

**Added 2026-12-17 01:54: the outside item of a pairing.** The same rule holds for an item in an outside tracker:
the store keeps the connector and the outside key of a pairing, and never an address. The address comes from the
connector's own config section, as `linkTemplate` beside `labelTemplate`: `{key}` is the outside key, and any
other `{name}` is a value of the connector's `settings`. `pairingLinkFor` (`src/utils/work/connectors/types.ts`)
fills it when a pairing is read, percent-encodes each value and accepts only an http or https result, so it is not
the free template that is rejected above. Each pairing row of `show`, `list`, `tree` and `triage` carries the
result as `url`, and each `paired` row of `changes` carries `pairing` (the tracker's name, the key, the address).
On the web one component, `PairingLink` (`src/work/ui/components/PairingLink.tsx`), draws every outside item from
that row through `BackendLink`; without an address it is text, and its tooltip says what is missing.

Main disadvantage of the template: it fills the project of the connector's settings. An outside item that lives in
another project of the tracker gets an address with that project. The resolver of the tracker this connector was
written for answers such an address by the item's id (checked on 2026-12-17 01:53); its web page was not tried.

Rejected for pairings: keep on the pairing the address that the tracker returns with each push and pull (it is
exact, but the pairings that exist have none until their next sync, and one pass that reads them all writes a
`paired` change on every item); build the address in the browser from a template the server hands out (two places
would fill it).
