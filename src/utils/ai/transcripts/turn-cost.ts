import { isHarnessDeliveryText } from "@genesiscz/utils/agent-sessions/user-text";
import {
    type CallTokens,
    EXPENSIVE_TURNS,
    type NativeScan,
    type TokenTotals,
    type ToolStat,
    type TurnCost,
} from "./insights-types";
import { shortModel } from "./native-scan";
import { isFailedTool } from "./tool-kind";
import type { TranscriptTurn } from "./types";

/** A model call with the model that made it, ready to price. */
export interface PricedCallInput extends CallTokens {
    model: string | null;
    at: string | null;
    /** The tier the call was billed at when it is not the standard one, as `NativeCall` carries it. */
    serviceTier?: string;
    /** The one-hour share of `cacheWrite`, as `NativeCall` carries it. */
    cacheWrite1h?: number;
    /** The call sums several requests, so it takes no context band. */
    aggregate?: boolean;
    /** The cost the transcript recorded for the call, as `NativeCall` carries it. */
    recordedCostUsd?: number;
}

/** USD for one call at list price, or null when the model has no known price. */
export type CallPricer = (call: PricedCallInput) => number | null;

export interface TurnCostOptions {
    turns: readonly TranscriptTurn[];
    /** Claude's native file: per-call usage and models. Absent for other providers. */
    native?: NativeScan | null;
    /** The model to price envelope usage with when a call names none (Codex, Grok). */
    defaultModel?: string | null;
    price: CallPricer;
}

export interface TurnCostResult {
    turns: TurnCost[];
    totals: TokenTotals;
    /** True when every call that used tokens had a price. */
    priced: boolean;
}

/** A gap longer than this is the reader walking away, not a tool running (the Swift rows use the same cut). */
const MAX_TOOL_GAP_MS = 3_600_000;
const LABEL_CHARS = 90;

function emptyTotals(): TokenTotals {
    return {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        modelCalls: 0,
        costUsd: 0,
    };
}

function usesTokens(call: CallTokens): boolean {
    return call.input + call.output + call.cacheRead + call.cacheWrite + call.reasoning > 0;
}

function millis(iso: string | null | undefined): number | null {
    if (!iso) {
        return null;
    }

    const value = Date.parse(iso);
    return Number.isFinite(value) ? value : null;
}

/** The prompt's first non-empty line, clipped. */
export function promptLabel(text: string, max = LABEL_CHARS): string {
    const line =
        text
            .split("\n")
            .map((part) => part.trim())
            .find((part) => part.length > 0) ?? "";
    return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

interface Section {
    number: number;
    index: number;
    turnId: string;
    label: string;
    turns: TranscriptTurn[];
}

/** Turns grouped per user prompt; work before the first prompt is a section numbered 0. */
export function sectionsOf(turns: readonly TranscriptTurn[]): Section[] {
    const sections: Section[] = [];

    for (const [index, turn] of turns.entries()) {
        const current = sections.at(-1);

        // A delivered peer message, task result or Esc marker stays inside the prompt it arrived during.
        if (turn.role === "user" && !isHarnessDeliveryText(turn.text)) {
            sections.push({ number: index + 1, index, turnId: turn.id, label: promptLabel(turn.text), turns: [turn] });
            continue;
        }

        if (!current) {
            sections.push({ number: 0, index, turnId: turn.id, label: "Before the first prompt", turns: [turn] });
            continue;
        }

        current.turns.push(turn);
    }

    return sections;
}

interface Call extends PricedCallInput {
    section: number;
}

/** One section without its turns: what the per-prompt row needs, folded as the turns arrive. */
interface SectionSummary {
    number: number;
    index: number;
    turnId: string;
    label: string;
    /** The section's first turn's time (null when that turn has none). */
    firstAt: string | null;
    /** The last time any of its turns recorded. */
    lastAt: string | null;
    toolCount: number;
    errorCount: number;
}

function addCall(totals: TokenTotals, call: Call, cost: number | null): void {
    totals.inputTokens += call.input;
    totals.outputTokens += call.output;
    totals.cacheReadTokens += call.cacheRead;
    totals.cacheWriteTokens += call.cacheWrite;
    totals.reasoningTokens += call.reasoning;
    totals.modelCalls += 1;

    if (cost === null) {
        totals.costUsd = null;
    } else if (totals.costUsd !== null) {
        totals.costUsd += cost;
    }
}

/** Tokens that cost real money, for ranking an unpriced session: cache reads are a tenth of input. */
function billableTokens(turn: TokenTotals): number {
    return turn.inputTokens + turn.cacheWriteTokens + turn.outputTokens;
}

/**
 * `buildTurnCosts` one turn at a time, holding only one summary per prompt and the envelope calls, never the turns:
 * the insights of a multi-GB session feed it page by page. With a native scan, calls come from the file (one per
 * `message.id`, thinking-only calls included) and a call belongs to the section whose first line comes at or before
 * it; otherwise each assistant turn's envelope usage is one call.
 */
export class TurnCostFold {
    private readonly sections: SectionSummary[] = [];
    private readonly envelopeCalls: Call[] = [];
    private position = 0;

    constructor(private readonly options: Omit<TurnCostOptions, "turns">) {}

    add(turn: TranscriptTurn): void {
        const index = this.position;
        this.position += 1;
        let current = this.sections.at(-1);

        // A delivered peer message, task result or Esc marker stays inside the prompt it arrived during.
        if (turn.role === "user" && !isHarnessDeliveryText(turn.text)) {
            current = this.open({ number: index + 1, index, turn, label: promptLabel(turn.text) });
        } else if (!current) {
            current = this.open({ number: 0, index, turn, label: "Before the first prompt" });
        }

        if (turn.at) {
            current.lastAt = turn.at;
        }

        current.toolCount += turn.tools.length;
        current.errorCount += turn.tools.filter(isFailedTool).length;

        if (turn.role !== "user" && turn.usage) {
            this.envelopeCalls.push({
                section: this.sections.length - 1,
                model: this.options.defaultModel ?? null,
                at: turn.at,
                input: turn.usage.inputTokens ?? 0,
                output: turn.usage.outputTokens ?? 0,
                cacheRead: turn.usage.cacheReadTokens ?? 0,
                cacheWrite: 0,
                reasoning: turn.usage.reasoningTokens ?? 0,
            });
        }
    }

    result(): TurnCostResult {
        const sections = this.sections;
        const perSection = sections.map(() => ({ totals: emptyTotals(), models: new Set<string>(), context: 0 }));
        const totals = emptyTotals();
        let priced = true;

        for (const call of this.calls()) {
            const cost = usesTokens(call) ? this.options.price(call) : 0;

            if (cost === null) {
                priced = false;
            }

            const slot = perSection[call.section];

            if (!slot) {
                continue;
            }

            addCall(slot.totals, call, cost);
            addCall(totals, call, cost);

            // A call that records only output or reasoning has no prompt size; the last measured one stays.
            const context = call.input + call.cacheRead + call.cacheWrite;
            if (context > 0) {
                slot.context = context;
            }

            if (call.model) {
                slot.models.add(shortModel(call.model));
            }
        }

        const turns: TurnCost[] = sections.map((section, i) => {
            const first = millis(section.firstAt);
            const last = millis(section.lastAt);
            const slot = perSection[i] ?? { totals: emptyTotals(), models: new Set<string>(), context: 0 };
            return {
                ...slot.totals,
                number: section.number,
                index: section.index,
                turnId: section.turnId,
                label: section.label,
                at: section.firstAt,
                durationMs: first !== null && last !== null && last > first ? last - first : null,
                models: [...slot.models],
                toolCount: section.toolCount,
                errorCount: section.errorCount,
                contextTokens: slot.context,
                rank: null,
            };
        });

        const measure = (turn: TurnCost): number => (priced ? (turn.costUsd ?? 0) : billableTokens(turn));
        const ranked = turns
            .map((turn, position) => ({ position, value: measure(turn) }))
            .filter((entry) => entry.value > 0)
            .sort((a, b) => b.value - a.value || a.position - b.position)
            .slice(0, EXPENSIVE_TURNS);

        for (const [rank, entry] of ranked.entries()) {
            const turn = turns[entry.position];

            if (turn) {
                turn.rank = rank + 1;
            }
        }

        return { turns, totals, priced };
    }

    private open(input: { number: number; index: number; turn: TranscriptTurn; label: string }): SectionSummary {
        const section: SectionSummary = {
            number: input.number,
            index: input.index,
            turnId: input.turn.id,
            label: input.label,
            firstAt: input.turn.at ?? null,
            lastAt: null,
            toolCount: 0,
            errorCount: 0,
        };
        this.sections.push(section);
        return section;
    }

    /** Every model call with its section: the native scan's when it knows every section's first line. */
    private calls(): Call[] {
        const native = this.options.native;
        const starts = native ? this.sections.map((section) => native.ordinals.get(section.turnId)) : [];

        if (native && starts.length > 0 && starts.every((start) => start !== undefined)) {
            const known = starts as number[];
            let section = 0;
            // Sections and calls are both in file order: the last start at or before a call owns it.
            return native.calls.map((call) => {
                while (section + 1 < known.length && (known[section + 1] ?? Number.POSITIVE_INFINITY) <= call.ordinal) {
                    section += 1;
                }

                return { ...call, section };
            });
        }

        return this.envelopeCalls;
    }
}

/** Per-prompt tokens and cost, with the `EXPENSIVE_TURNS` most expensive ranked 1.. */
export function buildTurnCosts(options: TurnCostOptions): TurnCostResult {
    const fold = new TurnCostFold(options);

    for (const turn of options.turns) {
        fold.add(turn);
    }

    return fold.result();
}

export interface ToolStatsOptions {
    turns: readonly TranscriptTurn[];
    native?: NativeScan | null;
}

interface Measured {
    ms: number;
    exact: boolean;
}

/** Exact from the native file's result line when both ends are known; else the gap to the next entry. */
function durationOf(options: {
    toolId: string;
    turnAt: string | null;
    nextAt: string | null;
    native?: NativeScan | null;
}): Measured | null {
    const timing = options.native?.toolTimings.get(options.toolId);
    const started = millis(timing?.startedAt);
    const ended = millis(timing?.endedAt);

    if (started !== null && ended !== null && ended >= started) {
        return { ms: ended - started, exact: true };
    }

    const at = millis(options.turnAt);
    const next = millis(options.nextAt);

    if (at !== null && next !== null && next >= at && next - at < MAX_TOOL_GAP_MS) {
        return { ms: next - at, exact: false };
    }

    return null;
}

/** A turn with tools, waiting for the time of the next timestamped turn (its tools' upper-bound duration). */
interface WaitingTurn {
    position: number;
    /** `turn.index` when the turn carries its session-wide index, else its position in the feed. */
    index: number;
    at: string | null;
    tools: TranscriptTurn["tools"];
}

type ToolStatSlot = ToolStat & { anyEstimate: boolean };

/**
 * `buildToolStats` one turn at a time. A turn's tools are measured once the next timestamped turn arrives, so only the
 * turns since the last timestamp are held, never the whole transcript.
 */
export class ToolStatsFold {
    private readonly stats = new Map<string, ToolStatSlot>();
    private waiting: WaitingTurn[] = [];
    private position = 0;

    constructor(private readonly native?: NativeScan | null) {}

    add(turn: TranscriptTurn): void {
        const position = this.position;
        this.position += 1;

        if (turn.at !== null && turn.at !== undefined) {
            for (const waiting of this.waiting) {
                this.measure(waiting, turn.at, false);
            }

            this.waiting = [];
        }

        if (turn.tools.length > 0) {
            this.waiting.push({ position, index: turn.index ?? position, at: turn.at, tools: turn.tools });
        }
    }

    result(): ToolStat[] {
        const last = this.position - 1;

        for (const waiting of this.waiting) {
            this.measure(waiting, null, waiting.position === last);
        }

        this.waiting = [];
        return [...this.stats.values()]
            .map(({ anyEstimate, ...stat }) => ({
                ...stat,
                failureRate: stat.count > 0 ? stat.failures / stat.count : 0,
                timing: anyEstimate ? ("upper-bound" as const) : ("exact" as const),
            }))
            .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
    }

    private measure(turn: WaitingTurn, nextAt: string | null, isLast: boolean): void {
        for (const tool of turn.tools) {
            const stat = this.stats.get(tool.name) ?? {
                name: tool.name,
                count: 0,
                failures: 0,
                failureRate: 0,
                totalMs: 0,
                slowestMs: null,
                slowestToolId: null,
                slowestTurnIndex: null,
                timing: "exact" as const,
                anyEstimate: false,
            };
            stat.count += 1;

            if (isFailedTool(tool)) {
                stat.failures += 1;
            }

            const pending = tool.result === null && isLast;
            const measured = pending
                ? null
                : durationOf({ toolId: tool.id, turnAt: turn.at, nextAt, native: this.native });

            if (measured) {
                stat.totalMs += measured.ms;
                stat.anyEstimate ||= !measured.exact;

                if (stat.slowestMs === null || measured.ms > stat.slowestMs) {
                    stat.slowestMs = measured.ms;
                    stat.slowestToolId = tool.id;
                    stat.slowestTurnIndex = turn.index;
                }
            }

            this.stats.set(tool.name, stat);
        }
    }
}

/** Per tool name: calls, failures, total and slowest duration. Most used first. */
export function buildToolStats(options: ToolStatsOptions): ToolStat[] {
    const fold = new ToolStatsFold(options.native);

    for (const turn of options.turns) {
        fold.add(turn);
    }

    return fold.result();
}
