import type { ClipEffect } from "../clip-effect";
import { actingCaptions } from "./acting-captions";
import { beatCut } from "./beat-cut";
import { beforeAfter } from "./before-after";
import { bleep } from "./bleep";
import { breathingLayout } from "./breathing-layout";
import { callSplit } from "./call-split";
import { calledIt } from "./called-it";
import { casinoWarning } from "./casino-warning";
import { chatPunchline } from "./chat-punchline";
import { chatStorm } from "./chat-storm";
import { cutOut } from "./cut-out";
import { cutWarning } from "./cut-warning";
import { depthMove } from "./depth-move";
import { dictionaryCard } from "./dictionary-card";
import { doNotClip } from "./do-not-clip";
import { dramaticStop } from "./dramatic-stop";
import { emoteRain } from "./emote-rain";
import { everyoneReacts } from "./everyone-reacts";
import { excuseCounter } from "./excuse-counter";
import { faceOverGame } from "./face-over-game";
import { factCheck } from "./fact-check";
import { freezeFrame } from "./freeze-frame";
import { gameInterface } from "./game-interface";
import { goodPart } from "./good-part";
import { headCenter } from "./head-center";
import { hookText } from "./hook-text";
import { innerVoice } from "./inner-voice";
import { instantReplay } from "./instant-replay";
import { lookThere } from "./look-there";
import { mailWarning } from "./mail-warning";
import { moodLine } from "./mood-line";
import { mouthSticker } from "./mouth-sticker";
import { musicOut } from "./music-out";
import { musicWarning } from "./music-warning";
import { otherFaces } from "./other-faces";
import { ownCaptions } from "./own-captions";
import { perfectLoop } from "./perfect-loop";
import { privateBlur } from "./private-blur";
import { punchIn } from "./punch-in";
import { reactionFirst } from "./reaction-first";
import { remix } from "./remix";
import { rewind } from "./rewind";
import { runningGag } from "./running-gag";
import { safeZones } from "./safe-zones";
import { saidBefore } from "./said-before";
import { scoreChange } from "./score-change";
import { seriesCard } from "./series-card";
import { silenceMeter } from "./silence-meter";
import { slowPush } from "./slow-push";
import { smallThing } from "./small-thing";
import { softerScream } from "./softer-scream";
import { speechBubble } from "./speech-bubble";
import { sponsorWarning } from "./sponsor-warning";
import { squareLayout } from "./square-layout";
import { tellItShort } from "./tell-it-short";
import { threeHooks } from "./three-hooks";
import { trackedMark } from "./tracked-mark";
import { twoSides } from "./two-sides";
import { unfinishedEnd } from "./unfinished-end";
import { voteBar } from "./vote-bar";
import { wholePicture } from "./whole-picture";
import { wideLayout } from "./wide-layout";
import { wordBehind } from "./word-behind";

/** One entry per effect. A new effect is one file and one entry here. */
export const EFFECTS: readonly ClipEffect[] = [
    faceOverGame,
    wideLayout,
    squareLayout,
    goodPart,
    tellItShort,
    headCenter,
    wholePicture,
    actingCaptions,
    punchIn,
    slowPush,
    freezeFrame,
    cutOut,
    wordBehind,
    chatPunchline,
    chatStorm,
    silenceMeter,
    instantReplay,
    threeHooks,
    hookText,
    twoSides,
    ownCaptions,
    cutWarning,
    doNotClip,
    saidBefore,
    musicOut,
    bleep,
    softerScream,
    mouthSticker,
    dramaticStop,
    rewind,
    beatCut,
    perfectLoop,
    remix,

    // Guards and two or more streams
    safeZones,
    privateBlur,
    musicWarning,
    sponsorWarning,
    casinoWarning,
    mailWarning,
    otherFaces,
    callSplit,
    everyoneReacts,

    // Text and chat.
    moodLine,
    voteBar,
    calledIt,
    emoteRain,
    speechBubble,
    dictionaryCard,
    factCheck,
    excuseCounter,
    innerVoice,
    runningGag,
    seriesCard,
    unfinishedEnd,
    beforeAfter,

    // The picture (P11).
    breathingLayout,
    smallThing,
    trackedMark,
    reactionFirst,
    scoreChange,
    lookThere,
    depthMove,
    gameInterface,
];
