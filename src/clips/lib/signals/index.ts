import { AlertSignal } from "./alert";
import { ArmsUpSignal } from "./arms-up";
import { ChatClipSignal } from "./chat-clip";
import { ChatSpikeSignal } from "./chat-spike";
import { CheerSignal } from "./cheer";
import { ClipThatSignal } from "./clip-that";
import { CrySignal } from "./cry";
import { CutsceneSignal } from "./cutscene";
import { EyesWideSignal } from "./eyes-wide";
import { FallBackSignal } from "./fall-back";
import { FastSpeechSignal } from "./fast-speech";
import { BigWinSignal, GamblingSignal } from "./gambling";
import { GameWordSignal } from "./game-word";
import { GaspSignal } from "./gasp";
import { HandFaceSignal } from "./hand-face";
import { JumpSignal } from "./jump";
import { LaughSignal } from "./laugh";
import { LaughAfterSilenceSignal } from "./laugh-after-silence";
import { LeanInSignal } from "./lean-in";
import { LookAwaySignal } from "./look-away";
import { LoudSignal } from "./loud";
import { MeetingSignal } from "./meeting";
import { MouthShockSignal } from "./mouth-shock";
import { OverlapSignal } from "./overlap";
import { PictureChangeSignal } from "./picture-change";
import { QuietAfterLoudSignal } from "./quiet-after-loud";
import { RepeatSignal } from "./repeat";
import { ScreamSignal } from "./scream";
import { ShoulderShakeSignal } from "./shoulder-shake";
import { ShoutSignal } from "./shout";
import { SingSignal } from "./sing";
import { SmileSignal } from "./smile";
import { StillPictureSignal } from "./still-picture";
import { StillThenMoveSignal } from "./still-then-move";
import { SubGiftSignal } from "./sub-gift";
import type { ClipSignal } from "./types";
import { UnusualSignal } from "./unusual";
import { ViewersClippedSignal } from "./viewers-clipped";
import { VoiceJumpSignal } from "./voice-jump";
import { WatchingSignal } from "./watching";

/** Every signal of a streamer. A new one is one file and one row. */
export const SIGNALS = [
    new WatchingSignal(),
    new GamblingSignal(),
    new StillPictureSignal(),
    new BigWinSignal(),
    new LaughSignal(),
    new ShoutSignal(),
    new ScreamSignal(),
    new LoudSignal(),
    new VoiceJumpSignal(),
    new FastSpeechSignal(),
    new QuietAfterLoudSignal(),
    new LaughAfterSilenceSignal(),
    new GaspSignal(),
    new CrySignal(),
    new CheerSignal(),
    new SingSignal(),
    new OverlapSignal(),
    new RepeatSignal(),
    new SmileSignal(),
    new MouthShockSignal(),
    new EyesWideSignal(),
    new HandFaceSignal(),
    new LookAwaySignal(),
    new LeanInSignal(),
    new FallBackSignal(),
    new JumpSignal(),
    new ArmsUpSignal(),
    new ShoulderShakeSignal(),
    new StillThenMoveSignal(),
    new ClipThatSignal(),
    new GameWordSignal(),
    new PictureChangeSignal(),
    new CutsceneSignal(),
    new AlertSignal(),
    new SubGiftSignal(),
    new ChatSpikeSignal(),
    new ChatClipSignal(),
    new ViewersClippedSignal(),
    new MeetingSignal(),
    new UnusualSignal(),
] as const satisfies readonly ClipSignal[];

/** The ids that a condition of an effect can name. */
export type SignalId = (typeof SIGNALS)[number]["id"];
