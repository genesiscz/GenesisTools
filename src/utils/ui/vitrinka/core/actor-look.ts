// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/core/actor-look.ts at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// The person atom's pure look (PM surface declutter D4, vt-738): which
// palette token a name paints with and which two letters stand for it. Kept
// React-free so the vanilla settings dialog and the React atom
// (kit/atoms/avatar.tsx) share ONE implementation — the same name lands on
// the same hue and the same initials on every surface.

/** The hues a person may wear — the tinted names of the closed palette in
 *  app.css `@theme` (`--color-palette-<name>`); ink and muted are not faces.
 *  The kit owns the list; pm/state-colours re-exports it as PERSON_HUES. */
export const PERSON_HUES = ["amber", "blue", "green", "violet", "teal", "plum"] as const;
export type PersonHue = (typeof PERSON_HUES)[number];
export const ACTOR_HUES = PERSON_HUES;
export type ActorHue = (typeof ACTOR_HUES)[number];

export function isActorHue(v: unknown): v is ActorHue {
  return typeof v === "string" && (ACTOR_HUES as readonly string[]).includes(v);
}

/** FNV-1a over the normalized name — the same name always lands on the
 *  same palette slot, on every machine, in every theme. */
function hashName(name: string): number {
  const s = name.trim().toLowerCase();
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

/** The palette name a person paints with: the stored override when it is a
 *  known hue, else the hash of the name. */
export function actorHue(name: string, colour?: string | null): ActorHue {
  if (isActorHue(colour)) return colour;
  return ACTOR_HUES[hashName(name) % ACTOR_HUES.length]!;
}

/** A role the server signs after a name is no part of the name: a reporter
 *  acts as "Jana Nováková (reporter)" (reporterActorName), and read as a
 *  surname it made her avatar "J(" (vt-2541). */
const ROLE_SUFFIX = /\s*\([^()]*\)\s*$/;

/** A signed name as a person reads it: "Jana Nováková (reporter)" →
 *  "Jana Nováková"; the role is the server's signature, never the name. */
export function withoutRole(name: string): string {
  return name.replace(ROLE_SUFFIX, "").trim();
}

export function initials(name: string): string {
  const parts = withoutRole(name.replace(/·.*$/, "")).split(/\s+/).filter(Boolean);
  if (!parts.length) return "?";
  const a = parts[0]?.[0] ?? "";
  const b = parts.length > 1 ? parts[parts.length - 1]?.[0] ?? "" : parts[0]?.[1] ?? "";
  return (a + b).toUpperCase();
}

/** "David Kučera" → "David": a person named in a line, a cell or a cite
 *  goes by the first name (polish loop 8, K8-29 — the ONE spelling; the
 *  lanes delete their copies). */
export function firstName(name: string): string {
  return name.trim().split(/\s+/)[0] || name;
}
