import { openProject } from "@app/recorder/lib/edit";
import type { EditOp, EditProject } from "@genesiscz/utils/recording-editor/project";
import type { CaptionChoice } from "../caption-choice";
import { type Clip, readClip } from "../clip";
import { acceptProposals, proposeAndGuard, proposeForMovie } from "../clip-proposals";
import { planOps, redoStep, undoStep } from "../clip-state";
import { type Box, readFacts } from "../facts";
import type { ClipLook } from "../look";
import type { ParamValues } from "../params";
import { cutOps } from "../pieces";
import { readProposals } from "../proposals";
import { correctWords, lineFix, planCorrection, replaceFix } from "../recorrect";
import type { LayoutId } from "../scenes/layouts";
import { writeOps } from "../write-ops";
import { captionChange } from "./captions";
import { type Changed, type ChangeOptions, makeChange, withOps } from "./change";
import { type CheckReport, checkClipPicture } from "./checks";
import { allowFinding } from "./checks/saved";
import type { AskedRange } from "./clock";
import { describeClip, type EffectRow, effectRow } from "./describe";
import { differenceOf } from "./diff";
import { fixFindings } from "./fixing";
import { readLastState } from "./last-state";
import { type LayoutWish, layoutChange, sceneChange, snapTo } from "./layouts";
import { comparisonOf, moviePartOf, type StripInput, stillOf, stripOf } from "./looks";
import { opsHelp } from "./ops-help";
import { removalOf } from "./removal";
import { soundOf } from "./sound";
import { spokenLines } from "./spoken";
import { trimTo } from "./trimming";
import { previewOf, type TuningChange, takeOut, tuning, writeTuning } from "./tuning";
import { type TextOptions, textOps } from "./writing";

const round = (value: number) => Math.round(value * 100) / 100;
const listOf = (value: string | readonly string[]) => (typeof value === "string" ? [value] : [...value]);
export const NO_WORDS =
    "No words: nobody wrote down the words of this clip. Its source has no captions, and a transcription on this Mac needs the owner's yes. Work without words: sound() shows where somebody talks";

/** One clip to look at and to change. It holds no state: each call reads the files, so the window and it never disagree. */
export class AgentClip {
    constructor(readonly id: string) {}

    get clip(): Clip {
        return readClip(this.id);
    }

    get movieFile(): string {
        return this.clip.movie;
    }

    private async edit(): Promise<EditProject> {
        return (await openProject(this.clip.movie)).project;
    }

    async info() {
        return describeClip(this.clip, await this.edit());
    }

    still(at: number, options: { source?: boolean; width?: number } = {}) {
        return stillOf({ ...options, atSec: at, clip: this.clip });
    }

    strip(options: Omit<StripInput, "clip" | "project" | "signal"> = {}) {
        return stripOf({ ...options, clip: this.clip });
    }

    movie(options: AskedRange = {}) {
        return moviePartOf({ ...options, clip: this.clip });
    }

    sound(options: AskedRange = {}) {
        return soundOf({ ...options, clip: this.clip });
    }

    async words({ from = 0, to = Number.POSITIVE_INFINITY }: { from?: number; to?: number } = {}) {
        const lines = spokenLines(this.clip.movie, await this.edit());

        return (lines ?? [])
            .filter((line) => line.toSec > from && line.fromSec < to)
            .map(({ n, fromSec, toSec, text, fixed }) => ({
                n,
                from: round(fromSec),
                to: round(toSec),
                text,
                ...(fixed ? { fixed } : {}),
            }));
    }

    async fixWords(n: number, text: string, { always, ...options }: ChangeOptions & { always?: boolean } = {}) {
        const { ops, say } = await lineFix(this.clip.movie, n, text);
        return this.correct(ops, say, { ...options, always });
    }

    /** Corrects a word or a phrase everywhere in this clip, whole words only, and says how many places it was. */
    async replaceWords(
        find: string,
        replace: string,
        { always, ...options }: ChangeOptions & { always?: boolean } = {}
    ): Promise<Changed & { replaced: number }> {
        const { ops, say, replaced } = await replaceFix(this.clip.movie, find, replace);
        return { ...(await this.correct(ops, say, { ...options, always })), replaced };
    }

    /** A correction of words builds every effect that shows them again, as one step (recorrect.ts). */
    private correct(ops: EditOp[], did: string, { always, ...options }: ChangeOptions & { always?: boolean }) {
        const { movie } = this.clip;
        return makeChange({
            clip: this.clip,
            did,
            options,
            preview: async (project) => {
                const { plan, state } = await planCorrection(movie, ops, did);
                return withOps(state && plan ? planOps(state, plan) : ops)(project);
            },
            write: async () => (await correctWords(movie, ops, { say: did, always })).warnings,
        });
    }

    async effects({ state = "all" }: { state?: "all" | "in" | "offered" } = {}): Promise<EffectRow[]> {
        const { movie } = this.clip;
        const known = readProposals(movie) ?? (readFacts(movie) ? await proposeForMovie(movie) : undefined);

        if (!known) {
            throw new Error("The clip was not scanned yet, so no effect knows where to stand. Run scan() first");
        }

        const wanted: Record<typeof state, (row: EffectRow) => boolean> = {
            all: (row) => row.state !== "dropped",
            in: (row) => row.state === "in the clip",
            offered: (row) => row.state === "offered",
        };
        return known.proposals.map(effectRow).filter(wanted[state]);
    }

    /** Takes offered effects into the clip as one change. An agent is no person: it teaches the taste nothing. */
    take(ids: string | readonly string[], options: ChangeOptions = {}): Promise<Changed> {
        const names = listOf(ids);
        const { movie } = this.clip;
        const plan = tuning.take(names);
        return makeChange({
            clip: this.clip,
            did: plan.did,
            options,
            preview: previewOf(movie, plan),
            write: async () => (await acceptProposals(movie, names, { by: "prepare" })).warnings,
        });
    }

    /** Takes effects out, or single things of the edit by their ids: a text, a zoom, a layer. */
    async remove(ids: string | readonly string[], options: ChangeOptions = {}): Promise<Changed> {
        const names = listOf(ids);
        const ops = removalOf(await this.edit(), names);

        if (ops) {
            return this.apply(ops, options, `took ${names.join(", ")} out`);
        }

        const { movie } = this.clip;
        const plan = tuning.remove(names);
        return makeChange({
            clip: this.clip,
            did: plan.did,
            options,
            preview: previewOf(movie, plan),
            write: () => takeOut(movie, names),
        });
    }

    /** One change by the controls: of an effect, of its condition or of the big switches. */
    tune(plan: TuningChange, options: ChangeOptions = {}): Promise<Changed> {
        const { movie } = this.clip;
        return makeChange({
            clip: this.clip,
            did: plan.did,
            options,
            preview: previewOf(movie, plan),
            write: writeTuning(movie, plan),
        });
    }

    add(effect: string, { at, still, dry, ...values }: { at: number } & ChangeOptions & ParamValues) {
        return this.tune(tuning.add(effect, at, values), { still, dry });
    }

    setLook({ still, dry, ...look }: Partial<ClipLook> & ChangeOptions) {
        return this.tune(tuning.look(look), { still, dry });
    }

    /** Any operation of the editor. */
    apply(ops: EditOp[], options: ChangeOptions = {}, did?: string): Promise<Changed> {
        const { movie } = this.clip;
        const say = did ?? ops.map((op) => op.op).join(", ");
        return makeChange({
            clip: this.clip,
            did: say,
            options,
            preview: withOps(ops),
            write: () => writeOps(movie, ops, say),
        });
    }

    async text(text: string, options: TextOptions = {}): Promise<Changed> {
        const { still, dry } = options;
        return this.apply(await textOps(this.clip, text, options), { still, dry }, `wrote "${text}"`);
    }

    /** The first and the last second, also outside of what is loaded: then every second of the clip moves. */
    trim(range: { from?: number; to?: number }, options: ChangeOptions = {}): Promise<Changed> {
        return trimTo({ clipId: this.id, range, options, refresh: () => this.refresh() });
    }

    /** Says where the webcam stands, or with null that there is none, and lays the clip out by it. */
    async webcam(box: Box | null, { at, still, dry }: { at?: number } & ChangeOptions = {}): Promise<Changed> {
        const { movie } = this.clip;
        const camera = box && (await snapTo(movie, box, at));
        const change = await layoutChange(movie, undefined, { at, boxes: { camera } });
        const did = box ? "laid the clip out with the webcam that you named" : "laid the clip out without a webcam";
        return this.tune({ ...change, did }, { still, dry });
    }

    async layout(
        layout: LayoutId | "auto",
        { still, dry, ...wish }: LayoutWish & ChangeOptions = {}
    ): Promise<Changed> {
        return this.tune(await layoutChange(this.clip.movie, layout, wish), { still, dry });
    }

    captions(choice: CaptionChoice, options?: ChangeOptions): Promise<Changed> {
        return this.tune(captionChange(choice), options);
    }

    scene(at: number, there: boolean, options?: ChangeOptions): Promise<Changed> {
        return this.tune(sceneChange(at, there), options);
    }

    cut(from: number, to: number, options: ChangeOptions = {}): Promise<Changed> {
        return this.apply(cutOps(from, to), options, `cut ${from} to ${to} s out`);
    }

    private step(did: string, step: (movie: string) => Promise<unknown>, still?: boolean): Promise<Changed> {
        const { movie } = this.clip;
        return makeChange({
            clip: this.clip,
            did,
            options: { still },
            write: async () => {
                await step(movie);
                await this.refresh();
                return [];
            },
        });
    }

    undo({ still }: { still?: boolean } = {}): Promise<Changed> {
        return this.step("undo", undoStep, still);
    }

    redo({ still }: { still?: boolean } = {}): Promise<Changed> {
        return this.step("redo", redoStep, still);
    }

    /** Before and after the last change, at the seconds where they differ. */
    async compare(options: { from?: number; to?: number; frames?: number } = {}) {
        const last = readLastState(this.id);

        if (!last) {
            throw new Error("Nothing was changed yet, so there is no before");
        }

        const clip = this.clip;
        const after = await this.edit();
        const { changes, where } = differenceOf(last.edit, after);

        if (changes.length === 0) {
            return { did: last.what, changed: ["nothing"] };
        }

        const from = options.from ?? Math.max(0, (where?.fromSec ?? 0) - 0.3);
        const to = options.to ?? Math.min(clip.durationSec, (where?.toSec ?? clip.durationSec) + 0.3);
        const picture = await comparisonOf({ clip, before: last.edit, after, from, to, frames: options.frames });
        return { did: last.what, changed: changes, ...picture };
    }

    async check(): Promise<CheckReport> {
        return checkClipPicture({ clip: this.clip, project: await this.edit() });
    }

    fix(ids: string | readonly string[], options: ChangeOptions = {}): Promise<Changed> {
        return fixFindings(this, listOf(ids), options);
    }

    allow(id: string, why: string) {
        allowFinding(this.id, id, why);
        return { allowed: id, why };
    }

    ops(name?: string): string {
        return opsHelp(name);
    }

    /** The offers are placed on the edit as it stands, so they are worked out again after each change. */
    async refresh(): Promise<void> {
        if (readFacts(this.clip.movie)) {
            await proposeForMovie(this.clip.movie);
        }
    }

    async propose(): Promise<EffectRow[]> {
        await proposeAndGuard(this.clip.movie);
        return this.effects();
    }
}
