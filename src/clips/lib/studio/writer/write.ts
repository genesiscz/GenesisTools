import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { logger } from "@genesiscz/utils/logger";
import { checkVideo } from "../check";
import { TRY_VOICES } from "../science";
import { setScript } from "../script";
import { addFact, addSource, type LoadPage, siteOf } from "../sources";
import { changeVideo, readVideo, sourceText } from "../store";
import type { StudioVideo } from "../types";
import { voiceNameFor } from "../voice-model";
import { type Call, type ModelDoor, totalOf } from "./door";
import { formFaults } from "./form";
import { passagesFor } from "./pages";
import {
    factsAsk,
    factsSchema,
    pickAsk,
    pickSchema,
    type ScriptAnswer,
    scriptAsk,
    scriptSchema,
    searchAsk,
    searchSchema,
} from "./prompts";
import { type Draft, draftOf, provedScenes, withPlainPictures } from "./script-draft";
import { ranked, type SearchDriver, searchAll } from "./search";
import { freshState, readWriterState, saveWriterState, type WriterState } from "./state";

const { log } = logger.scoped("clips-studio-writer");

const PAGES = { least: 3, enough: 5, most: 6 };
const SCRIPT_TRIES = 4;
const FACTS_WANTED = 8;

export interface WriteRequest {
    videoId: string;
    door: ModelDoor;
    drivers: readonly SearchDriver[];
    load: LoadPage;
    language?: string;
    notes?: string;
    /** Write the script anew although the video has one. The pages and the facts stay. */
    again?: boolean;
    signal?: AbortSignal;
    onStep?: (message: string) => void;
}

export interface WriteAnswer {
    video: string;
    revision: number;
    seconds: number;
    sentences: Array<{ id: string; say: string; sayAs: string | null; drawings: string[]; faults: string[] }>;
    sources: Array<{ id: string; site: string; url: string }>;
    facts: number;
    /** What it wanted to say and no page carries. */
    unproved: string[];
    /** What is still not as a short should be. */
    faults: string[];
    refusedPages: WriterState["refused"];
    used: ReturnType<typeof totalOf> & { model: string; account: string };
}

export async function writeScript(request: WriteRequest): Promise<WriteAnswer> {
    const { videoId, notes, again = false } = request;
    let video = await inLanguage(videoId, request.language);
    const saved = readWriterState(videoId);

    if (video.scenes.length > 0 && !again && !(saved && !saved.scriptDone)) {
        throw new Error(
            `The video has a script already (revision ${video.revision}). Write it anew with --again; the pages and facts stay.`
        );
    }

    const state = saved ?? freshState(notes ?? "");
    state.notes = notes ?? state.notes;
    state.scriptDone = false;
    const keep = () => saveWriterState(videoId, state);
    const ask: Ask = async (asked) => {
        const { object, call } = await request.door.ask({ ...asked, signal: request.signal });
        state.calls.push(call);
        keep();
        return object;
    };

    video = await findPages(request, state, ask, keep);
    video = await takeFacts(request, state, ask, keep);
    const draft = await draftScript(request, state, ask);
    video = await setScript({
        videoId,
        revision: readVideo(videoId).revision,
        change: { scenes: draft.scenes },
    });
    state.scriptDone = true;
    keep();
    return answerOf(video, state, request.door);
}

type Ask = <S extends Parameters<ModelDoor["ask"]>[0]["schema"]>(asked: {
    step: string;
    system: string;
    prompt: string;
    schema: S;
}) => Promise<import("zod").z.output<S>>;

async function inLanguage(videoId: string, language?: string): Promise<StudioVideo> {
    const video = readVideo(videoId);

    if (!language || language === video.series.language) {
        return video;
    }

    const name = voiceNameFor(video.series.voice, language);

    if (!name) {
        throw new Error(
            video.series.voice.provider === "macos"
                ? `There is no voice for ${language}. The writer writes in: ${Object.keys(TRY_VOICES).join(", ")}`
                : `The voice of this video does not speak ${language}. Choose another voice first`
        );
    }

    return changeVideo(videoId, {
        change: (now) => ({ ...now, series: { ...now.series, language, voice: { ...now.series.voice, name } } }),
    });
}

const sitesOf = (video: StudioVideo) => new Set(video.sources.map(({ site }) => site));
const enoughPages = (video: StudioVideo) => video.sources.length >= PAGES.enough && sitesOf(video).size >= PAGES.least;

async function findPages(
    { videoId, drivers, load, signal, onStep }: WriteRequest,
    state: WriterState,
    ask: Ask,
    keep: () => void
): Promise<StudioVideo> {
    let video = readVideo(videoId);

    if (state.factsDone || enoughPages(video)) {
        return video;
    }

    if (state.picked.length === 0) {
        onStep?.("Looking for pages");
        const plan = await ask({ step: "search", schema: searchSchema, ...searchAsk(video, state.notes) });
        const { found, failed } = await searchAll({ drivers, queries: plan.queries.slice(0, 6), signal });
        const addresses = plan.addresses.slice(0, 8).map(({ url, title }) => ({ url, title, snippet: "" }));
        const candidates = ranked([...addresses, ...found]).slice(0, 40);
        state.queries = plan.queries;
        state.refused.push(...failed.map((why) => ({ url: "search", why })));

        if (candidates.length === 0) {
            throw new Error(`The search found no page. ${failed.join("; ")}`);
        }

        const choice = await ask({ step: "pick", schema: pickSchema, ...pickAsk(video, candidates) });
        const chosen = choice.picked.flatMap((url) => candidates.filter((item) => item.url === url));
        // What the model did not choose stays behind its choice, for a page that does not load.
        state.picked = [...new Set([...chosen, ...candidates])].map(({ url, title, snippet }) => ({
            url,
            title,
            snippet,
        }));
        keep();
    }

    for (const { url } of state.picked) {
        signal?.throwIfAborted();

        if (enoughPages(video) || video.sources.length >= PAGES.most) {
            break;
        }

        const taken = video.sources.some((source) => source.url === url);
        const fromSite = video.sources.filter((source) => source.site === siteOf(url)).length;

        if (taken || fromSite >= 2 || state.refused.some((item) => item.url === url)) {
            continue;
        }

        onStep?.(`Reading ${new URL(url).hostname}`);

        try {
            video = (await addSource({ videoId, url, load, signal })).video;
        } catch (error) {
            signal?.throwIfAborted();
            log.info({ error, url }, "a page could not be a source");
            state.refused.push({ url, why: error instanceof Error ? error.message : String(error) });
            keep();
        }
    }

    if (video.sources.length < PAGES.least || sitesOf(video).size < 2) {
        throw new Error(
            `Only ${video.sources.length} page(s) from ${sitesOf(video).size} site(s) could be read; a script needs ${PAGES.least} from 2 sites. Add some yourself: ${toolCommand("clips studio source")} ${videoId} <url>`
        );
    }

    return video;
}

async function takeFacts(
    { videoId, onStep }: WriteRequest,
    state: WriterState,
    ask: Ask,
    keep: () => void
): Promise<StudioVideo> {
    let video = readVideo(videoId);

    if (state.factsDone) {
        return video;
    }

    onStep?.("Writing the fact sheet");
    const about = [video.question, ...state.queries.map(({ text }) => text)].join(" ");
    const pages = video.sources.map(({ id, site, title, sha }) => ({
        id,
        site,
        title,
        text: passagesFor(sourceText(videoId, sha), about),
    }));
    let wrong: string[] = [];

    for (let round = 0; round < 2; round++) {
        const answer = await ask({ step: "facts", schema: factsSchema, ...factsAsk(video, pages, wrong) });
        wrong = [];

        for (const fact of answer.facts) {
            const known = readVideo(videoId).facts.some(
                (item) => item.source === fact.source && item.quote === fact.quote
            );

            if (known) {
                continue;
            }

            if (fact.quote.trim().length < 20) {
                wrong.push(`${fact.source}: "${fact.quote}" is too short`);
                continue;
            }

            try {
                video = (await addFact({ videoId, ...fact })).video;
            } catch (error) {
                wrong.push(`${fact.source}: "${fact.quote}"`);
                log.debug({ error }, "a quote is not in its page");
            }
        }

        state.unproved = [...new Set([...state.unproved, ...answer.missing])];

        if (wrong.length === 0 || (video.facts.length >= FACTS_WANTED && wrong.length <= 1)) {
            break;
        }
    }

    if (video.facts.length === 0) {
        throw new Error("No page says anything that answers the question word for word. Add better pages.");
    }

    state.factsDone = true;
    keep();
    return video;
}

/** Fewer faults win; a fault of proof weighs more than one of form. */
const weightOf = (draft: Draft) => draft.faults.length + 3 * draft.unproved.size;

async function draftScript({ videoId, onStep }: WriteRequest, state: WriterState, ask: Ask): Promise<Draft> {
    const video = readVideo(videoId);
    const siteById = new Map(video.sources.map(({ id, site }) => [id, site]));
    const facts = video.facts.map((fact) => ({ ...fact, site: siteById.get(fact.source) ?? "" }));
    let previous: ScriptAnswer | null = null;
    let faults: string[] = [];
    let best: Draft | null = null;

    for (let attempt = 1; attempt <= SCRIPT_TRIES; attempt++) {
        onStep?.(attempt === 1 ? "Writing the script" : `Correcting the script (${faults.length} faults)`);
        const answer: ScriptAnswer = await ask({
            step: "script",
            schema: scriptSchema,
            ...scriptAsk({ video, facts, notes: state.notes, faults, previous }),
        });
        const draft = draftOf(answer, video);
        state.unproved = [...new Set([...state.unproved, ...answer.unproved])];
        log.info({ attempt, faults: draft.faults }, "a draft of the script");

        if (!best || weightOf(draft) < weightOf(best)) {
            best = draft;
        }

        if (draft.faults.length === 0) {
            break;
        }

        previous = answer;
        faults = draft.faults;
    }

    if (!best || best.scenes.some(({ shots }) => shots.length === 0)) {
        throw new Error(`The model gave no script that can be drawn: ${faults.join("; ")}`);
    }

    // The pictures first: a sentence never goes because of the number that its drawing made up.
    const plain = { ...best, scenes: withPlainPictures(best.scenes, video.series.language) };
    return withoutUnproved(plain, state, video);
}

/** A sentence that stays unproved goes out and is named, also when the video gets too short by it. */
function withoutUnproved(draft: Draft, state: WriterState, video: StudioVideo): Draft {
    const scenes = provedScenes(draft.scenes, video);
    const gone = draft.scenes.filter((scene) => !scenes.includes(scene)).map(({ say }) => say);
    state.unproved = [...new Set([...state.unproved, ...gone])];

    if (scenes.length === 0) {
        throw new Error(`Not one sentence of the script could be proved: ${draft.faults.join("; ")}`);
    }

    return { ...draft, scenes, faults: formFaults(scenes, video.series.language) };
}

function answerOf(video: StudioVideo, state: WriterState, door: ModelDoor): WriteAnswer {
    const checked = checkVideo(video, []);
    return {
        video: video.id,
        revision: video.revision,
        seconds: Math.round(checked.seconds),
        sentences: video.scenes.map((scene, index) => ({
            id: scene.id,
            say: scene.say,
            sayAs: scene.sayAs,
            drawings: scene.shots.map(({ see }) => (see.from === "drawing" ? see.drawing : see.from)),
            faults: (checked.scenes[index]?.faults ?? []).map(({ why }) => why),
        })),
        sources: video.sources.map(({ id, site, url }) => ({ id, site, url })),
        facts: video.facts.length,
        unproved: state.unproved.filter(Boolean),
        faults: formFaults(video.scenes, video.series.language),
        refusedPages: state.refused,
        used: { ...totalOf(state.calls as Call[]), model: door.model, account: door.account },
    };
}
