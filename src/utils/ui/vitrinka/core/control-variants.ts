// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/core/control-variants.ts at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
import { FOCUS_RING } from "./focus";

export type ButtonVariant = "default" | "primary" | "ghost" | "quiet" | "accent" | "icon" | "unstyled";
export type ButtonTone = "default" | "danger";
export type ButtonSize = "default" | "sm";
export type TextControlVariant = "default" | "rule" | "unstyled" | "line" | "bare" | "prose";

export interface ButtonStyleOptions {
  variant?: ButtonVariant;
  tone?: ButtonTone;
  size?: ButtonSize;
  mono?: boolean;
  className?: string;
}

type ClassValue = string | false | null | undefined;

export function classes(...values: ClassValue[]): string {
  return values.filter((value): value is string => typeof value === "string" && value.length > 0).join(" ");
}

const variantClass: Record<ButtonVariant, string> = {
  default: "btn",
  primary: "btn btn-primary",
  ghost: "btn btn-ghost",
  quiet: "btn-quiet",
  accent: "btn-accent",
  icon: "btn-icon",
  unstyled: "",
};

export function buttonClassName({
  variant = "default",
  tone = "default",
  size = "default",
  mono = false,
  className,
}: ButtonStyleOptions = {}): string {
  return classes(
    variantClass[variant],
    tone === "danger" && "btn-danger",
    size === "sm" && "btn-sm",
    mono && "btn-mono",
    className,
  );
}

// The kit's own text faces (polish loop 3, K3-4/K3-13; PM page grammar
// § 13, § 18), beside the legacy settings faces above:
// - line: a form field's ONE underline — --hairline-2 at rest, the faint
//   ink on hover, the accent on focus; an invalid field keeps it (the
//   error colours the Field's hint only).
// - bare: a Composer's field — no box, transparent, --t-ui, no resize,
//   growing with its content up to a cap (field-sizing, a JS fallback in
//   the Textarea).
// - prose: a description typed in the face it is read in — the prose
//   font on a 24px line (`.kit-ta-prose`, app.css), the underline only on
//   hover and focus, growing then scrolling with the edge fade.
const LINE_FACE =
  "kit-line box-border h-[var(--ctl-h)] w-full min-w-0 border-0 border-b border-solid border-hairline-2 bg-transparent px-0 [font:var(--t-ui)] text-vk-foreground outline-none placeholder:text-faint hover:border-faint focus:border-vk-accent disabled:opacity-50 transition-colors duration-[var(--duration-quick)] motion-reduce:transition-none";
// The line at the band's size (shell polish 2026-11-11, DESIGN.md § Component
// map "form parts"): a typed value is a line, never a box — `size` sm is
// --ctl-h-sm in the meta role (settings, bands), md the line above.
const LINE_FACE_SM =
  "kit-line box-border h-[var(--ctl-h-sm)] w-full min-w-0 border-0 border-b border-solid border-hairline-2 bg-transparent px-0 [font:var(--t-meta)] text-vk-foreground outline-none placeholder:text-faint hover:border-faint focus:border-vk-accent disabled:opacity-50 transition-colors duration-[var(--duration-quick)] motion-reduce:transition-none";
/** The line face at a size: sm (--ctl-h-sm, meta) or md (--ctl-h, body). */
export function lineFace(size: "sm" | "md" = "md"): string {
  return size === "sm" ? LINE_FACE_SM : LINE_FACE;
}
const BARE_FACE =
  "kit-ta-bare block w-full min-w-0 resize-none border-0 bg-transparent p-0 [font:var(--t-ui)] text-vk-foreground outline-none placeholder:text-faint [field-sizing:content] max-h-[40vh] overflow-y-auto";
const PROSE_FACE =
  "kit-ta-prose kit-edge-fade block w-full min-w-0 resize-none border-0 border-b border-solid border-transparent bg-transparent px-0 py-1 text-vk-foreground outline-none placeholder:text-faint hover:border-faint focus:border-vk-accent [field-sizing:content] overflow-y-auto transition-colors duration-[var(--duration-quick)] motion-reduce:transition-none";

const textControlClass: Record<TextControlVariant, string> = {
  // the settings box reads the meta role (its 13/20), never the UA's
  // monospace a bare <textarea> would otherwise print in
  default: "sd-in [font:var(--t-meta)]",
  rule: "sd-rule-in",
  unstyled: "",
  line: LINE_FACE,
  bare: BARE_FACE,
  prose: PROSE_FACE,
};

export function textControlClassName(
  variant: TextControlVariant = "default",
  className?: string,
): string {
  return classes(textControlClass[variant], className);
}

// ── The kit Button's faces (polish loop 2, P45; DESIGN.md § Component map) ──
// The kit Button and IconButton read their classes here, beside the legacy
// `.btn` faces' buttonClassName above (which keeps painting the board
// engine and the server templates). One primary per surface on the ONE
// primary fill (--btn-primary-fill, style.css :root, the accent);
// secondaries bordered on L3; ghosts for toolbars and every IconButton;
// danger only where a confirm follows. Every control's word is the meta
// register at 500 (DESIGN.md § Type roles: buttons, chips, facets, the
// toolbar), so a button and the band beside it read as one line. Heights
// are the control tokens, so density tightens them without a prop.

/** `quiet` is deprecated (unify): an inline worded verb is `TextAction`
 *  (kit/atoms/text-action), and the variant paints its face. */
export type KitButtonVariant = "primary" | "secondary" | "ghost" | "quiet" | "danger";
export type KitButtonSize = "sm" | "md" | "lg";


// Plain strings, no tailwind-merge: the vanilla ui/dom primitives import
// this module too, and the kit Button merges a caller's classes itself.
// A pointer press is the ONE press (DESIGN.md § Motion): `scale` to
// --scale-small on --duration-quick, no translate — Tailwind's scale-*
// writes the individual `scale` property, so it is the one listed.
// A control revealed on hover (a group's +, a pin) fades its opacity on
// the same --duration-quick (P25-M4).
const KIT_BUTTON_BASE =
  "inline-flex shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-[var(--r-ctl)] select-none " +
  "transition-[background-color,border-color,color,opacity,scale] duration-[var(--duration-quick)] ease-[var(--ease-smooth-out)] " +
  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-vk-accent " +
  "active:scale-[var(--scale-small)] disabled:pointer-events-none disabled:opacity-45 motion-reduce:transition-none motion-reduce:active:scale-100 " +
  "[&_svg]:size-4 [&_svg]:shrink-0";

// A worded control is meta 500 (the weight utilities win over the role's
// font shorthand, DESIGN.md § Type roles).
const KIT_BUTTON_VARIANT: Record<Exclude<KitButtonVariant, "quiet">, string> = {
  // The ONE primary fill: every primary reads --btn-primary-fill, so the
  // bar's New, a kit primary and .btn-primary can never wear two reds.
  // Disabled, a primary is the NEUTRAL face (L3, the faint ink, polish loop
  // 3 P51), never a dimmed red that reads as a third accent.
  primary: "[font:var(--t-meta)] font-medium border-0 bg-[var(--btn-primary-fill,var(--vk-accent))] text-vk-on-accent hover:brightness-110 disabled:bg-surface-2 disabled:text-faint disabled:opacity-100",
  secondary: "[font:var(--t-meta)] font-medium border border-hairline-2 bg-surface-2 text-vk-foreground hover:border-faint",
  // The IconButton's face too: rest in the predicate ink, hover the wash
  // and body ink (shell polish § 1.1: a hover is never a fill).
  ghost: "[font:var(--t-meta)] font-medium border-0 bg-transparent text-vk-muted-foreground hover:bg-[color-mix(in_srgb,var(--text)_4%,transparent)] hover:text-vk-foreground",
  danger: "[font:var(--t-meta)] font-medium border border-hairline-2 bg-surface-2 text-[var(--color-type-bug)] hover:border-[var(--color-type-bug)]",
};

const KIT_BUTTON_SIZE: Record<KitButtonSize, string> = {
  sm: "h-[var(--ctl-h-sm)] px-2.5",
  md: "h-[var(--ctl-h)] px-3",
  lg: "h-[var(--ctl-h-lg)] px-4",
};

/** The kit Button's classes: a variant on a size (secondary md by default).
 *  The deprecated `quiet` is the quiet verb's face (`QUIET_VERB`, no box,
 *  no size) — the one `TextAction` paints. */
export function kitButtonClass({ variant = "secondary", size = "md", className }: { variant?: KitButtonVariant | null; size?: KitButtonSize | null; className?: string } = {}): string {
  const v = variant ?? "secondary";
  if (v === "quiet") return classes(QUIET_VERB, className);
  return classes(KIT_BUTTON_BASE, KIT_BUTTON_VARIANT[v], KIT_BUTTON_SIZE[size ?? "md"], className);
}

/** The ONE quiet worded action face (DESIGN.md § Where actions live):
 *  TextAction, ListMoreButton, the deprecated Button `quiet` and every
 *  inline verb a kit block draws — sentence case in the meta role
 *  (--t-meta), the predicate ink at rest and body ink on hover or while
 *  pressed, never mono caps, never under 11px, never an accent hover (a
 *  caller's `text-vk-accent` marks its one go-verb). A bare button: no box, no
 *  padding; on a finger it is at least 44px wide. Its ink fades on
 *  --duration-quick like every kit control's (DESIGN.md § Motion), still
 *  under reduced motion (and press mode zeroes it globally). */
export const QUIET_VERB =
  "inline-flex cursor-pointer appearance-none items-center gap-1 rounded-[var(--r-check)] border-0 bg-transparent p-0 text-left no-underline " +
  "[font:var(--t-meta)] normal-case tracking-normal text-vk-muted-foreground hover:text-vk-foreground aria-pressed:text-vk-foreground " +
  "transition-colors duration-[var(--duration-quick)] ease-[var(--ease-smooth-out)] motion-reduce:transition-none " +
  `disabled:cursor-default disabled:opacity-50 pointer-coarse:min-w-11 ${FOCUS_RING}`;

// The quiet field (PM page grammar § 7; polish loop 2, P98; DESIGN.md
// § Component map, Input `quiet`): an editable value inside a property
// row. No box and nothing at rest — the row's own hairline is the rule — a
// faint underline on hover and the accent on focus, at the property row's
// height, in the value's role. It replaces every page-local quiet input.
// Polish loop 6 (K6-12, P199): the quiet fields share ONE underline
// grammar — the row's hairline (or none) at rest, the faint ink on hover,
// the accent on focus — written once in app.css over `.kit-quiet-field`,
// `.kit-line` and `.kit-ta-prose`. Here, not in kit/atoms/input, so the
// kit Input and ui/dom input() paint the same string.
export const QUIET_FIELD =
  "kit-quiet-field box-border h-[var(--row-prop)] w-full min-w-0 border-0 border-b border-solid border-transparent bg-transparent px-0 [font:var(--t-ui)] text-vk-foreground outline-none placeholder:text-faint hover:border-hairline-2 focus:border-vk-accent disabled:opacity-50 transition-colors duration-[var(--duration-quick)] motion-reduce:transition-none";

/** The kicker's voice (DESIGN.md § Type roles, kicker): mono 11px caps,
 *  letter-spaced, the faint ink — a section head, a column head, the task
 *  detail's DESCRIPTION. Here so the kit Section and ui/dom section() read
 *  ONE string (kit/atoms/text re-exports it). */
export const KICKER_FACE = "[font:var(--t-kicker)] tracking-[var(--t-kicker-track)] text-faint";
