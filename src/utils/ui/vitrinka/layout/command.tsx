// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/layout/command.tsx at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// shadcn Command on cmdk: the ⌘K palette and the combobox list. Quiet rows
// at body ink, mono group labels, an optional fixed leading slot (`lead`).
// The search row leads with a magnifier so it reads as a field, never as the
// first option (a typed name above "Other: …" looked like a person to pick).
// A keyboard hint is a `CommandKbd` keycap — the ONE key face, the kit
// Kbd's (polish loop 6, K6-14) — that a touch screen never shows;
// `CommandShortcut` stays the quiet trailing word (a state, "pinned"); a
// key inside it is a kit `Kbd`.
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { Command as Primitive } from "cmdk";
import type { ComponentProps, ReactNode } from "react";
import { cn } from "../core/cn";
import { MODAL_PANEL, MODAL_SCRIM, MODAL_TITLE, modalHang } from "./modal";
import { Search } from "../atoms/icons";
import { ItemLead } from "../atoms/item-lead";
import { KBD_FACE } from "../atoms/kbd";
import { useCoarsePointer } from "../core/media";

export function Command({ className, ...props }: ComponentProps<typeof Primitive>) {
  return <Primitive className={cn("flex size-full flex-col overflow-hidden text-foreground", className)} {...props} />;
}

/** Mono kicker group headings — the palette and every grouped picker share it. */
export const commandGroupHeadings =
  "[&_[cmdk-group-heading]]:px-3 [&_[cmdk-group-heading]]:pb-1 [&_[cmdk-group-heading]]:pt-3 [&_[cmdk-group-heading]]:[font:var(--t-kicker)] [&_[cmdk-group-heading]]:uppercase [&_[cmdk-group-heading]]:tracking-[.14em] [&_[cmdk-group-heading]]:text-faint";

export function CommandDialog({ open, onOpenChange, title, children, shouldFilter, filter, value, onValueChange, onOpenAutoFocus, onCloseAutoFocus }: { open: boolean; onOpenChange: (open: boolean) => void; title: string; children: React.ReactNode; /** false when the server already ranked the rows */ shouldFilter?: boolean; /** cmdk's row scorer (default: cmdk's defaultFilter) — additive, vt-5758 */ filter?: ComponentProps<typeof Primitive>["filter"]; /** the selected item, controlled — a server-ranked list must reselect when its rows change */ value?: string; onValueChange?: (value: string) => void; /** where focus goes on open: Radix focuses the first field (the search), which on a phone raises the keyboard over the list — a caller whose likely pick needs no typing prevents it; additive, vt-10101 */ onOpenAutoFocus?: (event: Event) => void; /** where focus goes on close: Radix returns it only to a Dialog.Trigger, and a dialog opened from a key has none */ onCloseAutoFocus?: (event: Event) => void }) {
  // The Modal's panel, scrim and 18vh hang on the content frame (MODAL_*),
  // padless at 620 so the list runs edge to edge; the title is sr-only.
  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className={MODAL_SCRIM} />
        <DialogPrimitive.Content data-notification-modal="" data-surface="floating" data-region="column" onOpenAutoFocus={onOpenAutoFocus} onCloseAutoFocus={onCloseAutoFocus}
          className={cn(MODAL_PANEL, modalHang("content"), "grid grid-cols-[minmax(0,1fr)] overflow-y-auto overflow-x-hidden", "top-[18vh] w-[min(620px,calc(100vw-32px))] translate-y-0 gap-0 p-0")}>
          <DialogPrimitive.Title className={cn(MODAL_TITLE, "sr-only")}>{title}</DialogPrimitive.Title>
          <DialogPrimitive.Description className="sr-only">Dialog</DialogPrimitive.Description>
          <Command loop shouldFilter={shouldFilter} filter={filter} value={value} onValueChange={onValueChange} className={commandGroupHeadings}>
            {children}
          </Command>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

export function CommandInput({ className, ...props }: ComponentProps<typeof Primitive.Input>) {
  return (
    <div className="flex items-center gap-2 border-b border-hairline px-4" cmdk-input-wrapper="">
      <Search size={14} className="shrink-0 text-faint" />
      <Primitive.Input
        className={cn("h-12 w-full border-0 bg-transparent [font:var(--t-ui)] text-foreground outline-none placeholder:text-muted-foreground", className)}
        {...props}
      />
    </div>
  );
}

/** The cap lands inside a row, never on its edge: at 360px the palette's
 *  36px desktop rows ended whole on "Work · Table" with nine modes below and
 *  nothing to say so; at 376px the next row shows cut under the list's fade.
 *  A coarse pointer's 44px rows already break mid-row at 360px. One class
 *  either way, so a caller's own max-h still replaces it. */
export function CommandList({ className, ...props }: ComponentProps<typeof Primitive.List>) {
  const coarse = useCoarsePointer();
  return <Primitive.List className={cn(coarse ? "max-h-[360px]" : "max-h-[376px]", "overflow-y-auto overflow-x-hidden p-1", className)} {...props} />;
}

export function CommandEmpty(props: ComponentProps<typeof Primitive.Empty>) {
  return <Primitive.Empty className="px-3 py-6 text-center [font:var(--t-meta)] text-muted-foreground" {...props} />;
}

export function CommandGroup({ className, ...props }: ComponentProps<typeof Primitive.Group>) {
  return <Primitive.Group className={cn("overflow-hidden", className)} {...props} />;
}

export function CommandSeparator({ className, ...props }: ComponentProps<typeof Primitive.Separator>) {
  return <Primitive.Separator className={cn("my-1 h-px bg-hairline", className)} {...props} />;
}

export type CommandItemProps = ComponentProps<typeof Primitive.Item> & {
  /** The fixed 20px leading slot (ItemLead): a glyph, a dot or a person.
   *  `undefined` draws no slot; anything else — `null` included — reserves
   *  it, so a lead-less row in a list of leads still starts on their edge. */
  lead?: ReactNode;
};

export function CommandItem({ className, lead, children, ...props }: CommandItemProps) {
  return (
    <Primitive.Item
      className={cn(
        // Rows rest at body ink; the active one gains a 2px accent rule at
        // its left inset (.pm-picker-row), never a filled rectangle behind
        // the row. A row is a div the coarse button sweep never reaches: its
        // 44px touch floor lives here.
        "pm-picker-row relative flex cursor-default select-none items-center gap-3 rounded-ctl px-3 py-2 pointer-coarse:min-h-11 [font:var(--t-meta)] text-foreground outline-none data-[disabled=true]:pointer-events-none data-[disabled=true]:opacity-50",
        className,
      )}
      {...props}
    >
      {lead !== undefined ? <ItemLead>{lead}</ItemLead> : null}
      {children}
    </Primitive.Item>
  );
}

export function CommandShortcut({ className, ...props }: ComponentProps<"span">) {
  return <span className={cn("ml-auto [font:var(--t-id)] text-muted-foreground", className)} {...props} />;
}

/** A row's keyboard shortcut as the ONE key cap (the kit Kbd face, polish
 *  loop 6 K6-14); hidden on a touch screen, which has no key to press. */
export function CommandKbd({ className, ...props }: ComponentProps<"kbd">) {
  return <kbd className={cn(KBD_FACE, "ml-auto pointer-coarse:hidden", className)} {...props} />;
}
