#!/usr/bin/env bun
/**
 * Lists candidate UX defects in the TypeScript and TSX files of a web dashboard, grouped by the web passes of
 * references/audit.md. A line here is a candidate, not a finding: read it in context and check the shared components
 * (audit.md section 0) before you report it. The scan only reads files.
 *
 * Usage: bun .claude/skills/ux/scripts/web-scan.ts <file or folder>... [--max <hits per check, default 60>]
 */
import { type Check, type CountFact, runCli, type ScanSet, WEB_SOURCE } from "./scan-engine.ts";

const HUES = "red|green|blue|amber|yellow|orange|purple|pink|emerald|rose|sky|violet|indigo|teal|cyan|lime|fuchsia";

const CHECKS: Check[] = [
    // Names and words
    {
        pass: "Names and words",
        name: "raw-id",
        pattern: /(?<!\b(?:who|key|data-[\w-]+)=)\{[\w.?]*\b(sessionId|workerId|agentId|threadId|session\.id|worker)\}/,
        hint: "an id or a worker string drawn as it is: a name comes first, the id sits behind a copy control",
        unless: /<CopyButton/,
        near: 0,
    },
    {
        pass: "Names and words",
        name: "schema-word",
        pattern:
            />\s*(Text|Body|Ref|Kind|Value|Data|Source|Payload|Meta)\s*<|(label|title):\s*"(Text|Body|Ref|Kind|Value|Data|Source|Payload|Meta)"/,
        hint: "a word of the schema as a label: say what the thing is in the user's words",
    },
    {
        pass: "Names and words",
        name: "raw-value",
        pattern: /(>|^)\s*\{[\w.?]+\.(kind|type|state|status|source|severity|from)\}\s*(<|$)/,
        hint: "a value of the data drawn as text: map it to words, or draw it as a label",
    },
    // Links and addresses
    {
        pass: "Links and addresses",
        name: "click-navigates",
        pattern: /onClick=\{[^}]*\b(navigate|router\.navigate|location\.(href|assign)|history\.push)\b/,
        hint: "a click that navigates is not a link: Cmd-click, middle click and copy address do nothing",
    },
    {
        pass: "Links and addresses",
        name: "fragment-link",
        pattern: /\bhash=\{|(to|href)=\{?[`"'][^`"']*#[\w$]/,
        hint: "a link to a place inside a list: does the thing it names show first, or the whole list?",
    },
    {
        pass: "Links and addresses",
        name: "state-outside-address",
        pattern: /useState<[^>]*(Filter|Sort|View|Tab|Mode|Lens)[^>]*>|use(Filter|Sort|View|Tab)State\(/,
        hint: "a filter, sort, view or tab held in memory: a reload or a pasted address loses it",
    },
    // Lists
    {
        pass: "Lists",
        name: "cap",
        pattern: /\.slice\(0,\s*[\w.]+\)|\blimit:\s*\d+|\btake\(\d+\)/,
        hint: "a cap: where does the list say how many exist, and how do they reach the rest?",
        byFile: true,
    },
    {
        pass: "Lists",
        name: "and-more",
        pattern: /and \{[^}]*\} more|\+\s*\{[^}]*\} more|"… more"/,
        hint: "a count of what is hidden with no way to see it",
        unless: /<button|<Link|onClick/,
        near: 3,
    },
    // Empty and start states
    {
        pass: "Empty and start states",
        name: "empty-text",
        pattern: />\s*(No|Nothing|None)\s[^<{]{3,}|\bempty\w*=\{?["'`]/,
        hint: "an empty text: does it offer the next step as a control?",
        unless: /<button|<Button|<Link|action=|onClick/,
        near: 6,
    },
    {
        pass: "Empty and start states",
        name: "advice",
        pattern:
            /["'`>][^"'`<]*\b(Give|Add|Set|Create|Run|Use|Type)\b[^"'`<]{0,80}\b(to see|to show|first|before|in a terminal)\b/,
        hint: "advice in place of a control: can every door (CLI, MCP, handoff, form) do the step it names?",
    },
    // Times
    {
        pass: "Times",
        name: "clock-only",
        pattern: /toLocaleTimeString\(|timeStyle:|hour:\s*"(2-digit|numeric)"/,
        hint: "a clock time: is its day beside it?",
        unless: /dateStyle|day:|month:|weekday:/,
        near: 4,
    },
    {
        pass: "Times",
        name: "relative-time",
        pattern: /RelativeTimeFormat|formatDistance|timeAgo\(|relative\(/,
        hint: "a relative time: is the exact time behind it, and does it follow the time setting (TimeCell)?",
        unless: /title=|Tooltip|TimeCell|timeTip/,
        near: 5,
    },
    {
        pass: "Times",
        name: "own-late-rule",
        pattern: /\b(isOverdue|overdue|isLate|late)\b\s*(=|&&|\?)/,
        hint: "a late rule of its own: the shared verdict (timeVerdict) owns late, soon and stale",
        unless: /timeVerdict|time-tone/,
        near: 8,
    },
    // Hosts and room
    {
        pass: "Hosts and room",
        name: "fixed-width",
        pattern: /\b(w|min-w|max-w|basis)-\[\d+(\.\d+)?(px|rem|ch)\]|grid-cols-\[[^\]]*\d(px|rem)[^\]]*\]/,
        hint: "a fixed width: who gets the spare room, and what happens at 720 px and in the side panel?",
        byFile: true,
    },
    {
        pass: "Hosts and room",
        name: "viewport-height",
        pattern: /\bh-screen\b|\b100d?vh\b|max-h-\[\d+d?vh\]/,
        hint: "a height from the viewport: does this host scroll to its last line?",
    },
    {
        pass: "Hosts and room",
        name: "clips",
        pattern: /overflow-hidden|overflow-x-auto|truncate|line-clamp-/,
        hint: "cut content: is the whole of it one hover or one click away, and is a sideways scroll visible?",
        byFile: true,
    },
    // Labels and colour
    {
        pass: "Labels and colour",
        name: "hand-made-chip",
        pattern: /rounded-full[^"`]*\bpx-\d|<Badge\b/,
        hint: "a chip drawn by hand: when it shows a category value, the label component draws it",
        unless: /LabelChip|LabelField|LabelChipView/,
        near: 6,
    },
    {
        pass: "Labels and colour",
        name: "raw-hue",
        pattern: new RegExp(`\\b(bg|text|border|ring|fill|stroke)-(${HUES})-\\d{2,3}\\b|#[0-9a-fA-F]{6}\\b`),
        hint: "a raw hue: a theme token, a tone or the label's look keeps every theme right",
    },
    // Typed text
    {
        pass: "Typed text",
        name: "text-in-state",
        pattern: /useState(<string>)?\((""|'')\)/,
        hint: "typed text held in component state: gone on close, Escape and reload. Where is the draft kept?",
        unless: /[dD]raft|query|search|filter/,
        near: 2,
    },
    {
        pass: "Typed text",
        name: "close-path",
        pattern: /onOpenChange|onEscapeKeyDown|onPointerDownOutside|onInteractOutside|onDismiss/,
        hint: "a close path: what typed text does it throw away, and does it ask first?",
        byFile: true,
    },
    // Failures
    {
        pass: "Failures",
        name: "error-replaces-view",
        pattern: /if \([\w.]*(isError|error)\b[^)]*\)\s*\{?\s*$|\.isError\s*\?/,
        hint: "an error branch: does it keep the view and what was typed, say what failed and offer Retry?",
    },
    {
        pass: "Failures",
        name: "raw-error-text",
        pattern: /\{[\w.?]*(error|err)\??\.message\}|String\((error|err)\)/,
        hint: "the error's own words on screen: say what the person lost and the next step",
    },
    // Many copies
    {
        pass: "Many copies",
        name: "global-listener",
        pattern:
            /\b(window|document|globalThis)\.addEventListener\(|new (EventSource|WebSocket|BroadcastChannel)\(|\bsetInterval\(/,
        hint: "registered on something global: once for each copy, outside every path a render runs, with a remove?",
    },
    {
        pass: "Many copies",
        name: "store-factory-call",
        pattern: /\b\w+Store\(\)/,
        hint: "a store factory called in a component: one shared store, or one more (with its listeners) per render?",
        byFile: true,
    },
];

/** Facts over the whole scanned set, printed after the passes. */
const FACTS: CountFact[] = [
    {
        name: "reads of the tab's visibility",
        pattern: /visibilityState|visibilitychange/,
        zeroMeans: "a hidden copy works as hard as a visible one",
    },
    {
        name: "listener removals",
        pattern: /removeEventListener\(|\.close\(\)|clearInterval\(/,
        zeroMeans: "nothing registered here is ever taken back",
    },
    {
        name: "draft keeping",
        pattern: /[dD]raft/,
        zeroMeans: "no typed text survives a close or a reload",
    },
    {
        name: "copy controls",
        pattern: /clipboard\.writeText|CopyButton|useCopy/,
        zeroMeans: "no id, address or text can be copied with one click",
    },
    {
        name: "retry controls",
        pattern: /[Rr]etry|Try again/,
        zeroMeans: "a failed read or write offers no second try",
    },
    {
        name: "uses of the label component",
        pattern: /<Label(Chip|Field|Icon|ChipView)\b/,
        zeroMeans: "no category value here is drawn by the shared label",
    },
    {
        name: "uses of the time cell",
        pattern: /<TimeCell\b|timeVerdict\(/,
        zeroMeans: "no time here follows the shared text and tone",
    },
    {
        name: "uses of the worker name",
        pattern: /<Worker(Name|FaceView)\b/,
        zeroMeans: "no person or session here is drawn by the shared name",
    },
];

const WEB_SET: ScanSet = {
    title: "Web UX scan",
    source: WEB_SOURCE,
    checks: CHECKS,
    counts: FACTS,
    fileFacts: [
        {
            name: "files that add a global listener and never remove one",
            test: (text) =>
                /\b(window|document)\.addEventListener\(/.test(text) && !/removeEventListener\(/.test(text)
                    ? ""
                    : undefined,
        },
        {
            name: "route files that declare components of their own (sections no other screen can use)",
            test: (text, lines) => {
                if (!/createFileRoute\(|createRootRoute/.test(text)) {
                    return undefined;
                }

                const own = lines.filter((line) => /^(export )?function [A-Z]\w*\(/.test(line)).length;
                return own > 1 ? String(own) : undefined;
            },
        },
    ],
};

if (import.meta.main) {
    runCli(WEB_SET, process.argv.slice(2), "usage: bun web-scan.ts <file or folder>... [--max <n>]");
}
