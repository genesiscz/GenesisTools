import { listSeries, readSeries, saveSeries, slugOf, speakerOf } from "./store";
import { LICENCES, type Series } from "./types";

export interface SeriesChange {
    /** The kind that is changed. A new one may get its name here. */
    id?: string;
    /** Makes a new kind out of this one. */
    from?: string;
    title?: string;
    language?: string;
    /** A voice of the series' maker, or the name of a learned voice. */
    voice?: string;
    look?: { words?: string; colors?: string[]; captions?: string | null };
    licences?: string[];
    madePictures?: "allowed" | "never";
}

/** Makes a kind of video from another one, or changes one. A video holds its own copy, so none of them changes. */
export async function setSeries({
    id,
    from,
    title,
    language,
    voice,
    look,
    licences,
    madePictures,
}: SeriesChange): Promise<Series> {
    const name = title?.trim();

    if (from && !name) {
        throw new Error("A new kind of video needs a name");
    }

    const key = id ?? (from ? slugOf(name ?? "") : undefined);

    if (!key) {
        throw new Error("Say which kind of video to change");
    }

    if (from && listSeries().some((item) => item.id === key)) {
        throw new Error("There is a kind of video with this name already");
    }

    const first = readSeries(from ?? key);
    const allowed: readonly string[] = LICENCES;
    const unknown = licences?.find((licence) => !allowed.includes(licence));

    if (unknown !== undefined || licences?.length === 0) {
        throw new Error(`A kind of video takes at least one of these licences: ${LICENCES.join(", ")}`);
    }

    const spoken = language ?? first.language;
    const speaker = voice || spoken !== first.language ? await speakerOf(first, spoken, voice) : null;
    // Another change may be saved while the voices are read, so what was not asked for is taken from the file as it is now.
    const base = readSeries(from ?? key);

    return saveSeries({
        ...base,
        id: key,
        title: name || base.title,
        language: speaker ? spoken : (language ?? base.language),
        voice: speaker ?? base.voice,
        look: { ...base.look, ...look },
        rules: {
            ...base.rules,
            ...(licences ? { licences } : {}),
            ...(madePictures ? { madePictures } : {}),
        },
    });
}
