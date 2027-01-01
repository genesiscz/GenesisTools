import { existsSync } from "node:fs";
import { getStyle } from "@genesiscz/utils/recording-editor/style-library/store";
import { type TextLook, textLookSchema } from "@genesiscz/utils/recording-editor/text-look";
import { z } from "zod";
import { CAPTIONS, type CaptionChoice, type Remember, setCaptions, styleNamed } from "../caption-choice";
import { FOLLOWS, followBlocked, isFollow } from "../caption-follow";
import {
    exampleFor,
    isStyleRendered,
    phraseFor,
    planStylePreview,
    posterOf,
    renderStylePreview,
    STYLE_PREVIEW_SEC,
} from "../caption-preview";
import {
    type CaptionStyle,
    captionStyles,
    readStyle,
    STYLE_CONTROLS,
    STYLE_GROUPS,
    STYLE_PARAMS,
    styleChanges,
    writeStyle,
} from "../caption-style";
import type { Clip } from "../clip";
import { nameOf } from "../clip-name";
import type { ClipState } from "../clip-state";
import { NotScanned } from "../not-scanned";
import { forgetOwnStyle, readOwnStyles, saveOwnStyle } from "../own-styles";
import { checkValues, mergeValues, type ParamValues, paramValuesSchema } from "../params";
import { setStage } from "../stage";
import { canDrawPictures, drawPictures, missingPictures, picturePathOf } from "../style-pictures";
import { chosenOnly } from "../taste";
import type { CaptionStyleRow, CaptionsAnswer } from "./captions-protocol";
import type { HandlerContext, HandlerDeps } from "./handlers";
import type { JobQueue } from "./jobs";
import { type DoorParts, type Shape, shapeDoors } from "./shape-doors";
import { answered } from "./tune-handlers";

const previewParams = z.object({
    ...{ clipId: z.string(), styleId: z.string(), follow: z.string().optional() },
    changes: paramValuesSchema.optional(),
});

const rowOf = (style: CaptionStyle): CaptionStyleRow => {
    const { id, title, group, about, own, look } = style;
    const picture = picturePathOf(style);
    return { id, title, group, about, own, picture: existsSync(picture) ? picture : null, values: readStyle(look) };
};

/** The look of the captions as one value, with the style of the library that it began as. */
function shownLook(styleId: string, changes: ParamValues, whole: unknown): TextLook | null {
    const own = textLookSchema.safeParse(whole);
    const style = captionStyles(readOwnStyles()).find((item) => item.id === styleId);

    if (!own.success && !style) {
        return null;
    }

    const look = writeStyle(
        own.success ? own.data : (style?.look ?? textLookSchema.parse({})),
        checkValues(STYLE_PARAMS, changes)
    );
    return { ...look, from: look.from ?? { style: styleId, revision: getStyle(styleId)?.revision ?? 1 } };
}

/** What the clip has now, and who said so. */
/** The styles without a clip that shows them. */
const NO_CLIP: Awaited<ReturnType<typeof chosenIn>> = {
    ...{ chosen: null, example: null, phrase: null },
    follows: FOLLOWS.map((follow) => ({ ...follow, blocked: null })),
};

async function chosenIn(
    clip: Clip,
    { input, file }: ClipState
): Promise<Pick<CaptionsAnswer, "chosen" | "follows" | "example" | "phrase">> {
    const [example, phrase] = [exampleFor({ input }), phraseFor({ input })];
    const { facts, context } = setStage(input).scene(CAPTIONS);
    const follows = FOLLOWS.map((follow) => ({ ...follow, blocked: followBlocked(follow.id, facts, context) }));
    const proposal = file.proposals.find((item) => item.effect === CAPTIONS && item.state === "accepted");
    const [style, follow] = [proposal?.values?.style, proposal?.values?.follow];

    if (typeof style !== "string") {
        return { chosen: null, follows, example, phrase };
    }

    // In another shape the list knows the size and the place that they have there.
    const entry = file.tuned?.find(({ effect }) => effect === CAPTIONS);
    const own = (proposal && entry?.values) ?? proposal?.tuned ?? {};
    const creator = clip.streamer ? chosenOnly(CAPTIONS, { scope: "streamer", streamer: clip.streamer }) : {};
    const all = chosenOnly(CAPTIONS, { scope: "all" });
    const says = (values: ParamValues) => typeof values.style === "string";
    const changes = styleChanges(mergeValues(mergeValues(all, creator), own));
    return {
        example,
        phrase,
        follows,
        chosen: {
            styleId: style,
            follow: typeof follow === "string" && isFollow(follow) ? follow : "still",
            changes,
            look: shownLook(style, changes, proposal?.values?.look),
            from: says(own) ? "clip" : says(creator) ? "creator" : says(all) ? "all" : "default",
        },
    };
}

export function captionHandlers({
    clipOf,
    detail,
    changed,
    jobs,
    deps,
}: {
    jobs: JobQueue;
    deps: Pick<HandlerDeps, "requireExporter" | "renderExport">;
} & DoorParts) {
    const doors = shapeDoors({ clipOf, detail, changed });
    /** The drawing goes on in the background. Without an app that can do it the styles show by their names. */
    const drawMissing = (styles: readonly CaptionStyle[]) => {
        const failed = jobs.list().some((job) => job.kind === "captions.pictures" && job.state === "failed");

        if (failed || missingPictures(styles).length === 0 || !canDrawPictures()) {
            return;
        }

        jobs.add({
            kind: "captions.pictures",
            label: "Pictures of the caption styles",
            target: {},
            by: { kind: "app", name: "captions", session: null },
        });
    };
    jobs.handle("captions.pictures", z.object({}), async (_params, { signal }) => {
        await drawPictures(captionStyles(readOwnStyles()), deps.renderExport, signal);
        changed({ what: "effects", id: CAPTIONS });
        return null;
    });
    jobs.handle("captions.preview", previewParams, async ({ clipId, ...choice }, { signal }) => {
        const plan = await planStylePreview(clipOf(clipId), choice);

        if (!isStyleRendered(plan)) {
            await renderStylePreview(plan, deps.renderExport, signal);
        }

        return { clipId, path: plan.movie };
    });

    /** What the clip wears. The styles are there for a clip too that nobody scanned, such as a full video. */
    const ofClip = async ({ clipId, format }: { clipId: string; format?: string }) => {
        const clip = clipOf(clipId);

        try {
            return await chosenIn(clip, await doors.state({ clipId, format }));
        } catch (error) {
            if (error instanceof NotScanned) {
                return NO_CLIP;
            }

            throw error;
        }
    };

    return {
        "captions.styles": ({ clipId, format }: { clipId?: string; format?: string }) =>
            answered(async () => {
                const styles = captionStyles(readOwnStyles());
                drawMissing(styles);
                const now = clipId ? await ofClip({ clipId, format }) : NO_CLIP;
                return {
                    groups: STYLE_GROUPS.filter((group) => styles.some((style) => style.group === group.id)),
                    styles: styles.map(rowOf),
                    params: [...STYLE_CONTROLS],
                    ...now,
                };
            }),
        "captions.preview": (
            { clipId, ...choice }: { clipId: string } & CaptionChoice & { styleId: string },
            { by }: HandlerContext
        ) =>
            answered(async () => {
                const clip = clipOf(clipId);
                const plan = await planStylePreview(clip, choice);

                if (isStyleRendered(plan)) {
                    return { movie: plan.movie, poster: posterOf(plan), durationSec: STYLE_PREVIEW_SEC, job: null };
                }

                deps.requireExporter();
                const { title } = styleNamed(choice.styleId);
                return {
                    movie: null,
                    poster: null,
                    durationSec: STYLE_PREVIEW_SEC,
                    job: jobs.add({
                        kind: "captions.preview",
                        label: `${title} on ${nameOf(clip)}`,
                        target: { clipId, url: choice.styleId },
                        first: true,
                        params: { clipId, ...choice },
                        by: by(),
                    }),
                };
            }),
        "captions.set": ({
            clipId,
            format,
            remember = "clip",
            replace,
            ...choice
        }: Shape & { remember?: Remember; replace?: true } & CaptionChoice) =>
            answered(async () => {
                const shape = { clipId, format };
                const { warnings } = await doors.here(shape, (movie) => setCaptions(movie, choice, remember, replace));

                if (remember !== "clip") {
                    changed({ what: "effects", id: CAPTIONS });
                }

                return doors.answer(shape, warnings);
            }),
        "captions.save": ({ title, styleId, changes }: { title: string; styleId: string; changes: ParamValues }) =>
            answered(async () => {
                const values = checkValues(STYLE_PARAMS, changes);
                const style = saveOwnStyle(title, writeStyle(styleNamed(styleId).look, values));
                changed({ what: "effects", id: CAPTIONS });
                drawMissing(captionStyles(readOwnStyles()));
                return { style: rowOf(styleNamed(style.id)) };
            }),
        "captions.forget": ({ styleId }: { styleId: string }) => {
            const removed = forgetOwnStyle(styleId);

            if (removed) {
                changed({ what: "effects", id: CAPTIONS });
            }

            return { removed };
        },
    };
}
