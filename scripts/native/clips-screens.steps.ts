/**
 * The journey that `clips-screens.ts` walks: chapters in the order of a person's evening, and one step for each
 * picture. A step lists the ways to make it (`runs`); the first way whose data is there wins.
 *
 *   home     a copy of real clips (--home). The app's service answers.
 *   drawing  an invented page answer from --drawing laid over the fixture (a busy night, a full week, a failure).
 *   fixture  `src/clips/lib/service/__fixtures__/window.json` with invented names. Runs on every Mac.
 *   empty    a first start.
 *
 * No name of a real streamer or viewer belongs here. Placeholders are filled from the data at run time:
 * {clip}, {clip2}, {streamer}, {recording}, {moment}, {proposal} (--pick name=value overrides), {file:x} (a file in
 * a --drawing folder) and {movie} (--movie).
 */
export type Source = "home" | "drawing" | "fixture" | "empty";

export interface Run {
    from: Source;
    args: string[];
    /** A file of page answers in a --drawing folder. */
    pages?: string;
}

export interface Chapter {
    id: string;
    title: string;
}

interface Common {
    id: string;
    chapter: string;
    title: string;
    /** What a person does here, in one plain sentence. */
    sentence: string;
}

export interface AppStep extends Common {
    runs: Run[];
    light?: boolean;
    small?: boolean;
    /** The wide window of the editor, 1500 x 940. */
    wide?: boolean;
    /** Start the app two times and keep the second picture. */
    twice?: boolean;
    /** Cut the player off the right side: a movie that plays is black in a picture taken off screen. */
    noStage?: boolean;
}

/** The editor of a recording, on a copy of --recording. Always the wide window. */
export interface RecorderStep extends Common {
    recorder: {
        tool: string;
        /** Changes of the edit (`tools recorder apply`) that the picture needs. */
        ops?: Record<string, unknown>[];
        args?: string[];
    };
    light?: boolean;
}

/** A frame of a finished short (--short). */
export interface FrameStep extends Common {
    frameAtSec: number;
}

/** Two saved pictures of a polish round (--polish), shown next to each other. */
export interface PairStep extends Common {
    pair: { before: string; after: string };
}

/** A part of an earlier picture, shown large. The numbers are shares of its width and height. */
export interface CropStep extends Common {
    crop: { of: string; x: number; y: number; width: number; height: number };
}

export type Step = AppStep | RecorderStep | FrameStep | PairStep | CropStep;

export const CHAPTERS: readonly Chapter[] = [
    { id: "start", title: "First start" },
    { id: "today", title: "Today" },
    { id: "browse", title: "Browse" },
    { id: "streamer", title: "A streamer" },
    { id: "recording", title: "A recording" },
    { id: "stage", title: "The clip on its stage" },
    { id: "editor", title: "The editor" },
    { id: "words", title: "Rude words" },
    { id: "recording-editor", title: "The recording editor" },
    { id: "videos", title: "A full video" },
    { id: "looks", title: "Looks" },
    { id: "posting", title: "Posting" },
    { id: "studio", title: "The Studio" },
    { id: "settings", title: "Settings" },
    { id: "trouble", title: "When something fails" },
    { id: "light", title: "Light and small" },
    { id: "polish", title: "Before and after" },
];

const home = (...args: string[]): Run => ({ from: "home", args });
const drawing = (pages: string, ...args: string[]): Run => ({ from: "drawing", pages, args });
const fixture = (...args: string[]): Run => ({ from: "fixture", args });

/** The edits that a picture of the recording editor needs. */
const split = [
    { op: "split", at: 20 },
    { op: "split", at: 38 },
];
const keyed = [
    { op: "zoom", from: 10, to: 24, scale: 1.4 },
    { op: "key", id: "{zoom}", at: 13, scale: 2.4 },
    { op: "key", id: "{zoom}", at: 19, scale: 1.2 },
];

const film = ["--recording", "kick-1", "--movie", "{file:film.mp4}"];
/** A stage with a real picture on it: the service draws a still, and only a second start of the app finds it. */
const stage = { twice: true };
const wide = { wide: true };
const editor = (...args: string[]): Run[] => [
    home("--clip", "{clip}", ...args),
    fixture("--clip", "the-bridge", ...args, "--movie", "{movie}"),
];

export const STEPS: readonly Step[] = [
    {
        id: "first-start",
        chapter: "start",
        title: "A first start",
        sentence: "A person opens Clips for the first time and adds the first streamer.",
        runs: [{ from: "empty", args: [] }],
    },

    {
        id: "today-new",
        chapter: "today",
        title: "A stream ended: new clips",
        sentence: "In the evening a person sees what the last stream gave and looks at the best moment first.",
        runs: [drawing("mix.json", "--choose", "c-utek", "--at", "14")],
    },
    {
        id: "today-viewers",
        chapter: "today",
        title: "What viewers clipped",
        sentence: "A person sees first what the viewers of the stream already cut, with the count on each card.",
        crop: { of: "today-new", x: 0.15, y: 0.12, width: 0.51, height: 0.34 },
    },
    {
        id: "today-night",
        chapter: "today",
        title: "The night as a landscape",
        sentence: "A person reads the whole stream at a glance, where it was loud and which moments are kept.",
        crop: { of: "today-new", x: 0.15, y: 0.47, width: 0.51, height: 0.4 },
    },
    {
        id: "today-ready",
        chapter: "today",
        title: "Clips are ready",
        sentence: "A person drops, changes or posts each ready clip and answers who is who.",
        runs: [home(), fixture()],
    },
    {
        id: "at-work",
        chapter: "today",
        title: "At work",
        sentence: "A person opens the list of what the Mac does now, and what waits.",
        runs: [drawing("pages.json", "--choose", "c-utek", "--at", "14", "--sheet", "work")],
    },
    {
        id: "stop-all",
        chapter: "today",
        title: "Stop all",
        sentence: "A person stops every job with one press and goes on later.",
        runs: [drawing("held.json", "--choose", "c-utek", "--at", "14")],
    },

    {
        id: "all-done",
        chapter: "today",
        title: "All looked at",
        sentence: "After the last clip a person plans the kept ones with one key.",
        runs: [drawing("all-done.json", "--choose", "c-utek", "--at", "14")],
    },
    {
        id: "work-waits",
        chapter: "today",
        title: "Work that waits and why",
        sentence: "A person reads which job needs a yes, more room or a network.",
        runs: [drawing("pages-fail.json", "--sheet", "work")],
    },
    {
        id: "on-the-way",
        chapter: "today",
        title: "Clips on the way",
        sentence: "A person watches which step the app makes now.",
        runs: [drawing("making.json")],
    },
    {
        id: "browse-start",
        chapter: "browse",
        title: "Browse",
        sentence: "A person types the name of a channel or pastes addresses of Twitch and Kick.",
        runs: [drawing("browse-start.json", "--place", "browse")],
    },
    {
        id: "browse-found",
        chapter: "browse",
        title: "The channels of a name",
        sentence: "A person picks the channel on Twitch or on Kick.",
        runs: [drawing("browse-found.json", "--browse", "night owl")],
    },
    {
        id: "browse-clips",
        chapter: "browse",
        title: "The clips of a channel",
        sentence: "A person looks through what viewers clipped, by time, order and length.",
        runs: [drawing("browse-channel.json", "--browse", "nightowl")],
    },
    {
        id: "browse-chosen",
        chapter: "browse",
        title: "Several clips chosen",
        sentence: "A person chooses several clips and takes them all at once.",
        runs: [drawing("browse-channel.json", "--browse", "nightowl", "--press", "right,shift-right,shift-right")],
    },
    {
        id: "browse-taking",
        chapter: "browse",
        title: "Clips being taken",
        sentence: "A person watches each chosen clip arrive and tries a failed one again.",
        runs: [drawing("browse-take.json", "--browse", "nightowl")],
    },
    {
        id: "browse-streams",
        chapter: "browse",
        title: "The recordings of a channel",
        sentence: "A person chooses streams and has their moments found.",
        runs: [drawing("browse-channel.json", "--browse", "nightowl", "--face", "streams", "--press", "down")],
    },
    {
        id: "browse-paste",
        chapter: "browse",
        title: "Pasted addresses",
        sentence: "A person pastes several addresses and takes the chosen ones.",
        runs: [
            drawing(
                "browse-paste.json",
                "--browse",
                "https://www.twitch.tv/nightowl/clip/invented-1\nhttps://www.twitch.tv/nightowl/clip/invented-3\nhttps://www.twitch.tv/videos/1000001"
            ),
        ],
    },

    {
        id: "streamer-clips",
        chapter: "streamer",
        title: "A streamer: the clips",
        sentence: "A person opens one streamer and sees every clip of them.",
        runs: [home("--streamer", "{streamer}"), fixture("--streamer", "alice-live")],
    },
    {
        id: "streamer-recordings",
        chapter: "streamer",
        title: "Recordings",
        sentence: "A person picks a stream to work on.",
        runs: [
            home("--streamer", "{streamer}", "--face", "recordings"),
            fixture("--streamer", "alice-live", "--face", "recordings"),
        ],
    },
    {
        id: "streamer-moments",
        chapter: "streamer",
        title: "What counts as a moment",
        sentence: "A person says what is worth a clip for this streamer.",
        runs: [
            drawing("pages.json", "--streamer", "{drawn}", "--face", "moments"),
            home("--streamer", "{streamer}", "--face", "moments"),
        ],
    },
    {
        id: "streamer-camera",
        chapter: "streamer",
        title: "The camera",
        sentence: "A person shows where the face camera sits, so that every cut can follow it.",
        runs: [
            drawing("pages.json", "--streamer", "{drawn}", "--face", "camera"),
            home("--streamer", "{streamer}", "--face", "camera"),
        ],
    },
    {
        id: "may-i-clip",
        chapter: "streamer",
        title: "May I clip him",
        sentence: "A person reads what the streamer said about clips before they post one.",
        runs: [
            home("--streamer", "{streamer}", "--sheet", "said"),
            drawing("said.json", "--streamer", "{drawn}", "--sheet", "said"),
        ],
    },

    {
        id: "recording",
        noStage: true,
        chapter: "recording",
        ...stage,
        title: "The curve of a recording",
        sentence: "A person walks along the loud and busy places of a long stream.",
        runs: [
            drawing("pages.json", "--recording", "kick-1", "--movie", "{movie}"),
            home("--recording", "{recording}"),
            fixture("--recording", "twitch-9000000001", "--movie", "{movie}"),
        ],
    },
    {
        id: "moment",
        noStage: true,
        chapter: "recording",
        ...stage,
        title: "One moment",
        sentence: "A person chooses a moment, watches it and keeps it or drops it.",
        runs: [
            drawing("pages.json", "--recording", "kick-1", "--movie", "{movie}", "--choose", "m-3"),
            home("--recording", "{recording}", "--choose", "{moment}"),
        ],
    },
    {
        id: "cut-by-hand",
        noStage: true,
        chapter: "recording",
        ...stage,
        title: "Cut by hand",
        sentence: "A person marks a start and an end and cuts exactly that piece.",
        runs: [
            drawing("pages.json", "--recording", "kick-1", "--movie", "{movie}", "--range", "1210,1248"),
            home("--recording", "{recording}", "--range", "{range}"),
        ],
    },
    {
        id: "stories",
        chapter: "recording",
        title: "Stories he tells",
        sentence: "A person finds the stories in the stream from what was said.",
        ...stage,
        runs: [drawing("read-full.json", "--recording", "kick-1", "--movie", "{movie}")],
    },
    {
        id: "laughs",
        chapter: "recording",
        title: "Look for laughs",
        sentence: "A person asks for a closer look at the sound and sees what it will cost first.",
        runs: [drawing("read-offer.json", ...film, "--choose", "m-3", "--sheet", "measure")],
    },

    {
        id: "being-made",
        chapter: "stage",
        title: "A clip being made",
        sentence: "A person watches new clips take shape and can already choose one.",
        runs: [drawing("making.json", "--place", "clips", "--choose", "c-tou")],
    },
    {
        id: "ready-clip",
        chapter: "stage",
        ...stage,
        title: "A ready clip",
        sentence: "A person watches the finished clip and then drops, changes or posts it.",
        runs: [
            home("--place", "clips", "--choose", "{clip}", "--at", "8"),
            fixture("--place", "clips", "--choose", "the-bridge"),
        ],
    },
    {
        id: "editor",
        chapter: "editor",
        ...stage,
        ...wide,
        title: "The editor opens",
        sentence: "Nothing is chosen: the stream and Add stand beside the clip.",
        runs: editor("--at", "33"),
    },
    {
        id: "tool-clip",
        chapter: "editor",
        ...stage,
        ...wide,
        title: "The clip",
        sentence: "Set what the whole clip is called and how long it is.",
        runs: editor("--at", "33", "--tool", "clip"),
    },
    {
        id: "tool-cut",
        chapter: "editor",
        ...stage,
        ...wide,
        title: "Cut",
        sentence: "Cut pieces out of the clip and bring them back.",
        runs: editor("--at", "33", "--tool", "cut"),
    },
    {
        id: "tool-transitions",
        chapter: "editor",
        ...stage,
        ...wide,
        title: "Transitions",
        sentence: "Choose how one piece turns into the next.",
        runs: editor("--at", "33", "--tool", "transitions"),
    },
    {
        id: "layouts",
        chapter: "editor",
        ...stage,
        ...wide,
        title: "Layout",
        sentence: "Choose how the camera and the game share the upright picture.",
        runs: editor("--at", "33", "--tool", "layout"),
    },
    {
        id: "tool-frame",
        chapter: "editor",
        ...stage,
        ...wide,
        title: "Frame",
        sentence: "Say which part of the stream each frame shows.",
        runs: editor("--at", "33", "--tool", "frame"),
    },
    {
        id: "tool-zoom",
        chapter: "editor",
        ...stage,
        ...wide,
        title: "Zoom",
        sentence: "Choose where the picture moves closer and how far.",
        runs: editor("--at", "33", "--tool", "zoom"),
    },
    {
        id: "words",
        chapter: "editor",
        ...stage,
        ...wide,
        title: "Words",
        sentence: "Fix a word that was heard wrong, cut it or beep it.",
        runs: editor("--at", "33", "--tool", "words"),
    },
    {
        id: "captions",
        chapter: "editor",
        ...stage,
        ...wide,
        title: "Captions",
        sentence: "Choose how the words look and change every value of the style.",
        runs: editor("--at", "33", "--tool", "captions"),
    },
    {
        id: "hook",
        chapter: "editor",
        ...stage,
        ...wide,
        title: "Text",
        sentence: "Choose a text on the picture, move it and change it.",
        runs: editor("--at", "28.4", "--tool", "text", "--chosen", "text:first"),
    },
    {
        id: "tool-notes",
        chapter: "editor",
        ...stage,
        ...wide,
        title: "Notes",
        sentence: "Add a short note that comes and goes on the picture.",
        runs: editor("--at", "28.2", "--tool", "notes"),
    },
    {
        id: "tool-picture",
        chapter: "editor",
        ...stage,
        ...wide,
        title: "Picture",
        sentence: "Put a picture on the clip and set where it stands.",
        runs: editor("--at", "33", "--tool", "picture"),
    },
    {
        id: "tool-mark",
        chapter: "editor",
        ...stage,
        ...wide,
        title: "Mark",
        sentence: "Point at a thing with an arrow or a circle that follows it.",
        runs: editor("--at", "33", "--tool", "mark"),
    },
    {
        id: "tool-hide",
        chapter: "editor",
        ...stage,
        ...wide,
        title: "Hide",
        sentence: "Hide a part of the picture for the time you choose.",
        runs: editor("--at", "33", "--tool", "hide"),
    },
    {
        id: "tool-sound",
        chapter: "editor",
        ...stage,
        ...wide,
        title: "Sound",
        sentence: "Set each sound and let the music go down while he talks.",
        runs: editor("--at", "33", "--tool", "sound"),
    },
    {
        id: "effect",
        chapter: "editor",
        ...stage,
        ...wide,
        title: "Effects",
        sentence: "Pick an effect and change its parts.",
        runs: [
            home("--clip", "{clip}", "--at", "33", "--tool", "effects", "--proposal", "{proposal}"),
            fixture(
                "--clip",
                "the-bridge",
                "--at",
                "18",
                "--tool",
                "effects",
                "--proposal",
                "p3",
                "--movie",
                "{movie}"
            ),
        ],
    },
    {
        id: "warnings",
        chapter: "editor",
        ...stage,
        ...wide,
        title: "Check",
        sentence: "Read what a site may not like before you post.",
        runs: editor("--at", "33", "--tool", "check"),
    },

    {
        id: "word-chosen",
        chapter: "words",
        ...stage,
        ...wide,
        title: "A chosen word",
        sentence: "Click a word on the timeline and correct it, cut it or hide it.",
        runs: [drawing("words.json", "--clip", "the-bridge", "--tool", "words", "--word", "5", "--movie", "{movie}")],
    },
    {
        id: "rude-words",
        chapter: "words",
        ...stage,
        ...wide,
        title: "Rude words on the timeline",
        sentence: "Each rude word has a bar on the timeline: full is hidden, hollow is heard, and a click turns it.",
        runs: [drawing("words.json", "--clip", "the-bridge", "--tool", "words", "--at", "15", "--movie", "{movie}")],
    },
    {
        id: "rude-word",
        chapter: "words",
        ...stage,
        ...wide,
        title: "One hidden word",
        sentence: "Choose a hidden word and say how it is hidden: a beep, a duck or your own mix.",
        runs: [
            drawing(
                "words.json",
                "--clip",
                "the-bridge",
                "--tool",
                "words",
                "--chosen",
                "rude:word-1510",
                "--at",
                "15.2",
                "--movie",
                "{movie}"
            ),
        ],
    },
    {
        id: "rude-level",
        chapter: "words",
        ...stage,
        ...wide,
        title: "Who may watch the clip",
        sentence: "Turn one dial from Raw to With children and see what gets hidden.",
        runs: [drawing("words.json", "--clip", "the-bridge", "--tool", "clip", "--at", "15", "--movie", "{movie}")],
    },

    {
        id: "rec-clips-now",
        chapter: "recording-editor",
        title: "Cut",
        sentence: "Cut pieces out of a recording and bring them back.",
        recorder: { tool: "cut" },
    },

    {
        id: "rec-transitions-all",
        chapter: "recording-editor",
        title: "Every transition",
        sentence: "Choose how one piece turns into the next, from the whole library.",
        recorder: { tool: "transitions", ops: split, args: ["-recorder.transitions.showsAll", "YES"] },
    },

    {
        id: "rec-frame-now",
        chapter: "recording-editor",
        title: "Frame",
        sentence: "Say how the recording sits in the picture.",
        recorder: { tool: "frame" },
    },

    {
        id: "rec-zoom-now",
        chapter: "recording-editor",
        title: "Zoom",
        sentence: "Draw a zoom from the playhead or pick a ready one.",
        recorder: { tool: "zoom" },
    },

    {
        id: "rec-keys",
        chapter: "recording-editor",
        title: "Keys over time",
        sentence: "A zoom changes how close it is between keys that you set on its curve.",
        recorder: { tool: "zoom", ops: keyed, args: ["--select-zoom", "0"] },
    },

    {
        id: "rec-words-now",
        chapter: "recording-editor",
        title: "Words",
        sentence: "Cut and correct the recording by its words.",
        recorder: { tool: "words" },
    },

    {
        id: "rec-captions-now",
        chapter: "recording-editor",
        title: "Captions",
        sentence: "Pick a look for the captions on the one page for looks.",
        recorder: { tool: "captions" },
    },

    {
        id: "rec-text-now",
        chapter: "recording-editor",
        title: "Text",
        sentence: "Put a text on the picture and choose its look.",
        recorder: { tool: "text" },
    },

    {
        id: "rec-notes",
        chapter: "recording-editor",
        title: "Notes",
        sentence: "Add a short note that comes and goes on the picture.",
        recorder: { tool: "notes" },
    },

    {
        id: "rec-hide-now",
        chapter: "recording-editor",
        title: "Hide",
        sentence: "Hide a part of the picture for the time you choose.",
        recorder: { tool: "hide" },
    },

    {
        id: "rec-colour",
        chapter: "recording-editor",
        title: "Colour",
        sentence: "Grade the whole movie or a stretch of it, with ready grades or five numbers.",
        recorder: { tool: "colour" },
    },

    {
        id: "rec-sound-now",
        chapter: "recording-editor",
        title: "Sound",
        sentence: "Set each sound and clean up the noise.",
        recorder: { tool: "sound" },
    },

    {
        id: "rec-mouse-now",
        chapter: "recording-editor",
        title: "Mouse",
        sentence: "Change how the pointer of the recording looks.",
        recorder: { tool: "cursor" },
    },

    {
        id: "rec-find-now",
        chapter: "recording-editor",
        title: "Find",
        sentence: "Find a moment by what was said or shown.",
        recorder: { tool: "find" },
    },

    {
        id: "rec-export-now",
        chapter: "recording-editor",
        title: "Export",
        sentence: "Check the edit and make the finished file.",
        recorder: { tool: "export" },
    },

    {
        id: "rec-zoom-light-now",
        chapter: "recording-editor",
        title: "Zoom in light",
        sentence: "The zoom tool in a light window.",
        light: true,
        recorder: { tool: "zoom" },
    },

    {
        id: "rec-frame-light-now",
        chapter: "recording-editor",
        title: "Frame in light",
        sentence: "The frame tool in a light window.",
        light: true,
        recorder: { tool: "frame" },
    },

    {
        id: "rec-export-light-now",
        chapter: "recording-editor",
        title: "Export in light",
        sentence: "The export tool in a light window.",
        light: true,
        recorder: { tool: "export" },
    },

    {
        id: "videos-new",
        chapter: "videos",
        ...wide,
        title: "A new video",
        sentence: "Choose the shape, then take the best clips.",
        runs: [
            home("--place", "videos", "--face", "best:6"),
            drawing("videos.json", "--place", "videos", "--face", "new"),
        ],
    },
    {
        id: "videos-board",
        chapter: "videos",
        ...wide,
        ...stage,
        title: "The board of a video",
        sentence: "Put the clips in order, give each a note and a transition, and set the music and the loudness.",
        runs: [
            home("--place", "videos", "--face", "{videoBoard}"),
            drawing("videos.json", "--place", "videos", "--face", "open:best-of-the-week"),
        ],
    },
    {
        id: "videos-clip",
        chapter: "videos",
        ...wide,
        ...stage,
        title: "One clip of the video",
        sentence: "Set the start, the end, the note and the transition of one clip.",
        runs: [
            home("--place", "videos", "--face", "{videoClip}"),
            drawing("videos.json", "--place", "videos", "--face", "open:best-of-the-week:e-chat"),
        ],
    },
    {
        id: "videos-cards",
        chapter: "videos",
        ...wide,
        ...stage,
        title: "The cards",
        sentence: "Write the card that stands before the video.",
        runs: [
            home("--place", "videos", "--face", "{videoCards}"),
            drawing("videos.json", "--place", "videos", "--face", "open:best-of-the-week:card-intro"),
        ],
    },
    {
        id: "videos-list",
        chapter: "videos",
        ...wide,
        title: "Your videos",
        sentence: "See each video you made and go on with it.",
        runs: [home("--place", "videos"), drawing("videos.json", "--place", "videos")],
    },
    {
        id: "videos-post",
        chapter: "videos",
        ...wide,
        title: "Title, text and thumbnail",
        sentence: "Pick the title, fix the text and choose one of the drawn thumbnails.",
        runs: [drawing("videos.json", "--place", "videos", "--face", "post:best-of-the-week")],
    },
    {
        id: "videos-square",
        chapter: "videos",
        ...wide,
        title: "The square shape",
        sentence: "Make the same video square: the cuts, the words and the sound stay.",
        runs: [drawing("videos-square.json", "--place", "videos", "--face", "open:best-of-the-week")],
    },
    {
        id: "videos-finished",
        chapter: "videos",
        ...wide,
        title: "A finished video",
        sentence: "The video says Finished, and it can be changed, posted or shown.",
        runs: [drawing("videos-finished.json", "--place", "videos", "--face", "open:best-of-the-week")],
    },

    {
        id: "looks-captions",
        chapter: "looks",
        title: "Caption styles",
        sentence: "A person sets the caption style that each new clip starts with.",
        runs: [
            home("--place", "looks", "--face", "captions"),
            drawing("pages.json", "--place", "looks", "--face", "captions"),
            fixture("--place", "looks", "--face", "captions"),
        ],
    },
    {
        id: "looks-effects",
        chapter: "looks",
        title: "Effects",
        sentence: "A person sees each effect on a clip and says how often it may come.",
        runs: [home("--place", "looks", "--face", "effects"), fixture("--place", "looks", "--face", "effects")],
    },
    {
        id: "looks-layouts",
        chapter: "looks",
        title: "Layouts",
        sentence: "A person sets the layout that new clips start with.",
        runs: [
            home("--place", "looks", "--face", "layouts"),
            drawing("pages.json", "--place", "looks", "--face", "layouts"),
            fixture("--place", "looks", "--face", "layouts"),
        ],
    },
    {
        id: "looks-sounds",
        chapter: "looks",
        title: "Sounds",
        sentence: "A person hears each sound effect before an effect uses it.",
        runs: [home("--place", "looks", "--face", "sounds"), fixture("--place", "looks", "--face", "sounds")],
    },
    {
        id: "looks-learned",
        chapter: "looks",
        title: "What it learned",
        sentence: "A person reads what the app learned from their choices and can take it back.",
        runs: [drawing("learned.json", "--place", "looks", "--face", "effects", "--choose", "c-tou", "--at", "27")],
    },

    {
        id: "week-empty",
        chapter: "posting",
        title: "An empty week",
        sentence: "A person plans the ready clips into the days of the week.",
        runs: [home("--place", "posting"), fixture("--place", "posting")],
    },
    {
        id: "week-full",
        chapter: "posting",
        title: "A full week",
        sentence: "A person sees what goes out, when and to which account.",
        runs: [drawing("pages.json", "--place", "posting")],
    },
    {
        id: "week-late",
        chapter: "posting",
        title: "One is late",
        sentence: "A person sees a post that missed its time and decides: now, later or never.",
        crop: { of: "week-full", x: 0.15, y: 0.12, width: 0.52, height: 0.13 },
    },
    {
        id: "signed-out",
        chapter: "posting",
        title: "A site signed him out",
        sentence: "The late post says that nothing was sent, and one key signs in.",
        runs: [drawing("pages-fail.json", "--place", "posting")],
    },
    {
        id: "month",
        chapter: "posting",
        title: "The month",
        sentence: "A person looks a few weeks ahead and back.",
        runs: [drawing("pages.json", "--place", "posting", "--face", "month")],
    },
    {
        id: "accounts",
        chapter: "posting",
        title: "Accounts",
        sentence: "A person connects the accounts that the clips go to.",
        runs: [
            drawing("pages.json", "--place", "posting", "--face", "accounts"),
            fixture("--place", "posting", "--face", "accounts"),
        ],
    },
    {
        id: "watched-by",
        chapter: "posting",
        title: "Who watches an account",
        sentence: "A person says who watches each account, and a stricter clip goes there in its own version.",
        runs: [drawing("accounts.json", "--place", "posting", "--face", "accounts")],
    },
    {
        id: "post-text",
        chapter: "posting",
        title: "The text to post",
        sentence: "A person writes the words of the post, checks them and says yes.",
        runs: [drawing("pages.json", "--choose", "c-ptaci", "--sheet", "text", "--at", "8")],
    },

    {
        id: "studio-question",
        chapter: "studio",
        title: "A question",
        sentence: "A person types a question and the Studio makes a short video that answers it.",
        runs: [drawing("empty.json", "--place", "studio")],
    },
    {
        id: "studio-list",
        chapter: "studio",
        title: "Your videos",
        sentence: "A person goes back to any video they asked for.",
        runs: [drawing("fourteen.json", "--place", "studio")],
    },
    {
        id: "studio-script",
        chapter: "studio",
        title: "The script and its sources",
        sentence: "A person reads each sentence with its source and changes what is wrong.",
        runs: [drawing("studio-video.json", "--video", "venuse", "--choose", "s3", "--at", "11")],
    },
    {
        id: "short-1",
        chapter: "studio",
        title: "The finished short",
        sentence: "A person watches the finished video before it goes out.",
        frameAtSec: 3,
    },
    {
        id: "short-2",
        chapter: "studio",
        title: "A scene of the short",
        sentence: "Each sentence has its own picture on the screen.",
        frameAtSec: 12,
    },
    {
        id: "short-3",
        chapter: "studio",
        title: "A later scene",
        sentence: "The pictures follow the words to the end.",
        frameAtSec: 24,
    },

    {
        id: "settings-who",
        chapter: "settings",
        title: "Who does what",
        sentence: "A person decides which work the app does alone and which work waits for them.",
        runs: [home("--sheet", "settings-who"), fixture("--sheet", "settings-who")],
    },
    {
        id: "settings-night",
        chapter: "settings",
        title: "At night",
        sentence: "A person says when the Mac may work while they sleep.",
        runs: [home("--sheet", "settings-night"), fixture("--sheet", "settings-night")],
    },
    {
        id: "settings-disk",
        chapter: "settings",
        title: "Disk",
        sentence: "A person sees what takes space and frees it.",
        runs: [home("--sheet", "settings-disk"), fixture("--sheet", "settings-disk")],
    },
    {
        id: "settings-keys",
        chapter: "settings",
        title: "Keys",
        sentence: "A person looks up the keys that run the window.",
        runs: [home("--sheet", "settings-keys"), fixture("--sheet", "settings-keys")],
    },
    {
        id: "settings-sound",
        chapter: "settings",
        title: "Sound",
        sentence: "A person chooses how loud the app itself may be.",
        runs: [home("--sheet", "settings-sound"), fixture("--sheet", "settings-sound")],
    },

    {
        id: "no-network",
        chapter: "trouble",
        title: "The service does not answer",
        sentence: "A person reads what failed in plain words and tries again.",
        runs: [drawing("pages.json", "--fails", "today.get")],
    },
    {
        id: "full-disk",
        chapter: "trouble",
        title: "The disk is full",
        sentence: "A person sees what waits for room, and nothing is lost.",
        runs: [drawing("pages-fail.json", "--sheet", "work")],
    },
    {
        id: "studio-trouble",
        chapter: "trouble",
        title: "A part is missing",
        sentence: "A person reads which part is missing and how to get it.",
        runs: [drawing("trouble.json", "--place", "studio")],
    },
    {
        id: "gone-movie",
        chapter: "trouble",
        title: "A movie is gone",
        sentence: "A person finds out that a movie was moved and can get it again.",
        runs: [drawing("gone.json", "--place", "clips", "--choose", "c-vaal")],
    },

    {
        id: "today-light",
        chapter: "light",
        title: "Today in light",
        sentence: "The same evening in the light look.",
        light: true,
        runs: [home(), fixture()],
    },
    {
        id: "editor-light",
        chapter: "light",
        title: "Editor in light",
        sentence: "The captions tool in a light window.",
        light: true,
        ...wide,
        ...stage,
        runs: editor("--at", "33", "--tool", "captions"),
    },
    {
        id: "editor-small",
        chapter: "light",
        title: "Editor, small window",
        sentence: "The same tool at 1100 x 720.",
        small: true,
        ...stage,
        runs: editor("--at", "33", "--tool", "captions"),
    },
    {
        id: "today-small",
        chapter: "light",
        title: "Today, small window",
        sentence: "Everything stays usable in the smallest window.",
        small: true,
        runs: [home(), fixture()],
    },
    {
        id: "posting-small",
        chapter: "light",
        title: "Posting, small window",
        sentence: "The week keeps its shape in a small window.",
        small: true,
        light: true,
        runs: [drawing("pages.json", "--place", "posting")],
    },

    {
        id: "pair-today",
        chapter: "polish",
        title: "Today",
        sentence: "The head of Today and the stage beside it.",
        pair: { before: "before/today.webp", after: "polA/round-1-today-after.webp" },
    },
    {
        id: "pair-posting",
        chapter: "polish",
        title: "Posting",
        sentence: "The week of posts.",
        pair: { before: "before/posting.webp", after: "polA/round-2-posting-after.webp" },
    },
    {
        id: "pair-streamer",
        chapter: "polish",
        title: "A streamer",
        sentence: "The page of one streamer.",
        pair: { before: "before/streamer.webp", after: "polA/round-2-streamer-after.webp" },
    },
    {
        id: "pair-editor",
        chapter: "polish",
        title: "The editor",
        sentence: "The editor of one clip.",
        pair: { before: "before/editor.webp", after: "run:captions" },
    },
    {
        id: "pair-looks",
        chapter: "polish",
        title: "Looks",
        sentence: "The effects and their controls.",
        pair: { before: "before/looks.webp", after: "polB/round-2-looks-after.webp" },
    },
];
