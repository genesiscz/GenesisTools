// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/layout/confirm.tsx at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// Confirm (Vitrinka for Teams D11, D12; DESIGN.md § Per anatomy "dialog"):
// only an action no Undo can take back asks first — a task delete, a release
// shipped. The question names the thing (--t-h3, the dialog's title when
// nothing is typed), the confirming verb repeats the action ("Delete task",
// never "OK"), Cancel is the quiet verb and takes the focus, and Esc is
// Cancel. It is the Modal's panel (MODAL_PANEL, the 18vh hang, sm 440, 24
// insets) on the Modal's motion (transitions.dev 06): it scales up from
// --modal-scale and closes as it opens, back to --modal-scale-close, its
// scrim on the same clock.
//
// `busy` (B2.5): the write the confirm asked for is in flight — both verbs
// are disabled, the confirming verb says its `pending` word ("Deleting…"),
// Esc waits, and the confirm stays open: the caller closes it when the
// write settles (a confirm with `busy` never closes itself on its verb).
// It closes as its pane hides (a visited PM pane), and gives focus back
// only to a pane still on screen. Its action row is a keep-clear area for
// the notices (`data-toast-clear`, ui/dom/notifications.md).
import * as Primitive from "@radix-ui/react-alert-dialog";
import type { ReactNode } from "react";
import { cn } from "../core/cn";
import { QUIET_VERB } from "../core/control-variants";
import { useViewActive, useViewOpen } from "../core/view-activity";
import { buttonStyles } from "../atoms/button";
import { MODAL_PANEL, MODAL_SCRIM, modalHang } from "./modal";

export interface ConfirmProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** "Delete this task?" */
  title: ReactNode;
  /** What follows: "Its comments and attachments go with it." */
  detail?: ReactNode;
  /** The verb: "Delete task". */
  confirm: string;
  onConfirm: () => void;
  /** A destructive verb paints in the bug ink. */
  destructive?: boolean;
  /** The write is in flight: both verbs disabled, the confirm kept open
   *  until the caller closes it. Passing it at all (false included) hands
   *  the close to the caller. */
  busy?: boolean;
  /** The confirming verb's word while `busy` ("Deleting…"); default the
   *  verb itself. */
  pending?: string;
  /** Held before the write is offered. Cancel stays available. */
  disabled?: boolean;
}

export function Confirm({ open, onOpenChange, title, detail, confirm, onConfirm, destructive, busy, pending, disabled }: ConfirmProps) {
  const active = useViewActive();
  const visible = useViewOpen(open, onOpenChange);
  const owned = busy !== undefined;
  return (
    <Primitive.Root open={visible} onOpenChange={onOpenChange}>
      <Primitive.Portal>
        <Primitive.Overlay className={MODAL_SCRIM} />
        <Primitive.Content data-surface="floating" data-region="column" data-notification-modal=""
          onEscapeKeyDown={(e) => { if (busy) e.preventDefault(); }}
          onCloseAutoFocus={(e) => { if (!active) e.preventDefault(); }}
          className={cn(MODAL_PANEL, modalHang("content"), "flex w-[min(var(--w-modal),calc(100vw-32px))] flex-col gap-1 overflow-y-auto p-6")}>
          <Primitive.Title className="m-0 [font:var(--t-h3)] text-foreground">{title}</Primitive.Title>
          <Primitive.Description className={detail ? "m-0 [font:var(--t-ui)] text-muted-foreground" : "sr-only"}>{detail ?? title}</Primitive.Description>
          <div data-toast-clear="" className="mt-5 flex items-center justify-end gap-2">
            <Primitive.Cancel disabled={busy} className={QUIET_VERB}>Cancel</Primitive.Cancel>
            <Primitive.Action disabled={busy || disabled} aria-busy={busy || undefined}
              onClick={(e) => { if (owned) e.preventDefault(); onConfirm(); }}
              className={buttonStyles({ variant: destructive ? "danger" : "primary" })}>
              {busy && pending ? pending : confirm}
            </Primitive.Action>
          </div>
        </Primitive.Content>
      </Primitive.Portal>
    </Primitive.Root>
  );
}
