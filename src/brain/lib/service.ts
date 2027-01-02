import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import type { StartedBy } from "@genesiscz/utils/ai/consent/types";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { parseSince, parseUntil } from "@genesiscz/utils/date";
import { resolveVaultRoot } from "@genesiscz/utils/obsidian/config";
import { expandTilde } from "@genesiscz/utils/paths";
import type { z } from "zod";
import { type AnswerModel, modelHere, type WrittenAnswer, writeAnswer } from "./answer";
import { type BrainMethodName, brainMethods } from "./api";
import { type AskDeps, askForAnswer, askSources, type BrainSources, type Question } from "./ask";
import { type BrainNote, readNotes, STYLE_NOTE, startNotes } from "./notes";
import { accessOf, type BrainConfig, brainDocument, closedTo } from "./settings";
import { brainSources } from "./sources";
import { notesSource } from "./sources/notes";
import { BrainRefusal, type Reader, SOURCE_IDS, type SourceId } from "./types";

type Params<M extends BrainMethodName> = z.output<(typeof brainMethods)[M]["params"]>;
export type BrainResults = { [M in BrainMethodName]: z.output<(typeof brainMethods)[M]["result"]> };

export interface BrainDeps {
    reader: Reader;
    /** The page that asks. Absent: this process knows who started it. */
    startedBy?: StartedBy;
    document?: ReturnType<typeof brainDocument>;
    sources?: (folder: string | undefined) => BrainSources;
    model?: AnswerModel;
    vault?: () => string | null;
    now?: Date;
}

function dayOf(value: string | undefined, read: (value: string) => Date | null): Date | null {
    if (value === undefined) {
        return null;
    }

    const day = read(value);

    if (day === null) {
        throw new BrainRefusal(`"${value}" is no day.`, "Write 2026-12-01 or an ISO time.");
    }

    return day;
}

export class Brain {
    private readonly document;

    constructor(private readonly deps: BrainDeps) {
        this.document = deps.document ?? brainDocument();
    }

    async call<M extends BrainMethodName>(method: M, raw: unknown): Promise<BrainResults[M]> {
        const parsed = brainMethods[method].params.safeParse(raw ?? {});

        if (!parsed.success) {
            const issue = parsed.error.issues[0];
            throw new BrainRefusal(`${issue?.path.join(".") || method}: ${issue?.message ?? "does not fit"}`);
        }

        const run = this.methods[method] as (params: unknown) => Promise<BrainResults[M]>;
        return run(parsed.data);
    }

    private readonly methods: { [M in BrainMethodName]: (params: Params<M>) => Promise<BrainResults[M]> } = {
        ask: (params) => askSources(this.question(params), this.askDeps()),
        answer: async (params) => {
            // The asker keeps his own passages; a model reads only what an agent may read, also when the owner asks.
            const { shown, read } = await askForAnswer(this.question(params), this.askDeps());
            const model = this.deps.model ?? modelHere;
            const answer: WrittenAnswer = await writeAnswer(
                { read, shown, startedBy: this.deps.startedBy },
                model,
                this.deps.now
            );
            return { found: shown, answer };
        },
        notes: async ({ only }) => {
            const config = this.document.read();
            const closed = closedTo(config, "notes", this.sourcesOf(config).notes, this.deps.reader);

            if (closed === "off" && this.deps.reader === "owner") {
                // His own switch is no failure for him: the page says it and shows the switch.
                return { folder: config.folder ?? null, notes: [], empty: [], left: [], off: true };
            }

            if (closed === "off") {
                throw new BrainRefusal(
                    "The owner turned his notes off.",
                    `He turns them on: ${toolCommand("brain", "use", "notes", "--on", "true")}`
                );
            }

            if (closed === "withheld") {
                throw new BrainRefusal("The owner did not let a model read his notes.");
            }

            const read = config.folder === undefined ? null : readNotes(config.folder);

            if (read === null) {
                return { folder: null, notes: [], empty: [], left: [] };
            }

            const part = only?.toLowerCase();
            return {
                ...read,
                notes:
                    part === undefined
                        ? read.notes
                        : read.notes.filter(({ name }) => name.toLowerCase().includes(part)),
            };
        },
        sources: async () => {
            const config = this.document.read();
            return SOURCE_IDS.map((id) => this.rowOf(id, config));
        },
        use: async ({ source, on, models, ownerSaid }) => {
            if (on === undefined && models === undefined) {
                throw new BrainRefusal("Say what changes: --on or --models, true or false.");
            }

            if (on === true || models === true) {
                this.ownerOnly(ownerSaid, "opens a source");
            }

            return this.document.mutate((config) => {
                config.sources[source] = {
                    ...(Object.hasOwn(config.sources, source) ? config.sources[source] : {}),
                    ...(on === undefined ? {} : { on }),
                    ...(models === undefined ? {} : { models }),
                    ...(ownerSaid === undefined ? {} : { said: ownerSaid }),
                };
                return this.rowOf(source, config);
            });
        },
        start: async ({ folder, ownerSaid }) => {
            this.ownerOnly(ownerSaid, "says where his notes are");
            const target = folder === undefined ? this.folderInVault() : resolve(expandTilde(folder));
            const made = startNotes(target);
            await this.document.mutate((config) => {
                config.folder = target;
            });
            return { folder: target, made };
        },
    };

    private sourcesOf(config: BrainConfig): BrainSources {
        return (this.deps.sources ?? brainSources)(config.folder);
    }

    private rowOf(id: SourceId, config: BrainConfig): BrainResults["use"] {
        const source = this.sourcesOf(config)[id];
        return {
            id,
            label: source.label,
            reads: source.reads,
            ...accessOf(config, id, source),
            said: (Object.hasOwn(config.sources, id) ? config.sources[id]?.said : undefined) ?? null,
        };
    }

    private question({ question, sources, since, until, limit }: Params<"ask">): Question {
        return {
            question,
            since: dayOf(since, parseSince),
            until: dayOf(until, parseUntil),
            ...(sources === undefined ? {} : { sources }),
            ...(limit === undefined ? {} : { limit }),
        };
    }

    private askDeps(): AskDeps {
        const config = this.document.read();
        return {
            sources: this.sourcesOf(config),
            config,
            reader: this.deps.reader,
            ...(this.deps.now === undefined ? {} : { now: this.deps.now }),
        };
    }

    private ownerOnly(ownerSaid: string | undefined, act: string): void {
        if (this.deps.reader === "model" && ownerSaid === undefined) {
            throw new BrainRefusal(`Only the owner ${act}.`, "Ask him, and pass his words with --owner-said.");
        }
    }

    private folderInVault(): string {
        const vault = (this.deps.vault ?? resolveVaultRoot)();

        if (vault === null || !existsSync(vault)) {
            throw new BrainRefusal(
                "No vault is known on this Mac.",
                `Name a folder: ${toolCommand("brain", "start", "--folder", "<path>")}`
            );
        }

        return join(vault, "Brain");
    }
}

/** The notes of the owner that a model may read. None: he wrote none, or they are closed to models. */
function openNotes(document: ReturnType<typeof brainDocument>): readonly BrainNote[] {
    const config = document.read();

    if (config.folder === undefined || closedTo(config, "notes", notesSource(config.folder), "model") !== null) {
        return [];
    }

    return readNotes(config.folder)?.notes ?? [];
}

/** Whether the owner wrote notes that a model may read, for a brief that points an agent at them. */
export function hasNotes(document = brainDocument()): boolean {
    return openNotes(document).length > 0;
}

const FOR_A_READER = 4_000;

/**
 * His goals, what is his and who the people are, for a model that looks for his tasks in what others wrote. How he writes
 * is left out, because that model writes nothing. A note that does not fit is cut at the end of a line.
 */
export function notesForReader(document = brainDocument()): string {
    let said = "";

    for (const { name, text } of openNotes(document)) {
        if (name === STYLE_NOTE) {
            continue;
        }

        const next = `${said === "" ? "" : "\n\n"}${text.trim()}`;

        if (said.length + next.length > FOR_A_READER) {
            const part = next.slice(0, FOR_A_READER - said.length);
            return `${said}${part.slice(0, Math.max(part.lastIndexOf("\n"), 0))}`.trim();
        }

        said += next;
    }

    return said;
}
