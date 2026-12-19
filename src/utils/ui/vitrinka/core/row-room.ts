// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/core/row-room.ts at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// What row-motion plays only once rows move (DESIGN.md § Motion rule 5): a
// removed row's ghost and the room a moving row paints in. Loaded beside
// the PM first paint, never in it: the first paint has no byte to spare
// (TestPMInitialPayloadWithinBudget), and until this module lands every
// commit lands still. Every clip plays on the slide's clock
// (--row-move-dur · --resize-ease) and is released as it lands; clip-path
// makes no scroll container, so a sticky head keeps its scroller.
import { token, tokenMs, tokenNumber } from "./motion";
import { GHOST, type Spot } from "./row-motion";

/** A removed row's last look, laid where it stood and faded out on
 *  --row-out-dur while the rows under it close up (rule 11: the frequent
 *  path ends within --duration-fast): never read, never pressed, never an
 *  id twin. */
export function ghost(host: HTMLElement, row: Element, at: Spot): void {
  const g = row.cloneNode(true) as HTMLElement;
  g.setAttribute(GHOST, "");
  g.setAttribute("aria-hidden", "true");
  g.setAttribute("inert", "");
  g.removeAttribute("id");
  for (const n of g.querySelectorAll("[id]")) n.removeAttribute("id");
  Object.assign(g.style, { position: "absolute", top: `${at.top}px`, left: `${at.left}px`, width: `${at.width}px`, height: `${at.height}px`, margin: "0", pointerEvents: "none" });
  host.appendChild(g);
  const a = typeof g.animate === "function" ? g.animate([{ opacity: 1 }, { opacity: 0 }], { duration: tokenMs("--row-out-dur"), easing: token("--ease-smooth-out"), fill: "forwards" }) : null;
  if (a) a.addEventListener("finish", () => g.remove());
  else g.remove();
}

type Run = (el: Element, frames: Keyframe[], duration: number, easing: string) => unknown;

/** Called right after row-motion's FLIP of the `kept` rows. A kept row that
 *  grew (a lane opening from its rail, the lanes beside one folding) is
 *  revealed from its old box: drawn at its new size from the first frame, it
 *  painted over the row the FLIP still held where it stood, and its track
 *  never tweens (record design A7). Each of the `added` rows rises inside
 *  the room the kept rows around it open, never over a row still sliding
 *  out of its way. `was` / `is`: the boxes at the last commit and now;
 *  `shift`: the host's own move on the screen since; `arrives`: a row whose
 *  rise is its own. */
export function clipRows(rows: readonly Element[], kept: readonly Element[], added: readonly Element[], was: ReadonlyMap<Element, Spot>, is: ReadonlyMap<Element, Spot>, shift: number, stop: (el: Element) => void, run: Run, arrives: (el: Element) => boolean): void {
  const move = tokenMs("--row-move-dur");
  const ease = token("--resize-ease");
  // Where each kept row paints in the slide's first frame (its FLIP's
  // offset, its old size when it grew): the room the arrivals are given.
  const first = new Map<Element, Spot>();
  for (const r of kept) {
    const a = was.get(r), b = is.get(r);
    if (!a || !b) continue;
    const dx = a.left - b.left;
    const dy = a.top === b.top ? 0 : a.top - b.top + shift;
    const dw = Math.max(0, b.width - a.width), dh = Math.max(0, b.height - a.height);
    first.set(r, { top: b.top + dy, left: b.left + dx, width: b.width - dw, height: b.height - dh });
    const grew = dw >= 1 || dh >= 1;
    if (!grew && a.width - b.width < 1 && a.height - b.height < 1) continue;
    // row-motion stopped a row it moved; one that only changed size stops
    // here, so a clip an earlier growth left running never cuts the box it
    // shrank back to (a lane narrowing as its neighbour unfolds mid-reveal).
    if (Math.abs(dy) < 1 && Math.abs(dx) < 1) stop(r);
    if (grew) run(r, [{ clipPath: `inset(0 ${dw}px ${dh}px 0)` }, { clipPath: "inset(0)" }], move, ease);
  }
  const keptBy = (r: Element, step: 1 | -1) => {
    for (let i = rows.indexOf(r) + step; i >= 0 && i < rows.length; i += step) if (first.has(rows[i]!)) return rows[i]!;
    return null;
  };
  const rise = tokenNumber("--distance-base");
  for (const r of added) {
    const box = is.get(r);
    if (!box || arrives(r)) continue;
    const lead = keptBy(r, -1), next = keptBy(r, 1);
    const side = is.get(lead ?? next ?? r)!;
    const across = Math.abs(side.top - box.top) < 1 && Math.abs(side.left - box.left) >= 1;
    const [start, size] = across ? [box.left, box.width] : [box.top, box.height];
    const head = (n: Element): [number, number] => {
      const a = first.get(n)!, b = is.get(n)!;
      return across ? [a.left + a.width, b.left + b.width] : [a.top + a.height, b.top + b.height];
    };
    const foot = (n: Element): [number, number] => {
      const a = first.get(n)!, b = is.get(n)!;
      return across ? [a.left, b.left] : [a.top, b.top];
    };
    run(r, roomFrames(start, start + size, lead ? head(lead) : [start, start], next ? foot(next) : [start, start + size], across, rise), move, ease);
  }
}

/** The keyframes of an arriving row's room (DESIGN.md § Motion rule 5): it
 *  spans [start, end) on its list's axis; the kept row before it ends at
 *  `head` and the one after it starts at `foot`, each [first frame, landed]
 *  on the slide's eased progress; the row paints only between them, so it
 *  never draws over a row still sliding out of its way (a run of arrivals
 *  opens one after another as the edge passes each). No kept row after it:
 *  `foot` is [start, end], the row opens inside its own box. `rise`: the px
 *  its own rise (--distance-base on --row-in-dur, the slide's clock) still
 *  carries it down, cut off its foot too. Each inset is a clamped line in
 *  the eased progress, so its breaks are keyframes and the browser's
 *  interpolation between them is exact. */
export function roomFrames(start: number, end: number, head: readonly [number, number], foot: readonly [number, number], across: boolean, rise: number): Keyframe[] {
  const size = end - start;
  const lift = across ? 0 : rise;
  // The inset before the head's edge and the one past the foot's, each
  // a + b·e on the row's own box (its rise carries that box down).
  const lines: Array<readonly [number, number]> = [
    [head[0] - start - lift, head[1] - head[0] + lift],
    [end + lift - foot[0], foot[0] - foot[1] - lift],
  ];
  const marks = new Set([0, 1]);
  for (const [a, b] of lines) for (const v of [0, size]) if (b) { const e = (v - a) / b; if (e > 0 && e < 1) marks.add(e); }
  const inset = ([a, b]: readonly [number, number], e: number) => Math.round(Math.min(size, Math.max(0, a + b * e)) * 100) / 100;
  return [...marks].sort((x, y) => x - y).map((o) => {
    const s = inset(lines[0]!, o), f = inset(lines[1]!, o);
    const drop = Math.round(rise * (1 - o) * 100) / 100;
    return { offset: o, clipPath: across ? `inset(0 ${f}px ${drop}px ${s}px)` : `inset(${s}px 0 ${f}px 0)` };
  });
}
