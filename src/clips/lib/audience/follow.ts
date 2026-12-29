import { mergeById } from "../clip-plan";
import type { ClipState } from "../clip-state";
import { withFile } from "../clip-state";
import { decidedNow, isLayout } from "../director";
import { mouthSticker } from "../effects/mouth-sticker";
import { CAPTION_EFFECTS } from "../look";
import type { Proposal, ProposalsFile } from "../proposals";
import { sameMoment, setStage } from "../stage";
import { hiddenIn, isHiding, isSofter, mutedBy } from "./rude-words";

/**
 * What follows from the hidden words, in the same step: the captions and the other texts, a scream around a word, and the
 * sticker on the mouth. What a person changed by hand stays as he left it.
 */

const isFree = (item: Proposal) => item.state === "accepted" && !item.changedInEditor && !item.apart;
const isSticker = (item: Pick<Proposal, "effect">) => item.effect === mouthSticker.id;

function anew(state: ClipState, ids: ReadonlySet<string>): Proposal[] {
    const input = { ...state.input, refresh: ids };
    return ids.size === 0 ? [] : decidedNow(setStage(input), input).filter(({ id }) => ids.has(id));
}

/** The captions write what is heard, and a softer scream leaves the hidden words in it alone. */
export function withCaptions(state: ClipState): ProposalsFile {
    const ids = state.file.proposals
        .filter((item) => isFree(item) && (CAPTION_EFFECTS.has(item.effect) || isSofter(item)))
        .map(({ id }) => id);
    return { ...state.file, proposals: mergeById(state.file.proposals, anew(state, new Set(ids))) };
}

const textsOf = ({ ops }: Proposal) =>
    ops
        .flatMap((op) => (op.op === "text" ? [op.text] : op.op === "introCard" ? [op.title, op.subtitle] : []))
        .join("\n");

/**
 * The hook, a message of the chat, a word behind his head: each is built as it was and as it is now, and only one whose
 * letters come out differently is changed. So a level never moves a text that has nothing rude in it.
 */
function withTexts(before: ClipState, after: ClipState): ProposalsFile {
    const ids = new Set(
        after.file.proposals
            .filter(
                (item) =>
                    isFree(item) &&
                    !isHiding(item) &&
                    !isSticker(item) &&
                    !isLayout(item.effect) &&
                    !CAPTION_EFFECTS.has(item.effect) &&
                    textsOf(item) !== ""
            )
            .map(({ id }) => id)
    );
    const was = anew({ ...before, input: { ...before.input, previous: after.file.proposals } }, ids);
    const now = anew(after, ids);
    const changed = now.filter((item) => {
        const old = was.find(({ id }) => id === item.id);
        return old && textsOf(old) !== textsOf(item);
    });
    return { ...after.file, proposals: mergeById(after.file.proposals, changed) };
}

/** Every hidden word that wants a sticker has one, and no other one stays. */
function withStickers(state: ClipState): ProposalsFile {
    const { file } = state;
    const wanted = hiddenIn(file).flatMap((item) => {
        const { picture, sticker, bar } = item.values ?? {};
        const [when] = mutedBy(item);
        return picture === "sticker" && when ? [{ item, values: { sign: sticker ?? null, size: bar ?? 1, when } }] : [];
    });
    const known = file.proposals.filter(isSticker);

    if (wanted.length === 0 && known.length === 0) {
        return file;
    }

    const stage = setStage(state.input);
    const made = wanted.flatMap(({ item, values }): Proposal[] => {
        const momentSec = item.momentSec ?? item.atSec;
        const now = stage.one(mouthSticker, { effect: mouthSticker.id, momentSec, values });
        const old = "refused" in now ? undefined : known.find((other) => sameMoment(other, now));
        return "refused" in now ? [] : [{ ...now, state: "accepted", ...(old ? { id: old.id } : {}) }];
    });
    const his = known.filter((item) => item.state === "accepted" && !isFree(item));
    return {
        ...file,
        proposals: [
            ...file.proposals.filter((item) => !isSticker(item)),
            ...his,
            ...made.filter((item) => !his.some((other) => other.id === item.id)),
        ],
    };
}

/** `before`: the clip as it stands. `after`: the same one with other words hidden. */
export function withFollowers(before: ClipState, after: ClipState): ProposalsFile {
    const captioned = withFile(after, withCaptions(after));
    return withStickers(withFile(captioned, withTexts(before, captioned)));
}
