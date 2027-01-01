/** Where the words of a recording come from. Each of them is free; a transcription is none of them. */
export const WORDS_FROM = ["own-subtitles", "captions", "transcript", "youtube-upload"] as const;
export type WordsFrom = (typeof WORDS_FROM)[number];
