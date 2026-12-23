import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { withFileLock } from "@genesiscz/utils/storage/file-lock";
import { z } from "zod";

const { log } = logger.scoped("meetings-shared-voices");

const FILE = "voices-apart.json";
const LOCK_WAIT_MS = 10_000;

const placeSchema = z.object({
    meeting: z.string().min(1),
    voice: z.string().min(1),
    /** A line of the voice. It finds the voice again when a later run gives it another id. */
    atSec: z.number(),
});
const pairSchema = z.object({ voices: z.tuple([placeSchema, placeSchema]), at: z.string() });
type Pair = z.infer<typeof pairSchema>;
/** `loose`, so a newer build's keys survive a write of this one. */
const fileSchema = z.object({ version: z.literal(1), pairs: z.array(pairSchema) }).loose();

/** A voice of a meeting, by its id and the lines it speaks. */
export interface VoicePlace {
    readonly meeting: string;
    readonly voice: string;
    readonly atSec: number;
    /** Whether the voice speaks at a second of its meeting. */
    readonly speaksAt?: (atSec: number) => boolean;
}

function isPlace(place: z.infer<typeof placeSchema>, voice: VoicePlace): boolean {
    return place.meeting === voice.meeting && (place.voice === voice.voice || voice.speaksAt?.(place.atSec) === true);
}

function names({ voices: [one, other] }: Pair, a: VoicePlace, b: VoicePlace): boolean {
    return (isPlace(one, a) && isPlace(other, b)) || (isPlace(one, b) && isPlace(other, a));
}

/**
 * The voices of different meetings that a person said are not the same, `<genesis-tools>/meetings/voices-apart.json`. It
 * is no cache: nothing can work a person's statement out again.
 */
export class VoicesApart {
    readonly file: string;

    constructor(private readonly root: string) {
        this.file = join(root, FILE);
    }

    /** A file that does not read stops the caller: to go on would join voices that somebody told apart. */
    private read(): z.infer<typeof fileSchema> {
        return existsSync(this.file)
            ? fileSchema.parse(SafeJSON.parse(readFileSync(this.file, "utf8"), { strict: true }))
            : { version: 1, pairs: [] };
    }

    /** Every voice that a statement names. A voice whose lines are decided by now is found only here. */
    places(): VoicePlace[] {
        return this.read().pairs.flatMap(({ voices }) => voices);
    }

    check(): (a: VoicePlace, b: VoicePlace) => boolean {
        const { pairs } = this.read();
        return (a, b) => pairs.some((pair) => names(pair, a, b));
    }

    /**
     * Whether a voice is told apart from some voice of `meeting`, for the samples that the meeting compares with.
     * Undefined without such a statement, so no sample is looked up for nothing.
     */
    from(meeting: string): ((voice: VoicePlace) => boolean) | undefined {
        const others = this.read().pairs.flatMap(({ voices: [one, other] }) => [
            ...(one.meeting === meeting ? [other] : []),
            ...(other.meeting === meeting ? [one] : []),
        ]);
        return others.length > 0 ? (voice) => others.some((place) => isPlace(place, voice)) : undefined;
    }

    /** Runs `work` with the statements of this moment, and no other one is saved until it ends. */
    async holding<T>(work: (apart: (a: VoicePlace, b: VoicePlace) => boolean) => Promise<T>): Promise<T> {
        return withFileLock(this.lock, async () => work(this.check()), LOCK_WAIT_MS);
    }

    private get lock(): string {
        return join(this.root, `${FILE}.lock`);
    }

    /** Tells `voice` apart from each of `others`, or takes that back. Answers how many statements changed. */
    async set(voice: VoicePlace, others: readonly VoicePlace[], apart: boolean): Promise<number> {
        return withFileLock(
            this.lock,
            async () => {
                const file = this.read();
                const said = (other: VoicePlace) => file.pairs.some((pair) => names(pair, voice, other));
                const fresh = apart ? others.filter((other) => !said(other)) : [];
                const kept = apart
                    ? file.pairs
                    : file.pairs.filter((pair) => !others.some((other) => names(pair, voice, other)));
                const changed = fresh.length + file.pairs.length - kept.length;
                if (changed > 0) {
                    const place = ({ meeting, voice: id, atSec }: VoicePlace) => ({ meeting, voice: id, atSec });
                    const at = new Date().toISOString();
                    const pairs = [
                        ...kept,
                        ...fresh.map((other): Pair => ({ voices: [place(voice), place(other)], at })),
                    ];
                    atomicWriteFileSync(this.file, SafeJSON.stringify({ ...file, pairs }, { strict: true }), {
                        mode: 0o600,
                    });
                    log.info({ changed, apart }, "voices of other meetings were told apart or joined again");
                }

                return changed;
            },
            LOCK_WAIT_MS
        );
    }
}
