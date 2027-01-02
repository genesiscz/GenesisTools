import type { WorkAsk } from "../work-register";
import type { ClipsMethod } from "./protocol";

/** What a call of a page does while it lasts, for the line at the foot when nothing else runs. */
const SAYS: Partial<Record<ClipsMethod, string>> = {
    "recording.stream": "Asks the site where a recording plays",
    "clip.trim": "Loads more of a clip",
    "clip.check": "Checks a clip against the rules",
    "clip.movie.find": "Copies a movie into its clip",
    "clip.get": "Opens a clip",
    "proposal.still": "Draws a picture of a clip",
    "post.preview": "Draws how a post will look",
    "post.status": "Asks the sites about the posts",
    "publisher.list": "Asks the sites about the accounts",
    "effects.fit": "Looks which clips an effect fits",
    "disk.get": "Counts what lies on the disk",
};

/** Every call of a window or an agent runs in the register, so "Stop all" ends its programs and its loads too. */
export const pageWork = (method: string, signal: AbortSignal): WorkAsk => ({
    what: SAYS[method as ClipsMethod] ?? "Works for a page of the window",
    signal,
});
