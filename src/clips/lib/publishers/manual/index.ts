import type { Platform, Publisher } from "../types";

const UPLOAD_PAGES: Record<Platform, string> = {
    tiktok: "https://www.tiktok.com/tiktokstudio/upload",
    instagram: "https://www.instagram.com/",
    youtube: "https://studio.youtube.com/",
    x: "https://x.com/compose/post",
    facebook: "https://www.facebook.com/reels/create",
};

/** The way that needs no app and no review: the caption is copied, the file is shown, and a person posts it. */
export function createManual(): Publisher {
    return {
        id: "manual",
        title: "By hand",
        platforms: ["tiktok", "instagram", "youtube", "x", "facebook"],
        capabilities: {
            posts: false,
            progress: "none",
            resumes: false,
            link: false,
            schedules: false,
            review: null,
        },
        connectMethods: [],
        setup: [],
        connect: async () => {
            throw new Error("Posting by hand needs no connected account");
        },
        account: async () => null,
        fields: () => [],
        validate: () => [],
        consent: () => [],
        cost: () => null,

        async prepare({ host }, clip, content) {
            await host.copyText(content.caption);
            await host.showFile(clip.path);
            await host.openUrl(UPLOAD_PAGES[content.platform]);
            return { id: "manual", data: {}, secret: null };
        },

        upload: async () => {},
        publish: async (_, remote) => remote,
        status: async () => ({ state: "needs-person", message: "Post it on the opened page.", postId: null }),
        link: async () => null,

        afterwards: ({ coverSec, disclosure, madeByAi }) => [
            "Drag the file from the Finder window onto the opened page.",
            "Paste the caption. It is in the clipboard.",
            ...(coverSec > 0 ? [`Choose the cover. The shown picture is at ${coverSec} s.`] : []),
            ...(disclosure === "paid" ? ["Switch on the label for a paid partnership."] : []),
            ...(disclosure === "own-brand" ? ["Say that it promotes your own brand."] : []),
            ...(madeByAi.made ? ["Switch on the label for content made by AI."] : []),
            "Post it, then give the public link here.",
        ],
    };
}
