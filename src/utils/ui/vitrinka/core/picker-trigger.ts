// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/core/picker-trigger.ts at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
/** The quiet trigger every property picker wears (the combobox, the task
 *  and date pickers, the scope rows' own buttons): a hairline under it on
 *  hover, the accent while open. Typography is the caller's; py-0 drops the
 *  UA button's 1px block padding (no preflight) so the 28px box insets on
 *  the grid. Its own module so a picker that is not a combobox never pulls
 *  the command list in. */
export const pickerTrigger = "pm-prop-btn pm-picker-trigger inline-flex h-7 max-w-full items-center gap-2 rounded-none bg-transparent px-2 py-0 text-vk-foreground border-0 border-b border-transparent outline-none hover:border-hairline-2 focus-visible:border-hairline-2 data-[state=open]:border-vk-accent data-[state=open]:text-vk-accent disabled:opacity-50";
