import { type MeetingsConfig, resolveDictionary } from "@genesiscz/utils/meetings/config";
import { isPersonActor, type MeetingItem, type MeetingRecord } from "@genesiscz/utils/meetings/record";
import { heardIn, LINE_AT_TOLERANCE_SEC, TranscriptLines } from "@genesiscz/utils/transcribe/lines";
import { termFixPattern, termFixReplacement } from "@genesiscz/utils/transcribe/terms";
import type { TranscriptEntry } from "@genesiscz/utils/transcribe/types";
import type { ContextProject } from "../../project-suggestions";
import { contextScreenIdentifiers, contextSpellingEvidence } from "../../screen-leads";
import type { ScreenContextTimeline, TimedScreenText } from "../../screen-timeline";

/** UTF-16 offsets into the original entry text, independent from any corrected rendering. */
export interface ContextTermOccurrence {
    entry: number;
    atSec: number;
    from: number;
    to: number;
    heard: string;
}

type GlossaryOrigin = { kind: "global" } | { kind: "meeting"; meeting: string } | { kind: "project"; project: string };

interface ContextTermBase {
    occurrence: ContextTermOccurrence;
    replacement: string;
    meaning?: string;
}

export type ContextTermLead =
    | (ContextTermBase & { authority: "confirmed"; itemId: string; decisionToken: string })
    | (ContextTermBase & {
          authority: "review";
          evidence:
              | { kind: "glossary"; origin: GlossaryOrigin; screen?: TimedScreenText }
              | {
                    kind: "ocr";
                    screen: TimedScreenText;
                };
      });

type SavedTerm = Extract<MeetingItem, { kind: "term" }>;
const APPROVED_TERM_ACTIONS = new Set(["add", "answer", "confirm", "rephrase", "respell"]);

function termOccurrences(term: SavedTerm, lines: TranscriptLines): Array<ContextTermBase> {
    const rawIndex = term.evidence?.transcriptLine;
    const line = typeof rawIndex === "number" && Number.isInteger(rawIndex) && rawIndex >= 0 ? rawIndex : undefined;
    if (!term.heard.trim() || term.quote || (!term.proposed?.trim() && !term.meaning && term.status === "confirmed")) {
        return [];
    }

    const at = term.atSec !== undefined ? [{ atSec: term.atSec, line }] : [];
    const anchors = term.meaning ? at : (term.reach?.lines ?? at);
    const fix = {
        heard: term.heard,
        replacement: term.proposed ?? term.heard,
        heardStem: term.heardStem,
        proposedStem: term.proposedStem,
    };
    const pattern = termFixPattern(term.meaning ? { heard: term.heard, replacement: term.heard } : fix);
    const has = (entry: TranscriptEntry) => new RegExp(pattern.source, pattern.flags.replace("g", "")).test(entry.text);
    const result: ContextTermBase[] = [];

    for (const anchor of anchors) {
        const found = lines.resolve(anchor, has);
        if (found.kind !== "found" || (anchor.line !== undefined && anchor.line !== found.index)) {
            return [];
        }

        const entry = lines.entries[found.index]!;
        if (entry.startSec === undefined || !Number.isFinite(entry.startSec)) {
            return [];
        }

        const matches = [...entry.text.matchAll(pattern)];
        for (const match of term.meaning ? matches.slice(0, 1) : matches) {
            result.push({
                occurrence: {
                    entry: found.index,
                    atSec: entry.startSec,
                    from: match.index,
                    to: match.index + match[0].length,
                    heard: match[0],
                },
                replacement: term.meaning ? match[0] : termFixReplacement(fix, match[1]),
                ...(term.meaning ? { meaning: term.meaning } : {}),
            });
        }
    }

    return result;
}

function overlaps(left: ContextTermOccurrence, right: ContextTermOccurrence): boolean {
    return left.entry === right.entry && left.from < right.to && right.from < left.to;
}

function sourceTermWindow(lines: TranscriptLines, target: ContextTermOccurrence) {
    const entry = lines.entries[target.entry]!;
    const exact = entry.words?.filter(
        ({ range }) => range.location === target.from && range.location + range.length === target.to
    );
    const word = exact?.[0];
    if (exact?.length) {
        return exact.length === 1 &&
            word?.sourceId &&
            Number.isFinite(word.startSec) &&
            Number.isFinite(word.endSec) &&
            word.endSec > word.startSec &&
            word.startSec >= target.atSec - LINE_AT_TOLERANCE_SEC &&
            (entry.endSec === undefined || word.endSec <= entry.endSec)
            ? { fromSec: word.startSec, toSec: word.endSec }
            : undefined;
    }

    // Repeated untimed text has several possible moments. A short non-repeating line can serve as one context window.
    return heardIn(entry.text, target.heard).length === 1 ? lines.span(target.entry) : undefined;
}

function contextualGlossary(options: { record: MeetingRecord; config: MeetingsConfig; project: ContextProject }) {
    const { record, config, project } = options;
    const allowed = project.kind === "assigned" && project.configured ? project.project : undefined;
    const effective = resolveDictionary(config, { project: allowed, meeting: record.dictionary });
    const ownEntries = new Set(record.dictionary?.entries);
    const projectEntries = new Set(allowed ? config.projects[allowed]?.dictionary?.entries : []);
    const entries = effective.entries.flatMap((entry) => {
        const origin: GlossaryOrigin = ownEntries.has(entry)
            ? { kind: "meeting", meeting: record.id }
            : allowed && projectEntries.has(entry)
              ? { kind: "project", project: allowed }
              : { kind: "global" };
        if (entry.type === "fix") {
            return [{ form: entry.value, replacement: entry.substitution, sensitive: entry.caseSensitive, origin }];
        }

        return entry.type === "term"
            ? (entry.spoken ?? []).map((form) => ({
                  form,
                  replacement: entry.value,
                  sensitive: false,
                  origin,
              }))
            : [];
    });
    const keeps = new Set(
        effective.entries.filter((entry) => entry.type === "keep").map((entry) => entry.value.toLowerCase())
    );
    return { entries, keeps };
}

function atOccurrence({
    entry,
    atSec,
    from,
    heard,
}: {
    entry: number;
    atSec: number;
    from: number;
    heard: string;
}): ContextTermOccurrence {
    return { entry, atSec, from, to: from + heard.length, heard };
}

function acceptedAddressedTerms(record: MeetingRecord, lines: TranscriptLines) {
    const leads: ContextTermLead[] = [];
    const settled: ContextTermOccurrence[] = [];
    const refused = new Set<string>();
    for (const item of record.items) {
        if (item.kind !== "term" || item.status === "suggested") {
            continue;
        }

        const matches = termOccurrences(item, lines);
        settled.push(...matches.map((match) => match.occurrence));
        if (
            item.status === "rejected" &&
            item.scope === "everywhere" &&
            !item.reach?.lines &&
            isPersonActor(item.decision?.actor?.kind)
        ) {
            refused.add(item.heard.toLowerCase());
        }

        if (
            item.status === "confirmed" &&
            item.decision?.entry &&
            APPROVED_TERM_ACTIONS.has(item.decision.entry.action) &&
            isPersonActor(item.decision.actor?.kind)
        ) {
            for (const match of matches) {
                leads.push({ ...match, authority: "confirmed", itemId: item.id, decisionToken: item.decision.token });
            }
        }
    }

    return { leads, refused, settled: Map.groupBy(settled, (occurrence) => occurrence.entry) };
}

function independentTerms(candidates: ContextTermLead[]): ContextTermLead[] {
    const rank = (lead: ContextTermLead) =>
        lead.authority === "confirmed" ? 2 : Number(lead.evidence.kind === "glossary");
    const sameEdit = (lead: ContextTermLead, other: ContextTermLead) =>
        lead.occurrence.from === other.occurrence.from &&
        lead.occurrence.to === other.occurrence.to &&
        lead.replacement === other.replacement &&
        lead.meaning === other.meaning;
    const unique: ContextTermLead[] = [];
    for (const leads of Map.groupBy(candidates, (lead) => lead.occurrence.entry).values()) {
        const selected: ContextTermLead[] = [];
        for (const lead of leads) {
            if (
                leads.some(
                    (other) =>
                        overlaps(lead.occurrence, other.occurrence) &&
                        (rank(other) > rank(lead) || (rank(other) === rank(lead) && !sameEdit(lead, other)))
                ) ||
                selected.some((other) => sameEdit(lead, other))
            ) {
                continue;
            }

            selected.push(lead);
        }

        unique.push(...selected);
    }

    return unique.sort((a, b) => a.occurrence.entry - b.occurrence.entry || a.occurrence.from - b.occurrence.from);
}

/** Candidate spelling edits, grounded in existing evidence and never applied here. */
export function contextTermLeads(options: {
    record: MeetingRecord;
    entries: readonly TranscriptEntry[];
    config: MeetingsConfig;
    project: ContextProject;
    timeline?: ScreenContextTimeline;
}): ContextTermLead[] {
    const { entries, record, timeline } = options;
    const lines = new TranscriptLines(entries);
    const { leads, refused, settled } = acceptedAddressedTerms(record, lines);
    const glossary = contextualGlossary(options);
    const screenByWord = new Map<string, Set<string>>();
    for (const observation of timeline?.observations ?? []) {
        for (const term of contextScreenIdentifiers(observation)) {
            const key = term.toLowerCase();
            const forms = screenByWord.get(key) ?? new Set<string>();
            forms.add(term);
            screenByWord.set(key, forms);
        }
    }

    const held = (occurrence: ContextTermOccurrence) =>
        glossary.keeps.has(occurrence.heard.toLowerCase()) ||
        refused.has(occurrence.heard.toLowerCase()) ||
        (settled.get(occurrence.entry) ?? []).some((other) => overlaps(occurrence, other));
    const nearby = (occurrence: ContextTermOccurrence) => {
        const window = timeline && sourceTermWindow(lines, occurrence);
        return window ? timeline.near(window) : [];
    };

    for (const [index, entry] of entries.entries()) {
        const { text, startSec } = entry;
        if (startSec === undefined || !Number.isFinite(startSec)) {
            continue;
        }

        for (const known of glossary.entries) {
            for (const hit of heardIn(text, known.form)) {
                const occurrence = atOccurrence({ entry: index, atSec: startSec, from: hit.at, heard: hit.text });
                if (
                    hit.text === known.replacement ||
                    (known.sensitive && hit.text !== known.form) ||
                    /[_\p{M}-]$/u.test(text.slice(0, occurrence.from)) ||
                    /^[_\p{M}-]/u.test(text.slice(occurrence.to)) ||
                    held(occurrence)
                ) {
                    continue;
                }

                const screen = contextSpellingEvidence(nearby(occurrence), known.replacement);
                leads.push({
                    authority: "review",
                    occurrence,
                    replacement: known.replacement,
                    evidence: { kind: "glossary", origin: known.origin, ...(screen ? { screen } : {}) },
                });
            }
        }

        if (!timeline || screenByWord.size === 0) {
            continue;
        }

        for (const match of text.matchAll(/[\p{L}\p{N}\p{M}_-]+/gu)) {
            const heard = match[0];
            const forms = screenByWord.get(heard.toLowerCase());
            const occurrence = atOccurrence({ entry: index, atSec: startSec, from: match.index, heard });
            if (!forms || held(occurrence)) {
                continue;
            }

            const window = nearby(occurrence);
            const supported = [...forms].flatMap((replacement) => {
                const screen = contextSpellingEvidence(window, replacement);
                return screen ? [{ replacement, screen }] : [];
            });
            const first = supported[0];
            if (supported.length === 1 && first && first.replacement !== heard) {
                leads.push({
                    authority: "review",
                    occurrence,
                    replacement: first.replacement,
                    evidence: { kind: "ocr", screen: first.screen },
                });
            }
        }
    }

    return independentTerms(leads);
}
