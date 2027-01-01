import type { Asker } from "@genesiscz/utils/ai/consent/types";
import { appGateKey } from "@genesiscz/utils/security/keyring/app-gate";
import { askerHere } from "../../ai-uses";
import { type LoadPage, loadPage } from "../sources";
import { readVideo } from "../store";
import { type ModelDoor, openModelDoor } from "./door";
import { type JudgeAnswer, judgeVideo } from "./judge";
import { brave, type SearchDriver, wikipedia } from "./search";
import { type WriteAnswer, writeScript } from "./write";

/** What reaches outside this process. A test has its own, so no model is asked and no page is loaded there. */
export interface WriterDeps {
    openModel: typeof openModelDoor;
    loadPage: LoadPage;
    drivers(withBrave: boolean): SearchDriver[];
    /** A person pressed the key once more after his "no", so GenesisTools may open its window again. */
    askAgain(): void;
}

export const LIVE_WRITER: WriterDeps = {
    openModel: openModelDoor,
    loadPage,
    drivers: (withBrave) => (withBrave ? [wikipedia, brave] : [wikipedia]),
    askAgain: () => appGateKey.askAgain(),
};

export interface WriteOptions {
    videoId: string;
    language?: string;
    notes?: string;
    again?: boolean;
    /** Search with Brave too. Off unless asked, because its key may charge for each search. */
    brave?: boolean;
    /** A person at the terminal asks for the vault window again. */
    askVault?: boolean;
    /** Who asks for the account. Without it: who started this process. */
    asker?: Asker;
    signal?: AbortSignal;
    onStep?: (message: string) => void;
}

interface Asking {
    askVault?: boolean;
    asker?: Asker;
    signal?: AbortSignal;
    onWait?: (say: string) => void;
}

const ABOUT = {
    writer: (question: string) => `It writes the script of "${question}".`,
    judge: (question: string) => `It checks each sentence of "${question}" against its pages.`,
};

function modelFor(
    deps: WriterDeps,
    videoId: string,
    role: keyof typeof ABOUT,
    { askVault, asker = askerHere(), signal, onWait }: Asking
): Promise<ModelDoor> {
    const video = readVideo(videoId);
    return deps.openModel(video.series.makers[role], {
        askAgain: askVault,
        about: ABOUT[role](video.question),
        asker,
        signal,
        onWait,
    });
}

export async function writeVideo(options: WriteOptions, deps: WriterDeps = LIVE_WRITER): Promise<WriteAnswer> {
    const { brave: withBrave = false, askVault, asker, ...request } = options;
    const { videoId, signal, onStep: onWait } = request;
    const door = await modelFor(deps, videoId, "writer", { askVault, asker, signal, onWait });

    try {
        return await writeScript({ ...request, door, drivers: deps.drivers(withBrave), load: deps.loadPage });
    } finally {
        await door.close?.();
    }
}

export async function judgeStudioVideo(
    options: {
        videoId: string;
        again?: boolean;
        askVault?: boolean;
        asker?: Asker;
        signal?: AbortSignal;
        onSentence?: (done: number, of: number) => void;
    },
    deps: WriterDeps = LIVE_WRITER
): Promise<JudgeAnswer> {
    const { askVault, asker, ...request } = options;
    const door = await modelFor(deps, options.videoId, "judge", { askVault, asker, signal: request.signal });

    try {
        return await judgeVideo({ ...request, door });
    } finally {
        await door.close?.();
    }
}
