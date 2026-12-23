---
status: Accepted
date: 2026-12-17
---

# People of a store join with an invite code or a passkey, behind one provider interface

A hosted work store has more than one human. Before, the store knew one owner, and an agent's session id was its
identity. The owner chose on 2026-12-17 invite codes and passkeys now, "but prepare it to be able to swap it with
workos for example in the future".

A store with people has a table `people` (a handle, a name, an access level: reader, member or admin, and a revoke
time) and a table `person_identities` (a provider, a subject, the person, a label and the provider's data). A Mac has
both tables, empty. The people row is the authority: a revoked person is refused also when a device is live, and the
last admin cannot be revoked or lowered.

An actor may carry its person (`Actor.person`, a stamp of id, handle and name), and `identityOf(actor)`
(`src/utils/work/model/identity.ts`) is the one place that reads the owner as a singleton. For an actor without a
person every key equals the value of before (a test holds it). With a person, the watcher, the assignee and the mention
names are the person's, and the principal and the role evidence key are `<personId>/<sessionId>` for the person's
agent, so two people cannot share a worker or poster role through an equal session id. The journal keeps the person
in each change row.

An identity provider (`IdentityProvider`, `src/work/lib/server/identity/`) proves a subject and nothing more. It
never reads or writes people and never makes a session. Two exist: `invite` (a code that `serve` or an admin makes,
bound to a person) and `passkey` (WebAuthn through `@simplewebauthn/server`, with challenges that live five minutes:
a registration challenge is kept in memory, a sign-in challenge is signed by the process and not kept, so anonymous
requests cannot push out another person's). The people entry (`src/work/lib/server/people-entry.ts`) is the only place with the link rule: a proof that
names a person is that person; a known link of the provider and subject is its person; a fresh proof with a signed-in
session is saved as a new link of that person; anything else is refused. After a proof the entry makes our own device
(`DeviceStore.issue`), kept by a browser as an HttpOnly cookie and by a machine as a bearer token. A sign-in saves the
passkey's new counter on its link, so a replayed assertion is refused.

The join screen draws a provider by the kind of its face (`code`, `ceremony`, `redirect`). So a hosted provider
such as WorkOS is one folder, one row in `IDENTITY_PROVIDERS`, one config key `identity.providers.<id>` and one
deposit slot for its API key, and our device session stays the session.

Settings of a person are a layer of their own: the web reads the store's document, its project part, the person's
document and its project part, in that order. A person's change writes their own document (`mySet`); an admin can
still write the store's.

Main disadvantage: access is a level of the store, not of an item. A human member has a human's say on every item,
and a rule cannot yet say "only an admin confirms". The journal names the person, so who did what stays visible.

Rejected: a password login (a second secret to store and reset); an admin socket for the first admin (`serve` prints
one invite code instead, while no admin has a device); an invite code in a method reply (a write's reply is kept for
request replay); a required passkey (a machine joins with a code); a code store on disk (a short code under a hash falls
to an offline search); a table of session bindings for role evidence (a key that holds the person is smaller).
