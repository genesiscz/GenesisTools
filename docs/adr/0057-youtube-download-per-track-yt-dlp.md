---
status: Accepted
date: 2026-12-07
---

# YouTube downloads in tools video drive yt-dlp with one process per track

The owner wanted `tools video` to download a YouTube video, a live stream from its first second and the replay of
an ended one, with video and audio at the same time, and asked that the code live under `src/video/lib/`. The HLS
downloader in `src/video/stream/` cannot do it: a YouTube live stream offers video-only HLS variants with separate
audio groups, which `resolveMedia` refuses, and how far back YouTube's HLS playlist reaches was not measured.
yt-dlp's `--live-from-start` reaches the first second through YouTube's fragments, but downloads the video and the
audio one after the other.

`downloadYoutube` (`src/video/lib/youtube/download.ts`) starts two yt-dlp processes, one for the best video and
one for the best audio, into a `<id>.parts` folder, joins them with `ffmpeg -c copy`, checks that the joined file
has both tracks and is not shorter than its input, renames it into place and moves the parts to the `tools rm`
trash. A track counts as done when its finished file exists, because yt-dlp exits 1 at the clean end of a live
stream. The pure rules (selectors, arguments, progress lines, file names) are in `plan.ts`. The library prints
nothing: it reports events, and the thin door `src/video/commands/youtube.ts` shows them. There is no provider
interface: YouTube is the only site, and a seam for one implementation is a guess.

Main disadvantage: the download depends on yt-dlp keeping up with YouTube's player. On 2026-12-07 its JS challenge
solver crashed on every run and the downloads still worked; a later player change can stop them until `yt-dlp -U`.

Later the same day the HLS engine learned separate audio playlists (two tracks, then the shared
`joinTracks` of `@genesiscz/utils/video/join-tracks`, which this command uses too). The YouTube command stays on
yt-dlp, because YouTube gives its HLS manifest only through its player and the first second of a live stream was
not shown to be reachable that way.

Rejected: teaching the HLS engine separate audio groups instead (a larger change to a 940-line downloader, with no proof
that YouTube's HLS playlist reaches the first second); one yt-dlp with `bv*+ba` (the tracks download in sequence);
a generic track pipeline with a source registry (only one source exists); importing `src/youtube/lib/yt-dlp.ts`
(couples two tools, and it has no live or per-track mode).
