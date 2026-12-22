// Copied from vitrinka/internal/web/src/kit/core/motion.ts at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// kit/core/motion.ts — the ONE motion door for script (Reader v2 D12,
// vt-2070; Vitrinka for Teams D12). app.css :root declares every duration,
// easing, distance, scale and blur once (the transitions.dev scale and its
// snippet variables); a Web Animations call, a timer that waits on a
// transition and an inline style read them here — never a literal
// (internal/web/motion_tokens_test.go). Token names are typed: the generated
// twin of app.css (motion-tokens.generated.ts, `go run
// ./tools/gen-motion-tokens`) is the closed list, so a misspelt token is a
// compile error. A page reads every token off app.css itself; the twin's
// values stand in only where no stylesheet is (bun test, happy-dom — the
// test preload registers them with `setMotionDefaults`), so no page ships
// the table. core/motion.ts and the named scales below (`duration`,
// `ease`, `distance`, `blur`) are views of the same list, never a second
// copy.
//
// `motionOff()` is the switch every scripted motion consults: the person's
// reduced-motion preference, or press mode (html[data-press]) — press never
// animates. Under it a player resolves at once and paints the rest state;
// nothing fades instead. `play` (the kit's WAAPI helper) snaps the same way
// and returns null.

import type { MotionToken } from "./motion-tokens.generated";

export type { MotionToken };

const VAR_RE = /var\(\s*(--[a-z0-9-]+)\s*\)/g;

// The twin's values where no stylesheet is; null on a page, which reads app.css.
let defaults: Readonly<Record<string, string>> | null = null;

/** Registers the generated twin's values (the test preload does) for a
 *  context with no stylesheet to read the vocabulary from. */
export function setMotionDefaults(root: Readonly<Record<MotionToken, string>>): void {
  defaults = root;
}

/** The token's value as the vocabulary writes it, its var() references
 *  resolved: the registered twin's where one is, else the page's own
 *  :root (app.css, whatever scope a caller's element sits in). */
export function tokenDefault(name: MotionToken): string {
  const root = defaults;
  if (!root) return typeof document === "undefined" || typeof getComputedStyle !== "function" ? "" : getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  let v: string = root[name] ?? "";
  for (let i = 0; i < 8 && v.includes("var("); i++) {
    v = v.replace(VAR_RE, (_, ref: string) => root[ref] ?? "");
  }
  return v.trim();
}

/** The token as the page's stylesheet computes it on `root` (a scope may
 *  override it), else the vocabulary's own value. */
export function token(name: MotionToken, root: Element | null = typeof document === "undefined" ? null : document.documentElement): string {
  if (root && typeof getComputedStyle === "function") {
    const v = getComputedStyle(root).getPropertyValue(name).trim();
    if (v) return v;
  }
  return tokenDefault(name);
}

/** A CSS time in ms: "250ms" and the minifier's ".25s" alike (app.css ships
 *  `--duration-fast:.25s`, and a custom property reads back as written);
 *  fallback when it is not a time. */
export function cssMs(raw: string, fallback: number): number {
  const t = raw.trim();
  const n = Number.parseFloat(t);
  if (!Number.isFinite(n)) return fallback;
  return t.endsWith("ms") ? n : t.endsWith("s") ? n * 1000 : n;
}

/** A CSS time in ms, 0 when it is not one. */
export function toMs(v: string): number {
  return cssMs(v, 0);
}

/** A time token in milliseconds ("250ms" → 250, ".4s" → 400), read on
 *  `root` (the document by default) when the motion plays. A number in
 *  place of the root is a fallback for a value that does not read as a
 *  time; the vocabulary's own value already stands in for a missing
 *  stylesheet. */
export function tokenMs(name: MotionToken, root?: Element | null | number): number {
  if (typeof root === "number") return cssMs(token(name), root);
  return toMs(token(name, root === undefined ? (typeof document === "undefined" ? null : document.documentElement) : root));
}

/** A length or number token as a number ("8px" → 8, "0.97" → 0.97). */
export function tokenNumber(name: MotionToken, root?: Element | null): number {
  const v = parseFloat(token(name, root === undefined ? (typeof document === "undefined" ? null : document.documentElement) : root));
  return Number.isFinite(v) ? v : parseFloat(tokenDefault(name));
}

const ms = (name: MotionToken) => toMs(tokenDefault(name));
// Every page that ships kit motion links app.css (shell.html, shell-mobile.html):
// a page without it would read every token empty — a length 0 here, never NaN.
const px = (name: MotionToken) => parseFloat(tokenDefault(name)) || 0;

/** The scale in ms, as the vocabulary declares it — read when used. */
export const duration = {
  get micro() { return ms("--duration-micro"); },
  get quick() { return ms("--duration-quick"); },
  get fast() { return ms("--duration-fast"); },
  get resize() { return ms("--resize-dur"); },
  get medium() { return ms("--duration-medium"); },
  get slow() { return ms("--duration-slow"); },
  get verySlow() { return ms("--duration-very-slow"); },
};

/** The scale's easings, as the vocabulary declares them; `pop` is the
 *  number pop-in's overshoot. */
export const ease = {
  get smoothOut() { return tokenDefault("--ease-smooth-out"); },
  get pop() { return tokenDefault("--digit-ease"); },
  get inOut() { return tokenDefault("--ease-in-out"); },
};

export const distance = { get base() { return px("--distance-base"); }, get medium() { return px("--distance-medium"); } };
export const blur = { get small() { return px("--blur-small"); }, get medium() { return px("--blur-medium"); } };

/** Whether the person asked the system for reduced motion. */
export function prefersReducedMotion(): boolean {
  return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export const reducedMotion = prefersReducedMotion;

/** Press mode (html[data-press]): the page is a capture, and a capture
 *  never animates. */
export function pressMode(): boolean {
  return typeof document !== "undefined" && document.documentElement.hasAttribute("data-press");
}

/** The one switch: reduced motion or press — every scripted motion lands
 *  its rest state at once. */
export function motionOff(): boolean {
  return reducedMotion() || pressMode();
}

/** A script's scroll: smooth, or at once with motion off (reduced motion
 *  or press) — every `behavior: "smooth"` reads it (P21-M9). */
export function scrollMotion(): ScrollBehavior {
  return motionOff() ? "auto" : "smooth";
}

const played = new WeakMap<Element, Animation>();

/** Plays keyframes on el, or snaps to the last frame with motion off
 *  (reduced motion or press; returns null then). The animation fills forwards and is cancelled by
 *  the next `play` on the same element, so a reversed gesture never
 *  stacks two. */
export function play(el: Element, frames: Keyframe[], opts: { duration: number; easing?: string; delay?: number }): Animation | null {
  // (GenesisTools) Only the animation this helper started: a CSS transition or another script's run stays.
  played.get(el)?.cancel();
  played.delete(el);
  if (motionOff() || typeof el.animate !== "function") {
    const last = frames[frames.length - 1];
    if (last && el instanceof HTMLElement) {
      for (const [k, v] of Object.entries(last)) {
        if (k !== "offset" && k !== "easing" && k !== "composite" && v != null) el.style.setProperty(k.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase()), String(v));
      }
    }
    return null;
  }
  const animation = el.animate(frames, { duration: opts.duration, easing: opts.easing ?? ease.smoothOut, delay: opts.delay ?? 0, fill: "forwards" });
  played.set(el, animation);
  return animation;
}

/** Replays a one-shot CSS class (an animation keyed on it): off, reflow,
 *  on. Returns false where motion is off (the class is not set). */
export function replay(el: Element | null, cls: string): boolean {
  if (!el) return false;
  el.classList.remove(cls);
  if (motionOff()) return false;
  void (el as HTMLElement).offsetWidth;
  el.classList.add(cls);
  return true;
}

const shakeTimers = new WeakMap<Element, number>();

/** transitions.dev error state shake (12): replays `.t-shake` on `el` and
 *  clears it once the four legs (2·A + 2·B) have run. A failed action
 *  shakes what it acted on; motion off, nothing moves (the caller's toast
 *  still speaks). */
export function shake(el: Element | null): void {
  if (!el || !replay(el, "t-shake")) return;
  const total = 2 * tokenMs("--shake-dur-a") + 2 * tokenMs("--shake-dur-b");
  const prior = shakeTimers.get(el);
  if (prior) clearTimeout(prior);
  shakeTimers.set(el, window.setTimeout(() => { el.classList.remove("t-shake"); shakeTimers.delete(el); }, total + tokenMs("--duration-stagger")));
}

/** Shakes every element `selector` matches — how a failure reported away
 *  from the surface (a mutation's onError) reaches what shows the thing. A
 *  match inside another match rides its shake, never doubling it (the
 *  sprint card's flow holds the sprint's cockpit, both `[data-sprint]`). */
export function shakeAll(selector: string): void {
  if (typeof document === "undefined") return;
  // A removed row's fading ghost (row-motion's data-row-ghost) is a last
  // look, never what the failure acted on.
  for (const el of Array.from(document.querySelectorAll(selector))) {
    if (el.closest("[data-row-ghost]")) continue;
    if (!el.parentElement?.closest(selector)) shake(el);
  }
}
