/**
 * The features that the board's pictures show, in the order in which a person meets them, each with its pull request.
 */
export interface Feature {
    id: string;
    title: string;
    sentence: string;
    kind: "new" | "changed";
    area: string;
    prs: number[];
}

const PULL = "https://github.com/genesiscz/GenesisTools/pull/";

const TITLES: Record<number, string> = {
    974: "feat(clips): a clipping studio: tools clips, the Clips window and the recording editor on one rail of tools",
    981: "feat(ai, clips): a tool asks which AI account it may use, for what and for how long",
    982: "feat(clips): free Czech and Slovak voices for videos from a script, which a post may use",
    983: "feat(ai, clips): a voice of your own, learned on this Mac in a window of its own, for videos and for tools say",
    984: "feat(ai, say, voices, clips): a text says how it is spoken, with pauses, pace, whisper and moods in one syntax for every voice",
    997: "feat(clips, recorder): fonts of your own, and a Studio that writes a video, finds its pictures and makes more than one kind",
    998: "feat(clips, studio): the Studio says what stands on the disk, removes old movies only after a switch, and draws the clip in front first",
    1000: "feat(clips, say): the exact time of each word for captions, the views of your posts, and each paid request in the usage log",
    1001: "feat(ai, say): ZONOS3-Small learns and speaks a voice through the service of its maker, off until a person turns it on",
    1002: "feat(ai, macos): every window that asks for an approval offers the same lengths, from one hour to 30 days, and always",
    1008: "feat(ai, macos): the question about an AI account says who asks, what for, what is sent and which model answers",
    1010: "feat(ai, macos): every recording that a voice is learned from stays in a library, and your own voice can come from your meetings",
    1012: "feat(ai, say, voices): a voice can be copied to a rented GPU with a limit for the month, and it never makes a message late or silent",
    1013: "feat(clips): moments with four levels, calmer cameras, and a warning before a dangerous word",
    1014: "feat(clips): captions that stay in one place with whole words, and the music of a full video goes out with one press",
};

export function pullRequest(number: number): { url: string; title: string; state: string } {
    return { url: `${PULL}${number}`, title: TITLES[number], state: "open" };
}

const feature = (
    id: string,
    kind: Feature["kind"],
    area: string,
    prs: number[],
    title: string,
    sentence: string
): Feature => ({ id, kind, area, prs, title, sentence });

export const FEATURES: readonly Feature[] = [
    feature(
        "browse",
        "new",
        "Clips",
        [974],
        "Browse the clips and streams of a channel",
        "A person types a name or pastes addresses, sees the clips and the streams of the channel and takes several at once."
    ),
    feature(
        "moments",
        "changed",
        "Clips",
        [1013],
        "Moments have levels, and a dangerous word is marked",
        "Each moment of a stream has a level, the list has a filter and an order, and a word that can get a channel punished is marked before a post."
    ),
    feature(
        "rude-words",
        "new",
        "Editor",
        [974],
        "Rude words are marked and hidden",
        "The editor shows each rude word on its timeline, and a person says who may watch the clip."
    ),
    feature(
        "captions",
        "changed",
        "Editor",
        [1014],
        "Captions that lost letters are held back",
        "The captions page says how many words came through broken and offers to hear the clip again on this Mac."
    ),
    feature(
        "editor-ideas",
        "changed",
        "Editor",
        [1013],
        "Ideas of the director in the editor",
        "The editor offers ideas that a person tries before they are in the clip."
    ),
    feature(
        "recording-editor",
        "new",
        "Recording editor",
        [974],
        "The recording editor stands on the same rail of tools",
        "A recording is cut, zoomed, captioned and exported with the tools of the clip editor."
    ),
    feature(
        "video-post",
        "new",
        "Videos",
        [974],
        "A full video: its post, its square shape and the finished state",
        "A full video gets a title, a text and a thumbnail, can be square or upright, and says when it is finished."
    ),
    feature(
        "music",
        "changed",
        "Videos",
        [1014],
        "The music of a full video goes out with one press",
        "The page of a video says in how many clips music plays and takes it out of all of them."
    ),
    feature(
        "watched-by",
        "changed",
        "Posting",
        [974],
        "Who watches an account",
        "Each account says who watches it, so that a post fits its audience."
    ),
    feature(
        "posting",
        "changed",
        "Posting",
        [1000],
        "Posting with the views of your posts",
        "A post that is out keeps its link, and its views are counted."
    ),
    feature(
        "studio-writes",
        "changed",
        "Studio",
        [997],
        "The Studio writes a video and finds its pictures",
        "Claude writes the script on a press, a shot takes a picture of an archive or a file of your own, and a part with several takes lets you choose."
    ),
    feature(
        "studio-kinds",
        "new",
        "Studio",
        [997],
        "More than one kind of video",
        "A person makes a new kind of video from another and chooses its language, voice, look and pictures."
    ),
    feature(
        "free-voices",
        "changed",
        "Studio",
        [982, 984],
        "Free voices for the videos of a script",
        "The video speaks with a free voice that a post may use, and the window says when the voice is not on this Mac yet."
    ),
    feature(
        "disk",
        "changed",
        "Settings",
        [998],
        "The disk page removes old movies only after a switch",
        "The switch says how many movies would go and how large they are."
    ),
    feature(
        "voices-window",
        "new",
        "Voices",
        [983, 984],
        "A window to learn your own voice",
        "A person reads a text, names the voice and hears it; cues for pauses, pace and mood stand under the text."
    ),
    feature(
        "voices-service",
        "changed",
        "Voices",
        [1001],
        "The models and services of the voices",
        "The page shows each model with its size and the services that can learn a voice, each off until a person turns it on."
    ),
    feature(
        "recordings",
        "new",
        "Voices",
        [1010, 1012],
        "A library of the recordings that voices are learned from",
        "Each recording stays, with the voices that came from it, and can be learned again. Lines of meetings go to a service only after your yes."
    ),
    feature(
        "gpu-voice",
        "new",
        "Voices",
        [1012],
        "A voice on a rented GPU",
        "A copy of a voice speaks on a rented GPU, with a state, a button to wake it and a limit for the month."
    ),
    feature(
        "ai-question",
        "new",
        "Questions",
        [981, 1002, 1008],
        "The question before a tool uses an AI account",
        "The window says who asks, what for, what is sent and what it costs. You pick the accounts, the model and the length."
    ),
    feature(
        "ai-accounts",
        "new",
        "Settings",
        [981, 1002, 1008],
        "AI accounts: who may use them and how long a yes holds",
        "The settings list every tool that asked, what was said yes to, until when, and how to take it back."
    ),
];
