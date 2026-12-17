// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/layout/section.tsx at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// Section / SectionHead (DESIGN.md § Sections and groups, § Vertical rhythm):
// the ONE category head and its body, on the ground — never a box.
//
// - The head is the kicker voice (--t-kicker caps in --text-3; the title is
//   written in sentence case and uppercased by CSS, so accessible names stay
//   sentence case), on the region's edge, tickless always; its count rides
//   the line as " · N" in the same voice (Count voice="kicker"); an optional
//   caption note (truncated, or with `wholeNote` never cut: short of room
//   it takes its own line under the head); at most ONE quiet verb at the line's end. All of it stands
//   in the line's 16px.
// - `lead`: the 20 lead box (a state dot centred in 16, a type glyph,
//   left-aligned) on the edge, the words at --x-lead (20 + 8 = 28), the rows'
//   key x.
// - `level="section"` (an h2): 8 to its first row, 32 between sections.
//   `level="group"` (an h3; a state, a type, a relation kind): 4 to its
//   rows, 24 between groups and 24 under its section's head (app.css).
//   Inside a drawer or a modal record host (its title is the h2) both step
//   down one level: a section is an h3, a group an h4; on the record's page
//   (its title the h1) they stay h2 · h3 (kit/core/heading HeadingDepth).
// - A foldable head (`open` / `onToggle`) is its own fold button, its 16
//   chevron hung in the gutter so the words stay on the edge; its body and
//   foot unfold through the kit FoldBody (transitions.dev 21).
// - `empty` prints ONE QuietLine where no rows are; with neither rows nor
//   `empty` there is no body. When the last row leaves by a change (never on
//   first paint, never while `ready` is false) the line rises in on the
//   texts-reveal stagger (18, `useBecameEmpty`). `foot` takes a SeeAll or a
//   ListMoreButton.
// - The section element takes a ref and the DOM props a drop zone needs
//   (onDragOver / onDragLeave / onDrop, aria-busy, aria-label).
//   `head` replaces the kicker line with a Summary (pass its heading's id as
//   `headId`).
// - The region is labelled by the TITLE alone ("Workflow" stays "Workflow"
//   when a count follows), its heading by the whole line ("Ready for retest
//   · 5").
//
// SectionHead is the kicker line alone, for a container the caller owns (a
// list's group row, a table's group row).
import { Children, forwardRef, useContext, useId, type ForwardedRef, type HTMLAttributes, type ReactNode } from "react";
import { cn } from "../core/cn";
import { QUIET_VERB } from "../core/control-variants";
import { InSection, useGroupHeading, useHeadingDepth } from "../core/heading";
import { ArrowRight } from "../atoms/icons";
import { Count } from "../atoms/count";
import { FoldChevron } from "../atoms/fold-chevron";
import { KICKER_FACE } from "../atoms/text";
import { QuietLine, useBecameEmpty } from "./empty-state";
import { FoldBody } from "./fold";

export type SectionLevel = "section" | "group";

export interface SectionHeadProps {
  /** Sentence case; CSS uppercases it. */
  title: ReactNode;
  /** " · N" in the kicker's own voice (Count). */
  count?: number | string;
  /** section (an h2) · group (an h3). */
  level?: SectionLevel;
  /** The heading element (section: h2, group: h3 by default). */
  as?: "h2" | "h3" | "h4" | "div";
  /** The 20 lead box before the words (a StateDot, a type glyph): the words
   *  at --x-lead. */
  lead?: ReactNode;
  /** At most ONE quiet verb at the line's end, inside its 16px. */
  action?: ReactNode;
  /** --t-caption after the count. */
  note?: ReactNode;
  /** The note is never cut: where the line has no room for it whole it
   *  takes its own line under the head and wraps there (vt-2739: a phone
   *  ellipsised a note that carries a notice). Default: it truncates. */
  wholeNote?: boolean;
  /** The TITLE's id (a container labels itself by the title alone). */
  id?: string;
  /** A foldable head: the line is the fold's button (aria-expanded), its
   *  chevron hung in the gutter. */
  open?: boolean;
  onToggle?: () => void;
  /** The fold button's name, where the title's words are not it. */
  toggleLabel?: string;
  className?: string;
  "data-e2e"?: string;
}

const levelOf = (level: SectionHeadProps["level"]): SectionLevel => (level === "group" ? "group" : "section");
const HEADINGS = ["h2", "h3", "h4"] as const;

/** The kicker line alone: the ONE section head face, for a container the
 *  caller owns. */
export function SectionHead({ title, count, level: asked = "section", as, lead, action, note, wholeNote, id, open, onToggle, toggleLabel, className, "data-e2e": e2e }: SectionHeadProps) {
  const level = levelOf(asked);
  // Under the host's own title (a record's h2: HeadingDepth 1) a section is
  // an h3 (C1.2); a group heads one level under the sections only inside a
  // headed Section, on their level outside one (P21-G7); `as` still wins.
  const depth = useHeadingDepth();
  const group = useGroupHeading();
  const Heading = as ?? (level === "group" ? group : HEADINGS[Math.min(2, depth)] ?? "h4");
  const leadBox = lead ? (
    <span aria-hidden="true" className="kit-section-lead flex h-4 w-[var(--row-col-type)] shrink-0 items-center">
      <span className="flex h-4 min-w-4 items-center justify-center [&_svg]:size-4">{lead}</span>
    </span>
  ) : null;
  const words = (
    <span className="min-w-0 truncate" title={typeof title === "string" ? (count !== undefined && count !== "" ? `${title} · ${count}` : title) : undefined}>
      <span id={id}>{title}</span>
      {count !== undefined && count !== "" ? <Count n={count} voice="kicker" /> : null}
    </span>
  );
  return (
    <div className={cn("kit-section-head flex min-w-0 items-center", wholeNote && note ? "min-h-4 flex-wrap gap-x-3 gap-y-1" : "h-4 gap-3", className)} data-level={level} data-e2e={e2e}>
      <Heading className={cn("m-0 flex min-w-0 items-center gap-2", KICKER_FACE)}>
        {onToggle ? (
          // The line is the fold's button: its chevron hung in the gutter
          // (16 + 8 left of the edge), the words on the edge.
          <button type="button" aria-expanded={!!open} aria-label={toggleLabel} onClick={onToggle}
            className={cn(QUIET_VERB, "kit-section-fold -ml-6 min-w-0 gap-2 [font:inherit] tracking-[inherit] text-inherit")}>
            <FoldChevron open={!!open} />
            {leadBox}
            {words}
          </button>
        ) : (
          <>
            {leadBox}
            {words}
          </>
        )}
      </Heading>
      {/* The note takes only the room the head leaves (a zero basis): the
          head's own words clip only once the note has none left. */}
      {/* A MetaLine handed to the note reads the note's caption (RG9). */}
      {/* A whole note keeps its words' width as its basis: short of room
          it wraps onto its own line under the head, never cut. */}
      {note ? <span className={cn("min-w-0 [font:var(--t-caption)] text-faint [&_.kit-meta]:[font:inherit]", wholeNote ? "flex-[1_1_auto]" : "flex-1 truncate")}>{note}</span> : null}
      {action ? <span className="kit-section-action ml-auto flex h-4 shrink-0 items-center overflow-visible [font:var(--t-meta)] text-vk-muted-foreground">{action}</span> : null}
    </div>
  );
}

/** The section element's own DOM props (a drop zone, a busy region). */
type SectionDom = Pick<HTMLAttributes<HTMLElement>, "onDragEnter" | "onDragOver" | "onDragLeave" | "onDrop" | "aria-busy" | "aria-label">;

export interface SectionProps extends SectionDom {
  /** Sentence case; CSS uppercases it. Optional only beside a custom `head`. */
  title?: ReactNode;
  /** " · N" in the kicker's own voice. */
  count?: number | string;
  /** section (an h2): 8 to its rows, 32 apart · group (an h3): 4 to its rows,
   *  24 apart; one level lower inside a record host. */
  level?: SectionLevel;
  /** Overrides the level's heading element. */
  as?: "h2" | "h3" | "h4";
  /** The 20 lead box before the title (a StateDot, a type glyph). */
  lead?: ReactNode;
  /** At most ONE quiet verb at the kicker line's end. */
  action?: ReactNode;
  /** --t-caption after the count. */
  note?: ReactNode;
  /** The note is never cut: short of room it takes its own line (SectionHead). */
  wholeNote?: boolean;
  /** Replaces the kicker line (a Summary); pass its heading's id as headId. */
  head?: ReactNode;
  headId?: string;
  /** A foldable section: its head is the fold's button; folded (open ===
   *  false) the body and foot fold away through FoldBody. `open` alone: a
   *  `head` that owns its fold (a Summary's end chevron) — the body and
   *  foot still fold. */
  open?: boolean;
  onToggle?: () => void;
  /** The fold's body contains task rows that should show immediately. */
  stillBody?: boolean;
  /** Shown as a QuietLine when there are no children. */
  empty?: ReactNode;
  /** The rows have loaded (default true): only then does the last row
   *  leaving make the `empty` line arrive. */
  ready?: boolean;
  /** A SeeAll or a ListMoreButton under the rows. */
  foot?: ReactNode;
  id?: string;
  className?: string;
  "data-e2e"?: string;
  children?: ReactNode;
}

export const Section = forwardRef(function Section(
  { title, count, level: asked = "section", as, lead, action, note, wholeNote, head, headId, open, onToggle, stillBody, empty, ready = true, foot, id, className, "data-e2e": e2e, children, ...dom }: SectionProps,
  ref: ForwardedRef<HTMLElement>,
) {
  const own = useId();
  const parent = useContext(InSection);
  const titleId = `${own}-title`;
  const level = levelOf(asked);
  // A head that owns its fold (a Summary's end chevron) passes `open` alone:
  // the body and foot still fold through FoldBody (RM1, the Backlog).
  const foldable = !!onToggle || open !== undefined;
  const rows = Children.toArray(children).length > 0;
  // The last row left by a change: the empty line rises in (M4).
  const arrive = useBecameEmpty(!rows, ready);
  // No title and no head: the first child is the head (a Summary), so no
  // kicker line stands over it.
  const titled = title !== undefined && title !== null && title !== "" && title !== false;
  const kicker = head ?? (titled ? <SectionHead title={title} count={count} level={level} as={as} lead={lead} action={action} note={note} wholeNote={wholeNote} id={titleId} open={open} onToggle={onToggle} /> : null);
  const content = rows || empty || foot ? (
    <>
      {rows || empty ? (
        <div className={cn("kit-section-body min-w-0", kicker && (level === "group" ? "mt-1" : "mt-2"))}>
          {rows ? children : <QuietLine arrive={arrive}>{empty}</QuietLine>}
        </div>
      ) : null}
      {foot ? <div className="kit-section-foot mt-2 flex min-w-0 items-center">{foot}</div> : null}
    </>
  ) : null;
  const label = dom["aria-label"] ? undefined : head || !titled ? headId : titleId;
  return (
    <section ref={ref} id={id} aria-labelledby={label} {...dom} className={cn("kit-section min-w-0", className)} data-level={level} data-e2e={e2e}>
      {kicker}
      {/* A headed section's body: its group heads step one level under it. */}
      <InSection.Provider value={kicker !== null || parent}>
        {foldable ? <FoldBody open={open !== false} still={stillBody}>{content}</FoldBody> : content}
      </InSection.Provider>
    </section>
  );
});

export interface SeeAllProps {
  href?: string;
  onClick?: () => void;
  children: ReactNode;
  "data-e2e"?: string;
}

/** The way to the whole list under a section: a quiet sentence-case link
 *  with → (the quiet verb's face), a button where it opens in place. On a
 *  kicker line it keeps the line's 16px (app.css drops its min-height). */
export function SeeAll({ href, onClick, children, "data-e2e": e2e }: SeeAllProps) {
  const face = cn(QUIET_VERB, "kit-see-all min-h-[var(--row-table)]");
  const inner = <>{children}<ArrowRight size={12} aria-hidden="true" /></>;
  return href ? (
    <a href={href} className={face} onClick={onClick ? (e) => { if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey) return; e.preventDefault(); onClick(); } : undefined} data-e2e={e2e}>{inner}</a>
  ) : (
    <button type="button" className={cn(face, "cursor-pointer")} onClick={onClick} data-e2e={e2e}>{inner}</button>
  );
}
