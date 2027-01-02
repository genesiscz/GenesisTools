import { provideMeetingSamples } from "@genesiscz/utils/ai/voices/from-meetings";

/** Gives the voices the sound of meetings in this process. The sources of meetings load only when somebody asks. */
export const offerMeetingVoices = (): void =>
    provideMeetingSamples(async () => (await import("./voice-source")).meetingVoiceSource());
