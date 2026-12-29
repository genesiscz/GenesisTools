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
}

export const LIVE_WRITER: WriterDeps = {
    openModel: openModelDoor,
    loadPage,
    drivers: (withBrave) => (withBrave ? [wikipedia, brave] : [wikipedia]),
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
    signal?: AbortSignal;
    onStep?: (message: string) => void;
}

const modelFor = (
    deps: WriterDeps,
    videoId: string,
    role: "writer" | "judge",
    askAgain?: boolean
): Promise<ModelDoor> => deps.openModel(readVideo(videoId).series.makers[role], { askAgain });

export async function writeVideo(options: WriteOptions, deps: WriterDeps = LIVE_WRITER): Promise<WriteAnswer> {
    const { brave: withBrave = false, askVault, ...request } = options;
    const door = await modelFor(deps, request.videoId, "writer", askVault);
    return writeScript({ ...request, door, drivers: deps.drivers(withBrave), load: deps.loadPage });
}

export async function judgeStudioVideo(
    options: {
        videoId: string;
        again?: boolean;
        askVault?: boolean;
        signal?: AbortSignal;
        onSentence?: (done: number, of: number) => void;
    },
    deps: WriterDeps = LIVE_WRITER
): Promise<JudgeAnswer> {
    const { askVault, ...request } = options;
    return judgeVideo({ ...request, door: await modelFor(deps, options.videoId, "judge", askVault) });
}
