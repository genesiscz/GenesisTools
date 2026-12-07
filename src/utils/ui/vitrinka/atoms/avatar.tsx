// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/atoms/avatar.tsx at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// The person atom (PM surface declutter D4): the ONE way a person or agent
// is painted — initials in a soft-tinted disc whose hue is a THEME TOKEN
// reference (`--color-palette-<name>`, never a literal), so it resolves per
// theme. The hue is hashed from the name, deterministic and offline, and a
// member's stored `colour` (a palette name) wins when present. AI actors
// (eve/agent/system) keep ✦ on the neutral ink (`muted`, --text-2), never
// the accent: the brand red is rationed (DESIGN § Marks, the red budget),
// and an actor is no primary, so the ✦ says who it is. A member's uploaded image
// (vt-738) paints INSIDE the same disc when `avatar` carries its URL — the
// initials stay underneath as the fallback while it loads or when it fails,
// and the hue ring stays so the person's colour still reads; `.actor-avatar`
// in app.css paints the tint, the ring, the letter and the image. Its hover
// name is the document tooltip layer's (`data-tip`, ui/dom/tooltip.ts) —
// never a native `title`; the layer stays quiet for a disc inside hidden
// decoration (a menu row's lead slot), whose row already says the name.
//
// `EmptyAvatar` is its empty twin for "Unassigned" / nobody (nav shell
// redesign I10): the same disc sizes, so a list of people and its "nobody"
// row line up.
import { useState, type CSSProperties, type HTMLAttributes } from "react";
import { cn } from "../core/cn";
import { actorHue, initials } from "../core/actor-look";
import { Sparkles, UserX } from "./icons";

// The pure look (hue + initials) lives React-free in ui/actor-look.ts so the
// vanilla settings dialog paints the same disc; re-exported here so every
// React caller keeps ONE import.
export { ACTOR_HUES, actorHue, initials, isActorHue, type ActorHue } from "../core/actor-look";

export type ActorKind = "system" | "eve" | "agent" | "human";

export interface ActorLike {
  name: string;
  kind?: ActorKind;
  colour?: string | null;
  avatar?: string | null;
}

type ActorLook = { kind?: ActorKind; colour?: string | null; avatar?: string | null };

// xs 16 (inline in a meta line or a quote's cite: ONE initial at the 11px
// floor), sm 20 (rows, properties, meta), md 28 (the stream, people rows),
// lg 36 (a profile head).
export type AvatarSize = "xs" | "sm" | "md" | "lg";

export type ActorAvatarProps = Omit<HTMLAttributes<HTMLSpanElement>, "children"> & {
  size?: AvatarSize;
  /** The hover name (default on); off where the words beside it already say it. */
  tip?: boolean;
  /** Letters drawn (default: one at xs, two otherwise). */
  letters?: 1 | 2;
} & ({ name: string; actor?: undefined } & ActorLook | { actor: ActorLike; name?: undefined } & ActorLook);

// Initials at every size are the kicker face (--t-kicker: 700 11/16 mono,
// DESIGN.md § Type roles — "avatar initials"), caps by CSS, no tracking
// (it would push two letters off the disc's centre); md and lg no longer
// grow them to 12 (unify Phase 1).
const SIZE = { xs: "size-4", sm: "size-5", md: "size-7", lg: "size-9" } as const satisfies Record<AvatarSize, string>;
const GLYPH = { xs: 12, sm: 12, md: 16, lg: 20 } as const satisfies Record<AvatarSize, number>;

export function ActorAvatar({ name, actor, kind, colour, avatar, size = "sm", tip = true, letters, className, style, ...props }: ActorAvatarProps) {
  const who = actor?.name ?? name ?? "";
  const k = kind ?? actor?.kind ?? "human";
  const ai = k === "eve" || k === "agent" || k === "system";
  const hue = ai ? "muted" : actorHue(who, colour ?? actor?.colour);
  const src = ai ? null : avatar ?? actor?.avatar ?? null;
  // A broken image falls back to the initials underneath; keyed by src so a
  // replaced avatar gets a fresh try.
  const [broken, setBroken] = useState<string | null>(null);
  const picture = src && broken !== src ? src : null;
  return (
    <span
      className={cn("actor-avatar relative inline-flex shrink-0 select-none items-center justify-center overflow-hidden rounded-full [font:var(--t-kicker)] uppercase", SIZE[size], className)}
      style={{ ...style, "--actor-hue": `var(--color-palette-${hue})` } as CSSProperties}
      data-hue={hue}
      data-kind={k}
      data-picture={picture ? "" : undefined}
      data-tip={tip && who ? who : undefined}
      aria-label={who}
      role="img"
      {...props}
    >
      {ai ? <Sparkles size={12} /> : (letters ?? (size === "xs" ? 1 : 2)) === 1 ? initials(who).slice(0, 1) : initials(who)}
      {picture ? <img src={picture} alt="" draggable={false} onError={() => setBroken(picture)} /> : null}
    </span>
  );
}

export type EmptyAvatarProps = Omit<HTMLAttributes<HTMLSpanElement>, "children"> & {
  size?: AvatarSize;
  /** Names the disc ("Unassigned") when it stands alone; beside its own
   *  word it stays unlabelled and aria-hidden. */
  label?: string;
};

/** Nobody: the person atom's disc, dashed, with the user-x glyph. */
export function EmptyAvatar({ size = "sm", label, className, ...props }: EmptyAvatarProps) {
  return (
    <span
      className={cn("vt-avatar-empty relative inline-flex shrink-0 select-none items-center justify-center rounded-full", SIZE[size], className)}
      data-kind="none"
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      data-tip={label}
      {...props}
    >
      <UserX size={GLYPH[size]} />
    </span>
  );
}

export interface AvatarStackProps {
  people: readonly ActorLike[];
  /** Discs before the rest becomes "+N" (default 3, never more than 3). */
  max?: number;
  size?: AvatarSize;
  /** The hover names on each disc (default on). */
  tip?: boolean;
  className?: string;
}

/** Several people on one slot (PM page grammar § 10): up to three discs
 *  overlapping by --sp-1, each ringed in its ground (`--kit-ground`, the
 *  page by default) so the overlap reads as a stack, then "+N" in the
 *  caption voice, said once. A person alone is a plain ActorAvatar — two
 *  initials at sm, never a stack of one (polish loop 3, P82). Polish loop 4
 *  (K4-16, P82): at sm every disc keeps TWO initials on a 2px overlap (the
 *  --sp-1 overlap and its ring covered the second: "DK" read "D|", loop
 *  4 integration), and one initial per disc read "D D EH +4" and named nobody
 *  (07/082); xs keeps one. `max` clamps to 3 ("D D E M P S T" said the
 *  team twice). The ONE stack — rows, cards and the brief lines paint it. */
export function AvatarStack({ people, max = 3, size = "sm", tip = true, className }: AvatarStackProps) {
  if (!people.length) return null;
  if (people.length === 1) return <ActorAvatar actor={people[0]!} size={size} tip={tip} className={className} />;
  const shown = people.slice(0, Math.max(1, Math.min(max, 3)));
  const rest = people.length - shown.length;
  return (
    <span className={cn("kit-avatar-stack inline-flex shrink-0 items-center", className)}>
      {shown.map((p, i) => (
        <ActorAvatar key={`${i}-${p.name}`} actor={p} size={size} tip={tip} letters={size === "xs" ? 1 : 2} className={i ? (size === "sm" ? "-ml-0.5" : "-ml-1") : undefined} />
      ))}
      {rest > 0 ? <span className="ml-1 [font:var(--t-caption)] tabular-nums text-faint">+{rest}</span> : null}
    </span>
  );
}
