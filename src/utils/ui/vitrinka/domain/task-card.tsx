// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/domain/task-card.tsx at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// TaskCard (PM page grammar § 13b; polish loop 2, P47): a task on Work ›
// Board is an OBJECT ON THE GROUND, the board canvas's register (ref 01):
// an <article> on L2 --surface with a 1px --hairline-2 ring (inset, as
// .kit-panel), --r-panel, 12px padding; no shadow at rest — --shadow-card
// only on the lifted card (elevation means it floats). The face reads top
// to bottom like the canvas doc card:
//   1. the micro-line: the 16px type glyph · the key in --t-id --text-2 ·
//      the quiet PriorityMark (Urgent and High, worded; nothing below —
//      a lone Medium glyph after the key read as noise, polish loop 3 P123);
//   2. the title, --t-ui 500 in body ink, two lines at most;
//   3. the foot: the caller's tags (TaskLabel: caption mono, no box), the
//      points in --t-id (no pill), the due day, the PR while in review —
//      and who at its end (a 20px avatar).
// Polish loop 4 (K4-13, P123, P141): the foot is TYPED and ONE line —
// `tags` at its left, clipped whole-or-gone (the task row's tags rule),
// then `cells`, a right cluster 8px apart that never wraps (the PR mark,
// the points in the Key face, the due day as a kit Age), then who. Record
// design K4 (amends K4-13's "height follows the title alone"): a card is as
// tall as what it says — the foot stands only while `tags`, `cells`,
// `facts` or `who` holds something, so a caller passes `tags` only when
// the task has labels (an element is never null). The micro-line prints the
// priority glyph alone and words it only for Urgent (a column always
// words it).
// Selected (the task open beside the board) is L3; the keyboard cursor
// (`focused`) the hover wash plus a 1px ring in the real --text-3 (the card
// never re-points the faint ink, P124); `lifted` the drag
// overlay; `ghost` the slot left behind while it rides. Root props (role,
// tabIndex, aria-label, a sortable's listeners, style, data-*) pass
// through; `cardRef` takes the sortable's node. The PM board keeps its own
// drag engine and paints this face; the kit Kanban paints it in the
// gallery, so the face has one painter.
//
// Polish loop 6 (K6-15, P245; amends § 13b's "no shadow at rest"): THE
// CANVAS CARD'S FACE, not a neutralised one — --r-card and the one soft
// shadow (--shadow-card) at rest, as the board's cards (ref 01): the objects
// that move are the ones that float; `lifted` keeps its raise. The foot's
// right cluster is ONE MetaLine of glyph-led `facts` — the PR glyph and
// "#412", "5 pt", the calendar and the due day as a kit Age (a tone only
// when late) — the faint " · " between them, who last ("#412 5 pt Nov 6"
// read as one string, 04/047); `cells` still renders, through that line.
//
// Polish loop 7 (K7-8, P286): THE FOOT READS APART AND ON ONE LINE — every
// fact is an inline part of the ONE MetaLine (never an inline-flex box that
// rides off the baseline: "2 pt" sat 2px under "Nov 6", 04/047); a fact
// that is a count or a date is `mono` (--t-id), the PR glyph and the
// calendar centre on the x-height before their words, the avatar last.
import type { HTMLAttributes, ReactNode, Ref } from "react";
import { cn } from "../core/cn";
import { MetaLine, type MetaPart } from "../atoms/meta-line";
import { PriorityMark } from "./priority-mark";
import type { PriorityKey } from "./task";

/** One fact of the card's foot: a 12px glyph lead and its words. */
export interface TaskCardFact {
  lead?: ReactNode;
  children: ReactNode;
  /** muted: the faint ink · late: the bug hue (a due day gone by, blocked), as Age late. */
  tone?: "muted" | "late";
  /** A count or a date (#412, 5 pt, Nov 6): --t-id (K7-8). */
  mono?: boolean;
}

export interface TaskCardProps extends Omit<HTMLAttributes<HTMLElement>, "title"> {
  /** The caller's 16px type glyph. */
  glyph?: ReactNode;
  taskKey: string;
  title: ReactNode;
  priority?: PriorityKey;
  /** The foot's left: TaskLabels on ONE line, clipped whole-or-gone. */
  tags?: ReactNode;
  /** The foot's right cluster, 8px apart, nowrap (the PR mark, the points,
   *  the due Age), before `who`. Renders through the facts' MetaLine. */
  cells?: ReactNode;
  /** The foot's right cluster as ONE MetaLine of glyph-led parts (K6-15),
   *  `who` last. */
  facts?: readonly TaskCardFact[];
  /** The 20px avatar at the foot's end. */
  who?: ReactNode;
  selected?: boolean;
  /** The keyboard cursor ONLY (the --text-3 ring): never a pointer drop or
   *  an arrival. */
  focused?: boolean;
  /** The drag overlay: --shadow-card. */
  lifted?: boolean;
  /** The slot left behind while the card rides the overlay. */
  ghost?: boolean;
  /** The sortable's node. */
  cardRef?: Ref<HTMLElement>;
}

export function TaskCard({ glyph, taskKey, title, priority, tags, cells, facts, who, selected, focused, lifted, ghost, cardRef, className, ...root }: TaskCardProps) {
  const typed = tags != null || cells != null || !!facts?.length;
  const parts: MetaPart[] = [
    ...(facts ?? []).map((f, i): MetaPart => ({
      key: `fact-${i}`,
      // An inline part on the line's baseline (K7-8): its glyph centred on
      // the x-height, its words mono where they count or date.
      text: (
        <span className={cn("kit-card-fact", f.mono && "[font:var(--t-id)]", f.tone === "late" ? "text-[var(--color-type-bug)]" : f.tone === "muted" ? "text-faint" : "text-vk-muted-foreground")}>
          {f.lead ? <span aria-hidden="true" className="kit-card-fact-lead -my-1 me-1 inline-flex align-middle [&_svg]:size-3">{f.lead}</span> : null}{f.children}
        </span>
      ),
    })),
    ...(cells != null ? [{ key: "cells", text: <span className="[font:var(--t-id)] [&>*+*]:ms-2">{cells}</span> } as MetaPart] : []),
  ];
  return (
    <article
      ref={cardRef as Ref<HTMLElement>}
      // The face region (DESIGN.md § Regions): the census reads a card's
      // words against the card, never the lane it stands in.
      data-surface="face"
      data-region="face"
      {...root}
      className={cn("kit-card relative flex min-w-0 flex-col gap-2 rounded-[var(--r-card)] p-3", className)}
      data-selected={selected || undefined}
      data-focused={focused || undefined}
      data-lifted={lifted || undefined}
      data-ghost={ghost || undefined}
    >
      <div className="kit-card-micro flex min-w-0 items-center gap-2">
        {glyph ? <span aria-hidden="true" className="flex size-4 shrink-0 items-center justify-center [&_svg]:size-4">{glyph}</span> : null}
        <span className="kit-card-key min-w-0 truncate [font:var(--t-id)] text-vk-muted-foreground">{taskKey}</span>
        {/* Polish loop 8 (K8-22, § L8 § 13b; P336): the micro-line SPELLS
            Urgent and High — the rows' quiet mark worded, on the 16px box
            (High read as an unlabelled 12px glyph, 04/047); Medium and Low
            stay quiet. */}
        {priority ? <PriorityMark priority={priority} quiet show="both" size={16} className="[font:var(--t-caption)]" /> : null}
      </div>
      <div className="kit-card-title line-clamp-2 min-w-0 [overflow-wrap:anywhere] [font:var(--t-ui)] font-medium text-vk-foreground">{title}</div>
      {typed ? (
        <div className="kit-card-foot flex min-h-5 min-w-0 items-center gap-2">
          <div className="kit-card-tags">{tags}</div>
          {parts.length ? <MetaLine parts={parts} size="caption" className="kit-card-cells shrink-0 whitespace-nowrap text-faint" /> : null}
          {who ? <span className="flex shrink-0 items-center">{who}</span> : null}
        </div>
      ) : who ? (
        <div className="kit-card-foot flex min-h-5 min-w-0 items-center gap-2">
          <span className="ml-auto flex shrink-0 items-center">{who}</span>
        </div>
      ) : null}
    </article>
  );
}
