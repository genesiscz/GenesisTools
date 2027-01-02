/**
 * One step for each picture of the board: which window, with which invented data, and what it marks as new or changed.
 * Placeholders in the arguments are filled by `board-screens.ts`: {window}, {movie}, {poster}, {recording}, {fixture:x},
 * {pages:x}, {home:x} and {question:x}.
 */
import { join } from "node:path";
import type { MarkSpec } from "./screens-marks";
import type { ScreenStep } from "./screens-runner";

export interface BoardStep extends ScreenStep {
    /** One line: what to look at. */
    note: string;
    state: string;
    src: string;
    args: string[];
    /** Start the app two times and keep the second picture: a still of the stage comes with the second start. */
    twice?: boolean;
    marks?: MarkSpec[];
    /** Changes of the edit (`tools recorder apply`) that a picture of the recording editor needs. */
    ops?: Record<string, unknown>[];
}

type Extra = Partial<Pick<BoardStep, "twice" | "marks" | "ops" | "state">>;

const PARTS = "src/macos/GenesisTools/Sources/Parts";
const RECORDING = "twitch-9000000001";
/** From the folder of the parts to the host of the app. */
const REQUEST_WINDOW = "../Host/RequestPresent.swift";

function step(
    chapter: string,
    id: string,
    title: string,
    note: string,
    src: string,
    args: string[],
    extra: Extra = {}
): BoardStep {
    return {
        chapter,
        id,
        title,
        sentence: note,
        note,
        src: join(PARTS, src),
        args,
        state: "invented data, dark",
        ...extra,
    };
}

const size = (width: number, height: number) => ["--width", String(width), "--height", String(height)];
const NORMAL = size(1440, 900);
const WIDE = size(1500, 940);

const clips = (...args: string[]) => ["--clips", "--voice", "--fixture", "{window}", ...NORMAL, ...args];
const wide = (...args: string[]) => ["--clips", "--voice", "--fixture", "{window}", ...WIDE, ...args];
const paged = (pages: string, ...args: string[]) => clips("--pages", `{pages:${pages}}`, ...args);
const widePaged = (pages: string, ...args: string[]) => wide("--pages", `{pages:${pages}}`, ...args);
const withFixture = (name: string, ...args: string[]) => [
    "--clips",
    "--voice",
    "--fixture",
    `{fixture:${name}}`,
    ...args,
];
const movie = ["--movie", "{movie}", "--poster", "{poster}"];
const editor = (...args: string[]) => wide("--clip", "the-bridge", ...movie, ...args);

/** An edit with something of each kind, at the words of the invented stream, so that a picture shows the tool at work. */
const EDITED: Extra = {
    ops: [
        { op: "cut", from: 22.4, to: 24.2 },
        { op: "cut", from: 34, to: 35.8 },
        { op: "transition", look: "crossfade", ms: 500 },
        { op: "zoom", from: 12.4, to: 17, scale: 1.5, focus: { x: 0.3, y: 0.55 } },
        { op: "zoom", from: 30, to: 33.6, scale: 1.8, focus: { x: 0.85, y: 0.75 } },
        { op: "text", from: 12.8, to: 17, text: "Right there!", y: 0.16 },
        { op: "text", from: 30.4, to: 33.8, text: "We got it", y: 0.16 },
        { op: "spotlight", from: 18.6, to: 22, rect: { x: 0.05, y: 0.35, width: 0.3, height: 0.4 } },
        { op: "marker", at: 26, label: "One more try" },
        { op: "captions", show: true },
    ],
};

/** A tool of the recording editor, with the playhead at a second of the finished movie. */
const recorder = (tool: string, at: number, ...args: string[]) => [
    "--recorder",
    "--edit",
    "{recording}",
    ...WIDE,
    "--at",
    String(at),
    "--dark",
    "--tab",
    tool,
    ...args,
];
const voices = (fixture: string, ...args: string[]) => [
    "--voices",
    "--fixture",
    `{fixture:${fixture}}`,
    ...size(900, 760),
    ...args,
];
/** A page that is longer than the window. */
const tallVoices = (fixture: string, ...args: string[]) => [
    "--voices",
    "--fixture",
    `{fixture:${fixture}}`,
    ...size(900, 1300),
    ...args,
];
const settings = (home: string) => [
    "--features",
    "--page",
    "usage.accounts",
    "--snapshot-height",
    "1500",
    `{home:${home}}`,
];

const page = (name: string) => `Clips/Pages/${name}.swift`;

export const BOARD_STEPS: readonly BoardStep[] = [
    step(
        "browse",
        "browse-start",
        "Browse, before a search",
        "The page that finds a channel.",
        page("Browse/BrowseStart"),
        paged("browse-start", "--place", "browse")
    ),
    step(
        "browse",
        "browse-found",
        "The channels of a name",
        "One name, its channels on both sites.",
        page("Browse/BrowsePage"),
        paged("browse-found", "--browse", "night owl")
    ),
    step(
        "browse",
        "browse-clips",
        "The clips of a channel",
        "The clips that viewers made.",
        page("Browse/BrowseChannel"),
        paged("browse-channel", "--browse", "nightowl")
    ),
    step(
        "browse",
        "browse-chosen",
        "Several clips chosen",
        "Three clips are chosen to be taken.",
        page("Browse/BrowseTile"),
        paged("browse-channel", "--browse", "nightowl", "--press", "right,shift-right,shift-right")
    ),
    step(
        "browse",
        "browse-taking",
        "Clips being taken",
        "One is here, one loads, one waits, one failed.",
        page("Browse/BrowsePage"),
        paged("browse-take", "--browse", "nightowl"),
        { state: "working and failed" }
    ),
    step(
        "browse",
        "browse-streams",
        "The streams of a channel",
        "The recordings of the channel.",
        page("Browse/BrowseStreams"),
        paged("browse-channel", "--browse", "nightowl", "--face", "streams", "--press", "down")
    ),
    step(
        "browse",
        "browse-paste",
        "Pasted addresses",
        "Clips and a stream from addresses, and one that is refused.",
        page("Browse/BrowseBar"),
        paged(
            "browse-paste",
            "--browse",
            "https://www.twitch.tv/nightowl/clip/invented-1\nhttps://www.twitch.tv/videos/1000001"
        )
    ),

    step(
        "moments",
        "recording-levels",
        "The moments of a stream",
        "The filter and the order of the list of moments.",
        page("Recording/MomentList"),
        paged("recording", "--recording", RECORDING, ...movie),
        {
            marks: [
                {
                    names: ["Top and good", "Best first", "By time"],
                    label: "New: levels, filter and order",
                    kind: "new",
                },
            ],
        }
    ),
    step(
        "moments",
        "recording-danger",
        "A dangerous word on a moment",
        "The moment says which word can get the channel punished.",
        page("Recording/MomentStage"),
        [
            "--clips",
            "--voice",
            "--fixture",
            "{fixture:danger}",
            ...NORMAL,
            "--pages",
            "{pages:recording}",
            "--recording",
            RECORDING,
            "--choose",
            `${RECORDING}-145`,
            ...movie,
        ],
        { marks: [{ names: ["Says *", "Play it at *"], label: "New: a dangerous word", kind: "new" }] }
    ),
    step(
        "moments",
        "clip-danger",
        "A dangerous word on a clip",
        "The clip in the list carries the sign of the warning.",
        "Clips/Shell/ClipCell.swift",
        paged("cards-danger", "--place", "clips", ...movie),
        { marks: [{ names: ["Dangerous, *"], label: "New: a dangerous word", kind: "new" }] }
    ),

    step(
        "rude-words",
        "rude-words",
        "Rude words on the timeline",
        "Each rude word with its time, hidden or heard.",
        "Clips/Editor/WordTools.swift",
        widePaged("words", "--clip", "the-bridge", ...movie, "--tool", "words", "--at", "15"),
        { twice: true }
    ),
    step(
        "rude-words",
        "rude-word",
        "One hidden word",
        "How one word is hidden.",
        "Clips/Editor/WordTools.swift",
        widePaged(
            "words",
            "--clip",
            "the-bridge",
            ...movie,
            "--tool",
            "words",
            "--chosen",
            "rude:word-1510",
            "--at",
            "15.2"
        ),
        { twice: true }
    ),
    step(
        "rude-words",
        "rude-level",
        "Who may watch the clip",
        "The level of the clip decides which words are hidden.",
        "Clips/Editor/ClipEditor.swift",
        widePaged("words", "--clip", "the-bridge", ...movie, "--tool", "clip", "--at", "15"),
        { twice: true, marks: [{ names: ["Who may watch it"], label: "New: who may watch it", kind: "new" }] }
    ),

    step(
        "captions",
        "captions-held",
        "Broken caption words are held back",
        "The sentence about the broken words and the button to hear them again.",
        "Clips/Editor/ClipEditor.swift",
        withFixture("broken", ...WIDE, "--clip", "the-bridge", ...movie, "--tool", "captions", "--at", "33"),
        {
            twice: true,
            marks: [
                {
                    names: ["7 of 63 caption words*", "Hear it again", "About 40 seconds"],
                    label: "New: held back caption words",
                    kind: "new",
                },
            ],
        }
    ),

    step(
        "editor-ideas",
        "director-ideas",
        "Ideas of the director",
        "An idea is tried before it is in the clip.",
        "Clips/Editor/ClipEditor.swift",
        editor("--tool", "clip", "--at", "33"),
        { twice: true, marks: [{ names: ["Ideas of the director"], label: "New: ideas to try", kind: "new" }] }
    ),

    step(
        "recording-editor",
        "rec-cut",
        "Cut",
        "The tool Cut of the recording editor.",
        "Recorder/Editor/EditorView.swift",
        recorder("cut", 14.6),
        EDITED
    ),
    step(
        "recording-editor",
        "rec-transitions",
        "Transitions at the joins",
        "Every transition, and the one at the first cut in the middle of its way.",
        "Recorder/Editor/EditorView.swift",
        recorder("transitions", 22.4, "-recorder.transitions.showsAll", "YES", "--choose", "{item:join:0}"),
        EDITED
    ),
    step(
        "recording-editor",
        "rec-zoom",
        "Zoom",
        "A zoom with its frame, its times and its keys.",
        "Recorder/Editor/EditorView.swift",
        recorder("zoom", 14.6, "--select-zoom", "0"),
        EDITED
    ),
    step(
        "recording-editor",
        "rec-words",
        "Words",
        "Cuts by words of the transcript.",
        "Recorder/Editor/EditorView.swift",
        recorder("words", 14.6),
        EDITED
    ),
    step(
        "recording-editor",
        "rec-captions",
        "Captions",
        "The caption styles, and the words of the stream on the picture.",
        "Recorder/Editor/EditorView.swift",
        recorder("captions", 31),
        EDITED
    ),
    step(
        "recording-editor",
        "rec-text",
        "Text",
        "A chosen text on the picture, with all that can be changed.",
        "Recorder/Editor/EditorView.swift",
        recorder("text", 14.6, "--choose", "{item:text:0}"),
        EDITED
    ),
    step(
        "recording-editor",
        "rec-sound",
        "Sound",
        "The mixer.",
        "Recorder/Editor/EditorView.swift",
        recorder("sound", 14.6),
        EDITED
    ),
    step(
        "recording-editor",
        "rec-export",
        "Export",
        "The export of the recording.",
        "Recorder/Editor/EditorView.swift",
        recorder("export", 14.6),
        EDITED
    ),

    step(
        "video-post",
        "videos-post",
        "Title, text and thumbnail",
        "The post of a full video.",
        page("Compilation/PostPage"),
        widePaged("videos", "--place", "videos", "--face", "post:best-of-the-week")
    ),
    step(
        "video-post",
        "videos-square",
        "The square shape",
        "The same video as a square.",
        page("Compilation/VideoRoom"),
        widePaged("videos-square", "--place", "videos", "--face", "open:best-of-the-week"),
        { twice: true }
    ),
    step(
        "video-post",
        "videos-finished",
        "A finished video",
        "All parts are drawn.",
        page("Compilation/VideoRoom"),
        widePaged("videos-finished", "--place", "videos", "--face", "open:best-of-the-week"),
        { twice: true }
    ),

    step(
        "music",
        "videos-music",
        "Music in the clips of a video",
        "The menu Music and the sentence under the bar.",
        page("Compilation/WholeBar"),
        widePaged("music", "--place", "videos", "--face", "open:best-of-the-week"),
        { twice: true, marks: [{ names: ["Music: *"], label: "New: music", kind: "new" }] }
    ),

    step(
        "watched-by",
        "watched-by",
        "Who watches an account",
        "The choice under each account.",
        page("PostingPage"),
        paged("accounts", "--place", "posting", "--face", "accounts"),
        { marks: [{ names: ["Who watches there:*"], label: "New: who watches", kind: "new", isFirst: true }] }
    ),

    step(
        "posting",
        "posting-week",
        "The week of posts",
        "What goes out and when.",
        page("PostingPage"),
        paged("posting", "--place", "posting"),
        {
            marks: [
                {
                    names: ["He opens the wrong door, YouTube*"],
                    label: "New: views of a post that is out",
                    kind: "new",
                },
            ],
        }
    ),
    step(
        "posting",
        "posting-month",
        "The month",
        "The month of posts.",
        page("MonthBoard"),
        paged("posting", "--place", "posting", "--face", "month")
    ),

    step(
        "studio-writes",
        "studio-script",
        "A video of a script",
        "Each sentence with its source and picture; Claude can take a second look or write it again.",
        page("StudioPage"),
        paged("studio", "--video", "venuse", "--choose", "s3", "--at", "11", ...movie),
        { marks: [{ names: ["Write it again"], label: "New: Claude writes", kind: "new" }] }
    ),
    step(
        "studio-writes",
        "studio-writing",
        "Claude writes the video",
        "The steps are shown while it works, with a key that stops.",
        page("StudioPage"),
        paged("studio", "--video", "venuse", "--face", "writing", ...movie),
        { state: "working" }
    ),
    step(
        "studio-writes",
        "studio-rewrite",
        "A yes before sentences are written anew",
        "Sentences that exist are written anew only after a yes.",
        page("StudioPage"),
        paged("studio", "--video", "venuse", "--face", "rewrite", "--sheet", "studio-rewrite", ...movie)
    ),
    step(
        "studio-writes",
        "studio-find",
        "A picture of a free archive",
        "Pictures with their licence.",
        page("StudioPage"),
        paged("studio", "--video", "venuse", "--choose", "s3", "--face", "found", "--sheet", "studio-found", ...movie)
    ),
    step(
        "studio-writes",
        "studio-order",
        "A picture that a service makes",
        "The price is asked before anything is made.",
        page("StudioPage"),
        paged("studio", "--video", "venuse", "--choose", "s7", "--face", "order", "--sheet", "studio-order", ...movie)
    ),
    step(
        "studio-writes",
        "studio-takes",
        "More than one take",
        "The takes of a sentence, to hear or to see.",
        page("StudioPage"),
        paged("studio", "--video", "venuse", "--choose", "s3", "--face", "takes", "--sheet", "studio-takes", ...movie)
    ),

    step(
        "studio-kinds",
        "studio-first",
        "The kinds of video",
        "The kind of video is chosen before the question.",
        page("StudioPage"),
        paged("studio", "--place", "studio"),
        { marks: [{ names: ["Science in a minute*"], label: "New: the kind of video", kind: "new" }] }
    ),
    step(
        "studio-kinds",
        "studio-kind",
        "A new kind of video",
        "Its language, voice, look and pictures.",
        page("StudioPage"),
        paged("studio", "--place", "studio", "--face", "kind", "--sheet", "studio-kind")
    ),

    step(
        "free-voices",
        "studio-voice",
        "The voice of a video",
        "The free voice and what is missing on this Mac.",
        page("StudioPage"),
        paged("studio", "--video", "venuse", "--choose", "s1", ...movie),
        { marks: [{ names: ["Voice:*"], label: "New: free voices", kind: "new" }] }
    ),

    step(
        "disk",
        "disk-off",
        "The disk page, switch off",
        "What would go, before the switch is on.",
        page("WhoSettings"),
        paged("settings", "--sheet", "settings-disk"),
        { marks: [{ names: ["Remove old movies"], label: "New: removes old movies", kind: "new", foot: 9 }] }
    ),
    step(
        "disk",
        "disk-on",
        "The disk page, switch on",
        "Old movies go by themselves.",
        page("WhoSettings"),
        paged("disk-on", "--sheet", "settings-disk"),
        { marks: [{ names: ["Remove old movies"], label: "New: the switch is on", kind: "new", foot: 9 }] }
    ),

    step(
        "voices-window",
        "voices-empty",
        "A first start of Voices",
        "No voice yet.",
        "Voices/VoicesView.swift",
        voices("voices-empty"),
        { state: "empty" }
    ),
    step(
        "voices-window",
        "voices-new",
        "A new voice",
        "The text to read, the ways to learn it.",
        "Voices/NewVoicePage.swift",
        voices("voices", "--place", "new")
    ),
    step(
        "voices-window",
        "voices-recording",
        "While it records",
        "The level and the clock.",
        "Voices/NewVoicePage.swift",
        voices("voices", "--place", "new", "--show", "recording"),
        { state: "working" }
    ),
    step(
        "voices-window",
        "voices-taken",
        "The recording is taken",
        "A name and whose voice it is.",
        "Voices/NewVoicePage.swift",
        voices("voices", "--place", "new", "--show", "taken")
    ),
    step(
        "voices-window",
        "voices-making",
        "The voice is being made",
        "The progress while it is learned.",
        "Voices/NewVoicePage.swift",
        voices("voices", "--place", "new", "--show", "making"),
        { state: "working" }
    ),
    step(
        "voices-window",
        "voices-failed",
        "It failed",
        "What went wrong, in words.",
        "Voices/NewVoicePage.swift",
        voices("voices", "--place", "new", "--show", "failed"),
        { state: "failed" }
    ),
    step(
        "voices-window",
        "voices-loading",
        "The model loads",
        "The share and the key that stops.",
        "Voices/NewVoicePage.swift",
        voices("voices", "--place", "new", "--show", "loading"),
        { state: "working" }
    ),
    step(
        "voices-window",
        "voices-page",
        "The page of a voice",
        "Listen, cues, and which profiles speak with it.",
        "Voices/VoicesView.swift",
        voices("voices", "--place", "voice:alice-exact-1a2b3c4d")
    ),

    step(
        "voices-service",
        "voices-models",
        "Models and services",
        "Each model with its size, and the services.",
        "Voices/ModelsPage.swift",
        tallVoices("voices", "--place", "settings"),
        {
            marks: [
                {
                    names: ["Services", "Learn a voice with ElevenLabs", "The recording is sent to zyphra.com*"],
                    label: "Changed: a second service, ZONOS3-Small",
                    kind: "changed",
                },
            ],
        }
    ),

    step(
        "recordings",
        "voices-sending",
        "The question before lines of meetings go to a service",
        "A recording with lines of meetings goes only after this yes. Keep it here sends nothing.",
        "Voices/VoicesView.swift",
        voices("voices", "--place", "new", "--show", "sending"),
        { marks: [{ names: ["Send it to elevenlabs.io", "Keep it here"], label: "New: your yes first", kind: "new" }] }
    ),
    step(
        "recordings",
        "voices-recordings",
        "The recordings",
        "Each recording with its voices.",
        "Voices/RecordingsPage.swift",
        voices("voices", "--place", "recordings")
    ),

    step(
        "gpu-voice",
        "gpu-copy",
        "A copy for a rented GPU is asked for",
        "What goes to the company, when, and what a start costs.",
        "Voices/RentedVoiceViews.swift",
        voices("gpu-asleep", "--place", "voice:alice-exact-1a2b3c4d", "--show", "copying")
    ),
    step(
        "gpu-voice",
        "gpu-asleep",
        "A rented voice, asleep",
        "The voice on this Mac speaks while the GPU sleeps.",
        "Voices/RentedVoiceViews.swift",
        voices("gpu-asleep", "--place", "voice:alice-gpu-77aa88bb")
    ),
    step(
        "gpu-voice",
        "gpu-awake",
        "A rented voice, awake",
        "Play speaks with the rented GPU.",
        "Voices/RentedVoiceViews.swift",
        voices("gpu-awake", "--place", "voice:alice-gpu-77aa88bb")
    ),
    step(
        "gpu-voice",
        "gpu-limit",
        "A rented voice at its limit",
        "Nothing starts until the limit is raised.",
        "Voices/RentedVoiceViews.swift",
        voices("gpu-limit", "--place", "voice:alice-gpu-77aa88bb"),
        { state: "at the limit" }
    ),
    step(
        "gpu-voice",
        "gpu-card-set",
        "The card after a set-up",
        "The money of the month against the limit.",
        "Hub/Settings/RentedGpuCard.swift",
        settings("asleep")
    ),
    step(
        "gpu-voice",
        "gpu-card-limit",
        "The card at the limit",
        "Nothing starts any more.",
        "Hub/Settings/RentedGpuCard.swift",
        settings("limit"),
        { state: "at the limit" }
    ),

    step(
        "ai-question",
        "question-first",
        "A tool asks for an AI account",
        "What it is for, what it costs, which accounts may be used, and for how long the yes holds.",
        REQUEST_WINDOW,
        ["{question:first-dark}"]
    ),
    step(
        "ai-question",
        "question-agent",
        "An agent asks, with the text that is sent",
        "Who asks, what the yes is for and what not, what goes, and a menu of models for each account.",
        REQUEST_WINDOW,
        ["{question:agent-open-dark}"]
    ),
    step(
        "ai-question",
        "question-many",
        "Many accounts",
        "The list scrolls, and an account at its limit says until when.",
        REQUEST_WINDOW,
        ["{question:many-dark}"]
    ),
    step(
        "ai-question",
        "question-money",
        "An account that costs money",
        "It is never ticked by itself, and each length names where it stops.",
        REQUEST_WINDOW,
        ["{question:money-dark}"]
    ),

    step(
        "ai-accounts",
        "ai-settings",
        "AI accounts in the settings",
        "The accounts of each tool, every yes with its length, and a question that waits.",
        "Hub/Settings/AiAccountsSettings.swift",
        settings("none")
    ),
];
