// Copied from vitrinka/internal/web/src/kit/atoms/meta-line.tsx at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// MetaLine (PM page grammar § 8, polish loop 1 P10): the ONE way facts are
// strung on a line — "Sprint 14 · ends Fri Nov 6 · 1 of 14 done · behind".
// Every part is a string, a node or { text, tone, mono }; empty parts drop.
// The separator is one faint " ·" glued to the part BEFORE it (no break
// opportunity inside it) and a plain space after it, so a wrapped line ends
// on its dot and never starts with one, while the text content still reads
// exactly "a · b · c" (acts and readers assert on it). The separator is
// aria-hidden: a reader hears the parts, not the punctuation — except where
// the line names something (a GroupHead labelling its section), which
// passes `spoken` so the name keeps its dots.
//
// Tones paint one part, never the line: `warn` the working amber (ONE per
// line, enforced since polish loop 2 (P81): only the FIRST warn part paints
// amber, any later one prints in the line's ink, whatever a caller passes —
// the comparison after a warning word stays in the line's ink),
// `done` green, `open` the accent ink (an open problem, once a view),
// `strong` body ink at 600, `muted` the faint ink by the line's size (G4,
// D351: --text-2 on a body line — size="ui" or a fact value's — --text-3 on
// a meta or caption line; app.css reads data-size). `mono` is for keys,
// counts and dates only; names and words stay in the body font. A mono
// part IS the key role (the deeper round, D346: 12/16 500 mono in --text-2
// on every line size, on the line's baseline; a date or a count passes
// `muted` for the faint ink, --text-3 on every line size: P22-G1), never
// the line's own size in mono. The line's
// own ink is inherited: the caller sets --text-2 or --text-3. The separator
// never starts a wrapped line (it does not wrap, so its leading space is
// no break opportunity), and an inline mark (a state, a priority, a type)
// sits on the line's baseline (app.css `.kit-meta`).
//
// Polish loop 4 (K4-9, P122): a StateMark-led part (`mark`) keeps the
// separator's width as plain space — "ACM-44 ● Fixed", never glued — and a
// PERSON is a part of its own (`person`): an xs avatar and the first name
// in the body font, never a bare name.
//
// Polish loop 7 (K7-7, P277, P287): EVERY PART STANDS ON ONE BASELINE IN ONE
// ROLE. Inside a MetaLine a mark (StateMark, PriorityMark, TypeMark) and the
// person part carry no role of their own: they flow inline in the line's
// font, their words on its baseline, and their glyphs (the 8px dot, the 16px
// bars, the xs avatar) centre on the x-height with their block margins
// pulled in, so no part raises the line box (app.css `.kit-meta`). The
// separator is the mid-dot; `hold` gives it a no-break space before the dot
// for a line that starts a box of its own (PlaceHead's `ledeTail`), whose
// leading space a block start would otherwise swallow ("done· showing").
import { Fragment, isValidElement, type ReactNode } from "react";
import { cn } from "../core/cn";
import { firstName } from "../core/actor-look";
import { ActorAvatar } from "./avatar";

export type MetaTone = "warn" | "done" | "open" | "strong" | "muted";

export interface MetaPartObject {
  text?: ReactNode;
  tone?: MetaTone;
  mono?: boolean;
  key?: string;
  "data-e2e"?: string;
  title?: string;
  /** A mark-led part (a StateMark's dot leads it): the separator before it
   *  keeps its full width as plain space and draws no dot — "ACM-44 ● Fixed",
   *  the dot 12px after the key, never glued to it (polish loop 4, K4-9;
   *  loop 3's font-size: 0 collapsed it to "ACM-44● Fixed"). The text
   *  content keeps its " ·", so a line still reads "a · b". */
  mark?: true;
  /** A person: an xs avatar and the first name in the body font, never a
   *  bare name (polish loop 4, K4-9); `text` is ignored when it is given. */
  person?: { name: string; colour?: string | null; /** human (default) · ai: the ✦ disc (ActorAvatar's own kind) — Eve's milestones need no local span (polish loop 5, K5-18). */ kind?: "human" | "ai" };
  /** "narrow" (polish loop 8, K8-4c): the part and its separator hide WHOLE
   *  while the line's container (a StatusStrip, or any inline-size
   *  container around the line) is under 560px — a strip beside the drawer
   *  drops its plan part instead of wrapping to a lone word. */
  drop?: "narrow";
}

export type MetaPart = ReactNode | MetaPartObject;

type Maybe = MetaPart | null | undefined | false | "";

export interface MetaLineProps {
  parts: readonly Maybe[];
  /** The line's type role: caption 12/16, meta 13/20 (default), ui 14/20. */
  /** inherit (polish loop 8, K8-19): no role of its own — the host's font,
   *  inside a value or a sentence (never a `[font:inherit]` patch). */
  size?: "caption" | "meta" | "ui" | "inherit";
  as?: "span" | "p" | "div";
  /** Keep the dots in the accessible text (a line that names a region). */
  spoken?: boolean;
  className?: string;
  "data-e2e"?: string;
}

export const META_TONE: Record<MetaTone, string> = {
  warn: "text-[var(--color-state-in_progress)]",
  done: "text-[var(--color-state-done)]",
  open: "text-vk-accent",
  strong: "font-semibold text-vk-foreground",
  muted: "text-faint",
};

const SIZE = { caption: "[font:var(--t-caption)]", meta: "[font:var(--t-meta)]", ui: "[font:var(--t-ui)]", inherit: "" } as const;

/** A part written as { text, tone } (never a React element or an array). */
export function isMetaObject(part: unknown): part is MetaPartObject {
  return typeof part === "object" && part !== null && !Array.isArray(part) && !isValidElement(part) && ("text" in part || "person" in part);
}

function present(part: Maybe): part is MetaPart {
  if (part === null || part === undefined || part === false || part === "") return false;
  if (isMetaObject(part)) return part.person ? !!part.person.name : part.text !== null && part.text !== undefined && part.text !== false && part.text !== "";
  return true;
}


/** The parts that print, in order: nulls, falses and empty strings drop. */
export function metaParts(...parts: Maybe[]): MetaPart[] {
  return parts.filter(present);
}

/** One faint separator glued to the part before it: " ·" never breaks from
 *  its part, the plain space after it is where a long line wraps. */
export function MetaSep({ spoken = false, mark = false, hold = false, lead = false, drop }: { spoken?: boolean; mark?: boolean; /** The dot leads what follows it: a no-break space AFTER it, so a line that wraps there takes the dot down with its words and never ends on one (a sprint head's "·" stood alone at its name's end on a phone, vt-2541). */ lead?: boolean; /** A no-break space before the dot: the separator opens a box of its own (K7-7b). */ hold?: boolean; /** It goes with a `drop: "narrow"` part (K8-4c): the dot and its space hide together. */ drop?: "narrow" }) {
  const sep = (
    <>
      <span aria-hidden={spoken ? undefined : true} className={cn("kit-meta-sep whitespace-nowrap text-faint", mark && "is-mark")}>{hold ? "\u00a0·" : " ·"}</span>
      {lead ? "\u00a0" : " "}
    </>
  );
  return drop ? <span className="kit-meta-drop" data-drop={drop}>{sep}</span> : sep;
}

/** One part as the line paints it: its tone, its mono, its hook. */
export function MetaPartView({ part }: { part: MetaPart }) {
  if (!isMetaObject(part)) return <span>{part}</span>;
  if (part.person) {
    return (
      // (GenesisTools) A person drops with its separator on a narrow line, as a text part does.
      <span className={cn("kit-meta-person inline-flex items-center gap-1 whitespace-nowrap", part.tone && META_TONE[part.tone], part.drop && "kit-meta-drop")} data-drop={part.drop} data-e2e={part["data-e2e"]} title={part.title}>
        <ActorAvatar name={part.person.name} colour={part.person.colour} kind={part.person.kind === "ai" ? "agent" : undefined} size="xs" tip={false} />
        {firstName(part.person.name)}
      </span>
    );
  }
  return (
    <span className={cn(part.mono && "kit-meta-key [font:var(--t-id)] text-vk-muted-foreground", part.tone && META_TONE[part.tone], part.tone === "muted" && "kit-meta-muted", part.drop && "kit-meta-drop")} data-drop={part.drop} data-e2e={part["data-e2e"]} title={part.title}>
      {part.text}
    </span>
  );
}

const dropOf = (part: MetaPart | undefined): "narrow" | undefined => (isMetaObject(part) ? part.drop : undefined);

/** The parts with ONE warning: the first warn part keeps its amber, every
 *  later one prints in the line's ink. */
export function oneWarning(parts: readonly MetaPart[]): MetaPart[] {
  let warned = false;
  return parts.map((part) => {
    if (!isMetaObject(part) || part.tone !== "warn") return part;
    if (!warned) { warned = true; return part; }
    return { ...part, tone: undefined };
  });
}

export function MetaLine({ parts, size = "meta", as = "span", spoken = false, className, "data-e2e": e2e }: MetaLineProps) {
  const shown = oneWarning(parts.filter(present));
  if (!shown.length) return null;
  const Tag = as;
  return (
    <Tag className={cn("kit-meta m-0 min-w-0", SIZE[size], className)} data-size={size} data-e2e={e2e}>
      {shown.map((part, i) => (
        <Fragment key={isMetaObject(part) && part.key ? part.key : i}>
          <MetaPartView part={part} />
          {/* A dropping part takes the separator BEFORE it (the first part,
              the one after it), so the line never ends or starts on a dot. */}
          {i < shown.length - 1 ? <MetaSep spoken={spoken} mark={isMetaObject(shown[i + 1]) && (shown[i + 1] as MetaPartObject).mark === true} drop={dropOf(shown[i + 1]) ?? (i === 0 ? dropOf(part) : undefined)} /> : null}
        </Fragment>
      ))}
    </Tag>
  );
}
