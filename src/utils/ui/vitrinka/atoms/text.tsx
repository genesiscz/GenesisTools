// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/atoms/text.tsx at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// The nine type roles as components (Vitrinka for Teams D12): a surface
// names the role, never a size. Display is a page's H1, Title a peek's or a
// dialog's, H2/H3 sections, Read the prose column (68ch), Meta the property
// labels in sentence case, Caption counts and timestamps, Key the mono task
// key or version, Kicker the mono label over a place or a section, with the
// accent tick (tick={false} for a group or metadata kicker), TaskTitle a
// task's own title in the drawer, the page and a form (--t-task). Mono
// stays on keys, counts and dates.
import type { ComponentPropsWithoutRef, ElementType, ReactNode } from "react";
import { cn } from "../core/cn";
import { KICKER_FACE } from "../core/control-variants";

type TextProps<E extends ElementType> = { as?: E; className?: string; children?: ReactNode } & Omit<ComponentPropsWithoutRef<E>, "as" | "className" | "children">;

function role<D extends ElementType>(name: string, base: D, classes: string) {
  function Role<E extends ElementType = D>({ as, className, ...props }: TextProps<E>) {
    const Tag = (as ?? base) as ElementType;
    return <Tag className={cn(classes, className)} {...props} />;
  }
  Role.displayName = name;
  return Role;
}

export const Display = role("Display", "h1", "[font:var(--t-display)] tracking-[var(--t-display-track)] text-vk-foreground text-balance");
export const Title = role("Title", "h2", "[font:var(--t-title)] tracking-[var(--t-title-track)] text-vk-foreground text-balance");
export const H2 = role("H2", "h2", "[font:var(--t-h2)] text-vk-foreground");
export const H3 = role("H3", "h3", "[font:var(--t-h3)] text-vk-foreground");
export const Read = role("Read", "p", "[font:var(--t-read)] max-w-[68ch] text-vk-foreground text-pretty");
export const Lede = role("Lede", "p", "[font:var(--t-read)] max-w-[60ch] text-vk-muted-foreground");
export const Meta = role("Meta", "span", "[font:var(--t-meta)] text-faint");
export const Caption = role("Caption", "span", "[font:var(--t-caption)] text-faint tabular-nums");
export const Key = role("Key", "span", "[font:var(--t-id)] text-vk-muted-foreground");
export const TaskTitle = role("TaskTitle", "h2", "[font:var(--t-task)] tracking-[var(--t-task-track)] text-vk-foreground text-pretty");

/** The kicker's voice: mono 11px caps, letter-spaced, the faint ink — the
 *  task detail's DESCRIPTION, a section head, a column head (one string in
 *  kit/core, so ui/dom section() paints it too). */
export { KICKER_FACE };
export type KickerProps<E extends ElementType = "p"> = TextProps<E>;

/** The kicker: a section's name, a category, a column head, on the
 *  region's edge in the kicker voice, tickless. */
export function Kicker<E extends ElementType = "p">({ as, className, ...props }: KickerProps<E>) {
  const Tag = (as ?? "p") as ElementType;
  // No gap of its own: a kicker-voice Count (" · N") flows on its words.
  return <Tag className={cn("flex items-center", KICKER_FACE, className)} {...props} />;
}
