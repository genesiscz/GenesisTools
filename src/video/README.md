# tools video

Work with local videos and web broadcasts from the terminal. It inspects a video, turns it into timestamped PNG
contact sheets for review, makes a video smaller with measured settings instead of guessed ffmpeg flags, and
downloads a broadcast (live or finished) from a saved HAR file, a playlist URL or a page open in your browser.

## Quick start

```sh
tools video probe ./demo.mp4                                 # size, length, codec and rotation as JSON
tools video sheets ./demo.mp4                                # see the whole video in at most 8 pictures
tools video sheets ./demo.mp4 --start 60 --end 65 --fps 4    # one moment in detail
tools video frames ./demo.mp4 --fps 2 --frames-per-image 16  # the same engine, with its whole manifest as JSON
tools video shrink ./talk.mp4 --to 400MB                     # try every preset, recommend one, encode, check
tools video encode ./clips --dry-run                         # what a batch re-encode would do; writes nothing
tools video stream download ./page.har --out talk.mp4        # save a broadcast from a HAR; run it again to resume
tools video youtube download https://www.youtube.com/live/<id>  # a YouTube live stream from its first second
tools video kick download somechannel --range day --out-dir ./clips  # a channel's clips as MP4 (twitch alike)
tools video kick channel somechannel                         # profile, links and chat commands (twitch, youtube alike)
tools video twitch download-chat 1234567890 --from 1:00:00 --to 2:00:00  # chat replay as JSON lines (kick alike)
```

`probe`, `frames`, `shrink` and `encode` need `ffmpeg` and `ffprobe` on the PATH (`brew install ffmpeg` installs both).
`stream download` needs `ffmpeg` only for an `--out` that does not end in `.ts`; a platform recording download and
`--list` need neither. Of the clip commands, only `download`, `download-vod`, `clips check` and `clips repair` need `ffmpeg`; `list-clips`, `channel`, `vods`,
`download-chat` and `manifest` (also `--backfill`) use only HTTP and the folder. `youtube list` and `youtube heatmap` need `yt-dlp`. Silent videos (no audio track) work: `probe` reads the first video stream only.

## Commands

| Command                      | What it does                                             |
|------------------------------|----------------------------------------------------------|
| `probe <input>`              | Print a video's facts as JSON                            |
| `sheets <path>`              | Contact sheets of a video, with settings that fit its length |
| `frames <input>`             | Sample frames into PNGs and labeled contact sheets       |
| `shrink <file>`              | Measure the presets, recommend one, encode, check        |
| `encode <paths...>`          | Re-encode files or folders, keep only verified output    |
| `stream download [source]`   | Save a broadcast from a HAR, a URL or a browser page     |
| `youtube download <url>`     | Save a YouTube video or live stream, video and audio at once |
| `youtube channel <channel>` | Show a YouTube channel's profile                         |
| `youtube list <channel>`    | List a channel's videos, streams or shorts               |
| `youtube heatmap <url>`     | Read the "most replayed" curve of a video                |
| `kick list-clips <channel>`  | List a Kick channel's clips                              |
| `kick download <targets...>` | Save Kick clips as MP4 (no re-encode) with a manifest    |
| `kick channel <channel>`     | Show a Kick channel's profile, links and chat commands   |
| `kick vods <channel>`        | List a Kick channel's VODs and their access              |
| `kick download-vod [vod]`    | Cut a Kick VOD, a time range of it, or a clip's moment   |
| `kick download-chat <vod>`   | Save the chat replay of a finished stream as JSON lines  |
| `kick clips check <dir>`     | Find saved clips with missing parts; changes nothing     |
| `kick clips repair <dir>`    | Load those clips again                                   |
| `kick manifest <dir>`        | Show a folder's clips by VOD; `--backfill` records files |
| `twitch …`                   | The same commands for Twitch                             |

`-v, --verbose` turns on debug logging, `--readme` prints this page, and `tools video help <command>` (or
`<command> --help`) prints a command's flags.

### probe

```sh
tools video probe ./demo.mp4
```

Prints one JSON object: `path`, `durationUs`, `width`, `height`, `displayWidth`, `displayHeight` (after rotation),
`rotation`, `bytes`, `codec`, and `colorSpace` and `colorTransfer` when the file names them. `--json` is accepted;
the output is JSON with or without it. `probe` refuses the same inputs as `frames` (see "Limits" below).

### sheets: look at a video

```sh
tools video sheets ./talk.mp4                                # the whole of it, in at most 8 pictures
tools video sheets ./talk.mp4 --start 600 --end 610 --fps 4  # ten seconds in detail
tools video sheets ./talk.mp4 --fps 1 --frames-per-image 16  # your own rate and size
```

It prints the path and the time range of each picture. Without `--fps` it takes the densest rate at which the whole video
fits in 8 pictures: a clip of 20 seconds gets a frame each half second, a talk of 38 minutes one each 10 seconds. A frame
of every tile is also saved at full size. The settings are those of `frames` below, and `--dir` names the folder.

It is made for agents: the same method is `video_sheets` over MCP and `video.sheets` in the REPL. `video_facts` and
`video.facts` tell the length, size, frame rate and sound of a video and the plan for it.

### frames: contact sheets with the whole manifest

```sh
tools video frames ./demo.mp4 --fps 2 --frames-per-image 16 --difference 0 --out ./evidence
tools video frames ./demo.mp4 --start 2.1 --end 5.4 --fps 4 --frames-per-image 8
```

- `--fps <n>`: samples per second, from 0.001 to 60. 0.1 is one frame in 10 seconds. Default 2.
- `--frames-per-image <n>`: frames on each contact sheet, 1 to 64. Default 16.
- `--difference <percent>`: skip a sample that changed fewer pixels than this, 0 to 100. Default 0 (keep all).
- `--start <seconds>`, `--end <seconds>`: sample only this interval of the original video. Start is inclusive and
  end is exclusive. Either one left out means the start or the end of the whole video.
- `--out <directory>`: the output root. Default `~/.genesis-tools/video/evidence/`.
- `--json`: accepted; the manifest is printed as JSON either way.

Each run publishes a new, immutable generation folder `<out>/<id>/` with `manifest.json`, the sampled PNGs and the
sheets. A bad `--fps` or `--frames-per-image` says what is allowed.

Both commands show their progress on stderr (a bar in a terminal, a line for each 10% elsewhere): reading the video,
cutting frames, comparing frames, drawing the sheets. stdout holds only the result. A video of 38 minutes at 430x270 took
26 to 38 s on 2026-12-29. A range ends the work at its end, so a moment early in a long video is quick.

How sampling works:

- Sampling begins at the selected start, and every timestamp on a frame or a sheet refers to the original video.
  The frame displayed at the start can have a slightly earlier source timestamp, above all in variable frame rate
  video. The original stays unchanged and complete outside the interval.
- For variable-rate video, each sample is the frame displayed at the requested instant. The manifest records both the
  requested time and the actual decoded source timestamp of each frame.
- `--difference` is an overall changed-pixel percentage, separate from Pixelmatch's color sensitivity. Zero keeps
  every sample. The first sample is always kept; each later candidate is compared with the last kept frame. A
  difference equal to the threshold keeps the frame.
- ffmpeg applies the source rotation, and the result is checked against the decoded dimensions. Only 0, 90, 180 and
  270 degrees are accepted.
- Contact sheets hold smaller labeled previews; the individual PNGs keep the full resolution. A partial last sheet
  holds only its real frames. Each sheet records its tile size and its `scale` (how many times the source is shrunk
  in a tile; manifests from 2026-10-30 on). Above a scale of about 3, read the full-resolution frame for text.
- The source is fingerprinted (SHA-256) before and after. A file that changed during the run is refused ("Source video
  changed during preparation"), and nothing is published.
- Cancellation (Ctrl-C) stops the process group the tool started and removes only that generation's unfinished
  `.preparing-<id>` folder. Completed generations stay. The input is never modified.

In the GenesisTools widget's video inspector, the Start and End controls update the estimated frame count and
prepare a new generation; "Whole video" restores the full interval. The widget imports the original to durable
storage before it starts.

#### Limits (probe and frames)

- 24 hours of video, 64 GiB of input and 48 million pixels per frame. They only catch a file with a broken length or size.
- The frames may fill at most half of the free disk. A run that would need more is refused before it starts, with the
  size it needs; the tool never silently changes the rate you chose.
- The widget selects the first 10 minutes of a longer video; move the range for the rest. Its picker offers 1 to 4 frames
  per second.
- HDR sources (PQ or HLG transfer) are refused until you convert them to SDR, so the evidence is never silently
  wrong in color.
- An empty file and a movie with no index ("moov atom not found", a recording that did not finish) are refused by
  name.

`encode`, `shrink` and `stream` have none of these limits: a 108 min talk is a normal input.

### shrink: let the tool pick the settings

```sh
tools video shrink ./talk.mp4 --to 400MB              # measure, show, ask, encode, check
tools video shrink ./talk.mp4 --to 400MB --compare    # also write and open a 2x2 comparison video
tools video shrink ./talk.mp4 --to 400MB --yes        # take the recommendation without asking
tools video shrink ./talk.mp4 --preview-only --json   # only the measurements
```

`tools video shrink <file>` does what otherwise takes an evening of ffmpeg runs:

1. **Plan.** It reads the file, works out the video bitrate a `--to` size leaves, and picks the picture height
   (`--height auto`): the tallest standard height (2160, 1440, 1080, 720, 540, 480, 360) that still gets 0.015 bits
   per pixel. Then it measures that height against one step taller with x264 on the hardest and the median window,
   and keeps the better one. A 108 min 1080p talk at 400 MB gets 0.007 at 1080p and 0.017 at 720p, so it goes to
   720p, which also scored higher at the same size. With `--audio auto`, audio is re-encoded to AAC 96 kbit/s when
   every track runs above 96 kbit/s (a track with no
   recorded rate counts as 128) and the copied audio would take more than 15% of the target. This gives the video
   about 30 kbit/s more. A target that leaves the
   video under 80 kbit/s is refused: pick a larger `--to`.
2. **Sample.** From the source's own packet sizes it finds the hardest, a median and the easiest 10 s (`--window`).
   It keeps away from the first and last 5% when the video is longer than four windows, and cuts each window as a
   lossless reference.
3. **Preview.** Each preset (`fast`, `compatible`, `small`) encodes each window at the share of the target a
   two-pass encode would give it: the average rate times the window's source rate over the file's, to the power
   0.6, kept between a quarter and four times the average. So the hardest stretch of a talk gets about 1.8 times
   the average. A window that lands outside 75% to 110% of its planned size is encoded again at a corrected rate,
   at most twice. Each result is scored against its reference with VMAF and SSIM (the encode scaled back with
   bicubic, the same for every preset). The table shows the mean and the worst window, the predicted size (marked
   "over" when it misses the target) and the predicted encode time. VMAF 95 and above is hard to tell from the
   source, 90 is good, and under 80 shows artifacts.
4. **Recommend.** The best score wins, but a faster preset within 1 VMAF point takes its place, and `small` (AV1)
   must lead by 1.5 points, since AV1 plays in fewer places. Without libvmaf it ranks by SSIM in decibels. A preset
   marked over (predicted above about 110% of `--to`) is not recommended while another preset fits, and the reason
   names it ("cannot reach the size").
5. **Compare** (`--compare`). The hardest window as a 2x2 video beside the input: the source, then each preset, left
   to right and top to bottom, each cell at most 720 px tall. It is `<name>.compare.mp4`, or `<name>.compare-2.mp4`
   and so on when that name is taken (it never writes over a file). On macOS in a terminal it opens in the default
   player.
6. **Encode.** A picker in a terminal (the recommendation first, and "None, stop here"), `--yes`, or `--preset`. The
   encode is `tools video encode` with the size correction, progress and decode check described below, except that
   any saving is kept (there is no `--min-saving`).
7. **Check.** The result is scored on the same windows, next to the sample scores, so you see that the full encode
   kept what the preview promised. This check is advisory: a scoring failure does not undo the written result.

A preset is left out with a warning when this ffmpeg lacks its encoder, or when the input's container cannot hold
its codec (AV1 goes only into `.mp4` and `.mkv`).

- `--to <size>`: fit the whole file into this size (`400MB`, `1.5GB`; a bare number is MB). Without it, each preset
  uses its default quality, and `--height auto` keeps the source height.
- `--height <px|auto|source>`: `auto` (default) as above, `source` keeps the height, or an even number of pixels,
  144 or more (`720` and `720p` both work).
- `--audio <mode>`: `auto` (default), `copy`, or an AAC bitrate in kbit/s.
- `--preset [name]`: preview and encode only this preset. A bare `--preset` offers the names.
- `--window <seconds>`: length of each sample window, 2 to 120. Default 10.
- `--yes`: encode the recommended preset without asking.
- `--preview-only`: show the comparison and stop.
- `--no-preview`: skip the sample encodes. It needs `--preset` or `--yes`, and `--yes` then takes `compatible`.
- `--compare`: write the 2x2 comparison video.
- `--replace`: put the result at the original path; the original goes to the GenesisTools trash, with the same rules
  as `encode --replace`.
- `--progress`: text output always shows the final encode's progress (a bar in a terminal, a plain line per 10%
  otherwise). With `--format json`, `--progress` adds JSON progress lines on stderr; with `jsonl` it adds progress
  events on stdout. (The `--help` line says "JSON lines otherwise"; that is only true for json and jsonl.)
- `--format text|json|jsonl`, `--json`: `json` prints one report at the end; `jsonl` streams the plan, every window
  score and the result as lines.

Without a terminal and without `--yes` or `--preset`, `shrink` measures, encodes nothing, and prints the `--yes`
command. The samples live in a temporary folder (`genesis-shrink-*` in the system temp folder) that is removed when
the run ends; after a failure it stays, and the error names it.

### encode: re-encode in bulk

```sh
tools video encode ./clips --dry-run
tools video encode ./a.mp4 ./b.mov --replace --json
tools video encode ./talk.mp4 --preset compatible --height 720 --target-size 400MB --progress
```

`tools video encode <paths...>` shrinks videos. By default it uses the hardware encoder (HEVC through VideoToolbox,
macOS only), which keeps the CPU free: three jobs use about 28% of one core in total, against about 550% for libx265.
Folders are walked for the containers the encoder can write: `.mp4`, `.m4v`, `.mov` and `.mkv`, but only `.mp4` and
`.mkv` for av1. A `.mov` or `.m4v` inside a folder is then not listed; a file named directly gets the skip reason. The
output keeps the input's container. Before it starts,
the command checks that this ffmpeg has the chosen encoder (`ffmpeg -encoders`) and stops with the reason if not.

Presets, measured on a 10 s clip of a 720p talk recording at 420 kbit/s (2026-11-02, SSIM against the source):

- `fast`: `hevc`, the GPU, with a 20 s GOP and two B-frames. Under a size target, no frame is coarser than QP 36 (loosened on each size
  correction). SSIM 0.982. Fastest and
  almost no CPU, but visibly softer at low bitrates. Plays on Apple devices and most TVs.
- `compatible`: `x264` slow, two passes for a size target. SSIM 0.993. Plays everywhere, Drive preview included; on
  that clip it took about a third of the time x265 took. (`--codec x265` uses preset medium: slow cost 2.4 to 2.6
  times the time for no gain.)
- `small`: `av1`, SVT-AV1 preset 5. SSIM 0.995, the best per byte; older devices may not decode AV1.

Flags and defaults:

- `--preset [name]`: `fast`, `compatible` or `small`. It picks the encoder, so it cannot be combined with `--codec`.
- `--codec [name]`: `hevc` (default), `x264`, `x265` or `av1`. A bare `--codec` (or a bare `--preset`) lists the
  values, as a picker in a terminal. Encoders are a table in `src/utils/video/reencode.ts`, each with its own rate,
  scale and two-pass flags.
- `--quality <n>`: in the encoder's own scale, ignored with `--target-size`. `hevc`: 0 to 100, higher is better,
  default 58 (SSIM against libx265 crf 26 was equal or better on three clips; 50 is visibly lower). `x264`/`x265`:
  CRF 0 to 51, lower is better, default 23/26. `av1`: CRF 1 to 63, default 35.
- `--jobs <n>`: files encoded at once. Default 2: the hardware encoder has few sessions.
- `--min-saving <percent>`: default 25. A smaller saving discards the output.
- `--target-size <size>`: aim each output at this size (`400MB`, `1.5GB`, a bare number is MB) instead of
  `--quality`. The video gets the target minus the audio and a 1% container share; a target that leaves under
  80 kbit/s skips the file. With any encoder, a result outside 90% to 103% of the target is encoded again at a corrected rate, at
  most twice. VideoToolbox misses an average bitrate and needs this most. Each correction also loosens the GPU encoder's QP cap (36,
  then 42, then none), because the cap is a size floor too: on the hardest minute of a talk, `-b:v 300k` gave
  1234 kbit/s at QP 36, 783 at 42 and 498 with no cap. x264 and x265 use two passes, which land within a
  few percent, so they rarely need it. An input already in the target codec is a candidate too. A bitrate cap (`-maxrate`) is not used: on
  VideoToolbox it starved the picture (SSIM 0.859).
- `--height <px>`: scale a taller video down to this height (even, 144 or more), with Lanczos on the CPU for every
  encoder. `hevc` still decodes and encodes on the GPU. The GPU scaler (`scale_vt`) was dropped: at the same bitrate
  it scored VMAF 76.7 against 90.1 for Lanczos, for 0.6 s less CPU per 10 s of 1080p.
- `--audio <mode>`: `auto` (default; copy, but AAC 96 kbit/s when every track is above 96 kbit/s and copied audio
  would take over 15% of `--target-size`), `copy`, or an AAC bitrate from 16 to 512 kbit/s (`96`, `128k`).
- `--progress`: report each encode while it runs, from ffmpeg's `-progress` output. In a terminal it is a clack bar;
  without one, a line per 10%. With `--format json` the progress events are JSON lines on stderr and stdout stays one
  document; with `--format jsonl` stdout carries `{"type":"progress",...}` lines and a `{"type":"row",...}` line for
  each file as soon as it is finished.
- `--format text|json|jsonl`: text (the table, the default), json (all rows at the end; `--json` is the same), or
  jsonl.
- `--dry-run`: lists each file with its size and skip reason (status `planned` for a file it would encode), writes
  nothing.
- `--replace`: the result takes the original path; the original goes to the GenesisTools trash and the batch id is
  printed. See "Replace and undo" below. Without it the result is `<name>.<codec>.<ext>` beside the input
  (`talk.hevc.mp4`, `talk.x264.mp4`).
- `--json`: one row per file (`input`, `output`, `inputBytes`, `outputBytes`, `saving`, `kept`, `status`, `reason`,
  `trashBatch`, `seconds`).

Skipped with a reason: files already in the target codec (unless a size target, a smaller height or an audio change
asks for work), files with a track the encode does not carry over (a data track like an iPhone `.MOV`'s `mebx`
metadata, a subtitle, a second video, a cover picture, an attachment), files ffprobe reads and rejects as not a
video, containers that cannot hold the codec (AV1 takes only `.mp4` and `.mkv`), earlier `.<codec>` outputs, and a
file whose output name is already taken. The encode keeps the first playable video (`0:V:0`, never a cover picture)
and every audio track.

A result is kept only when it is at least `--min-saving` smaller, its duration is within 0.5 s of the input, its video
is in the target codec, it has every audio track the input had, and a full decode (`ffmpeg -v error -xerror`, on the
GPU for `hevc`) of the video and every audio track prints nothing. Otherwise the output is discarded and the input
stays. The original's device, inode, size and modification time are read before the probe; a result is installed
only while the original still matches them, so an edit during the encode, or another run's replace, discards the
result and the original is never trashed for a stale encode. Each ffmpeg (the encoder check, the encode and the
decode check) runs under `nice -n 10`; background QoS (`taskpolicy -b`) starved the jobs on a loaded Mac, so it is
not used.

Each encode is written into a new hidden folder beside its input (`.<name>.<ext>.<codec>-XXXXXX`), which only that
run uses and removes when it finishes. The folder walk skips hidden folders, ffmpeg runs with `-n` so it never writes
over a file, and the result takes its final name only when nothing is there yet. Two runs on the same folder therefore
never touch each other's files.

The command exits 1 when any file failed (ffmpeg, the replace, a probe that could not run: no ffprobe, a timeout,
a file this process cannot read, or a file that was gone when its turn came); skipped and discarded files exit 0. A
failed file never stops the others: every file gets its row.

#### Replace and undo

- A person at a terminal replaces as asked.
- An agent may not replace a file that the `tools rm` rules mark "ask": the verified result stays beside it as
  `<name>.<codec>.<ext>` (status `kept-beside`), and the summary prints the `tools rm <originals>` command a person
  runs to finish.
- A "deny" verdict stops everyone.
- When the trash move or the install fails after the original moved, the original is put back and the row is
  `failed`. If that also fails, the row keeps its `trashBatch` and the summary prints the `tools rm restore <batch>`
  command.

`tools rm restore <batch>` alone refuses after a replace, because the new file sits at the original path. The summary
prints one line that undoes it after every replace (the sibling name follows the codec):

```sh
mv -n ./a.mp4 ./a.hevc.mp4 && test ! -e ./a.mp4 && tools rm restore <batch>
```

`mv -n` never writes over an `a.hevc.mp4` that is already there, and since it exits 0 when it skips, the `test`
lets the restore run only when the original path is free.

### stream download: save a broadcast

```sh
tools video stream download ./page.har --list
tools video stream download ./page.har --stream 1 --out talk.mp4
tools video stream download https://cdn.example.com/live/abc123/master.m3u8 --header "Referer: https://example.com/"
tools video stream download --out talk.mp4 --stitch-only
```

`tools video stream download [source]` takes a HAR file (DevTools, Network, "Save all as HAR"), a playlist URL, or
`--chrome-cdp <page url>`. It finds the HLS playlists in the HAR, replays their `Referer`, `Origin`, `User-Agent`,
`Accept-Language`, `Cookie` and `Authorization` headers (a fallback browser `User-Agent` is added when none was
captured), and downloads every segment until the stream ends. Then it stitches them into
`--out`.

Flags and defaults:

- `--out <file>`: the output file. A `.ts` output is the segments concatenated; any other container goes through
  `ffmpeg -c copy`. Default: a name from the page and the playlist's folder, so `https://example.com/watch/2` with
  `/live/abc123/master.m3u8` becomes `example-com-watch-2-abc123.mp4`. A platform recording defaults to
  `<page>-<title>-<event id>.mp4`.
- `--quality <value>`: `best` (default), `worst`, or a height such as `720`, for the variant of a master playlist.
  A resume without it keeps the quality the parts were downloaded at.
- `--stream <n|id>`: which source: its number or its `[--stream id]` in `--list`, or a part of a playlist URL.
- `--header <line>`: an extra request header `"Name: value"`; repeat it for more.
- `--jobs <n>`: segments downloaded at once. Default 6.
- `--idle-timeout <seconds>`: treat a live stream as ended after this long with no new segment. Default 120.
- `--no-backfill`: start at the live window instead of the oldest segment the CDN keeps.
- `--stitch-only`: download nothing; stitch the segments already in `<out>.parts`.
- `--list`: list the sources the HAR leads to, each checked now, and exit. It needs a HAR or `--chrome-cdp`.
- `--chrome-cdp <page url>`, `--chrome-cdp-port <n>`, `--chrome-cdp-wait <seconds>` (default 30): record the page in
  your own browser instead of reading a HAR. See below.
- `--wait-recording [minutes]`: wait for the platform's recording while the broadcast is live or the recording is
  not made yet, asking every minute. Default 240 minutes. Picking a recording that is not made yet (in the picker,
  or with `--stream recording-<id>`) waits for it the same way. It is ignored with `--stream` or `--from-stream`.
- `--from-stream`: never take the platform's recording; offer only the HLS streams.
- `--keep-parts`: keep `<out>.parts` after a complete download.
- `--json`: print the result as JSON.

How the download works:

- **From the start.** A live playlist lists only the last few segments, but a CDN often keeps older ones. When the
  segment names carry their sequence number, the tool finds the oldest one the CDN still serves (a binary search) and
  downloads from there. `--no-backfill` starts at the live window.
- **Until the end.** It re-reads the playlist every target duration. It stops at `#EXT-X-ENDLIST`, after three 404 or
  410 answers in a row for the playlist, or after `--idle-timeout` seconds without a new segment.
- **Retries.** Each segment gets four attempts with a 120 s timeout each. A segment that still fails (not a 404 or
  410: a network error, a 403, a 5xx) stops the stitch: the tool exits 1 and prints the command that retries it, and
  the command that stitches without it. Segments that failed all four attempts get one more try at the end of the run.
- **Resume.** Segments go to `<out>.parts/` (written to `.part`, then renamed, so a killed run leaves no half
  segment). Run the same command again: it skips what is on disk, downloads the rest, and stitches again. Segments
  the CDN answered 404 or 410 for are asked for once more. Without a source it resumes from `<out>.parts/state.json`.
  A parts folder that holds another stream is refused: pass another `--out` or the same `--quality` as before.
  When the playlist itself is gone (404 or 410), a resume fills the gaps between the first and last segments on disk from the saved
  segment-name template, then stitches. `--stitch-only` stitches what is there. Ctrl-C stops, keeps the parts, prints
  the resume command, and exits 130.
- **Stitch.** Segments the CDN had already deleted are reported as gaps. A stream that may still be live is reported
  with the command that downloads the rest.
- **Cleanup.** Once the stream has ended and every segment is in the output, the parts folder goes to the `tools rm`
  trash, and the run prints the `tools rm restore <batch>` command. The trash keeps it for the `tools rm` setting
  `grace-other` (60 minutes by default) before it is deleted. A stopped, live or incomplete download keeps the folder
  for a resume, and `--keep-parts` always keeps it. (The `--keep-parts` help line says 10 minutes; the code uses the
  `grace-other` setting.)
- **Audio in a separate playlist** (a master playlist whose variant names an `EXT-X-MEDIA` audio group with its own
  URI): the video variant and the default audio rendition download at the same time, each into its own folder inside
  `<out>.parts` (`video.ts`, `audio.ts`, each with its own state, so a rerun resumes both), and `ffmpeg -c copy`
  joins them into `--out`. The joined file is checked (a video and an audio track, not shorter than the tracks)
  before it gets its name.
- **Not supported:** encrypted segments and byte-range playlists.

`state.json` holds the replayed headers, cookies included, so it is written with mode 600.

#### Pick the source: the platform's recording, the page's replay, or the live stream

```sh
tools video stream download ./page.har --list               # every source, each checked now, with its --stream id
tools video stream download ./page.har                      # a terminal asks which one; the best is first
tools video stream download ./page.har --stream abc123      # a source by its id (or its number in --list)
tools video stream download ./page.har --wait-recording     # wait (up to 240 min) for the platform's recording
tools video stream download --chrome-cdp https://example.com/event/3 --list
```

A broadcast can be downloaded from up to three places, and they differ:

- **The platform's original recording.** Some players ask their platform's API about the broadcast, and that answer is
  in the HAR (StreamYard webinars today). The tool asks the same API again with the player's own headers. Once the
  broadcast has ended, the answer carries the platform's own file: one MP4 in the original quality (a 1 h 47 min talk
  was 3.75 GB at 1080p, 4.6 Mbit/s). It downloads into `<out>.part` first, and a rerun resumes it with `Range`.
- **The page's replay.** Many pages swap the live player for a replay once the broadcast ends (a Bunny Stream player,
  for example). It is a finished HLS stream: the same length, often re-encoded smaller (the same talk was 1.7 GB at
  2.1 Mbit/s). A HAR or a capture made after the swap has it.
- **The live stream.** A CDN keeps only the latest part of a live stream, so it misses the start of a long broadcast,
  and it is gone soon after the end.

`--list` shows each source with its length and height. A stream's id is its playlist's folder name; a recording's id
is `recording-<event id>`. Without `--stream`, a terminal asks which one, with the best first: a recording, then
finished streams (longest first), then live ones, then a recording still to wait for. Without a terminal the best one
is taken (`--json` also skips the picker), except a recording that is not made yet: then it exits 1 and prints the
commands that wait for it or take
a stream now. `--from-stream` offers only the HLS streams. The printed resume command keeps `--stream` and
`--quality`. When `--wait-recording` runs out of time, or the platform says there will be no recording, it exits 1;
a timeout also prints the command that waits longer, and both print the `--list` command.

The player's session in a HAR lasts about a month. After that the API answers 401, and a fresh HAR is needed.

`--chrome-cdp <page url>` records the HAR in your own browser instead of DevTools. It reloads the tab that has the page
open, or opens a tab and closes it afterwards, and records the page and its embedded players (they run in their own
process, so each one is attached separately). It stops when playlists and player answers stop coming, or after
`--chrome-cdp-wait` seconds (30). The HAR is saved as `~/.genesis-tools/video/captures/<time>-<page>.har` (mode 600),
and the messages print the path, so a later run can read it. A capture also offers the platform recordings of earlier
captures of the same page, since the page no longer loads that player once it shows the replay. The browser needs a
debug port: `--chrome-cdp-port`, else the browser that has the page open, else 9222 (`tools chrome-devtools restart
--browser brave --port 9222` turns it on).

Credentials stay with their origin: the cookies and the Authorization header of a HAR go only to the origin of the
playlist they were captured for, never to another host a playlist points at.

A new platform is one file in `stream/providers/` that implements `StreamProvider` (find its answers in a HAR, ask the
API now) and one entry in `STREAM_PROVIDERS`.

### youtube download: a video or a live stream from its first second

```sh
tools video youtube download https://www.youtube.com/live/<id>          # live: from its start, followed to its end
tools video youtube download https://www.youtube.com/watch?v=<id> --quality 720
tools video youtube download <url> --out-dir ~/Movies/talks --json
```

It reads the video's details, then downloads the best video and the best audio at the same time (two yt-dlp
processes, `--fragments` each, default 8) into `<out-dir>/<id>.parts`, and joins them with `ffmpeg -c copy` into
`<channel> - <title> [<id>].mp4`. A live stream (`is_live`) and the replay of an ended one (`post_live`) are taken
from their first second unless `--no-from-start`. The joined file is checked (a video and an audio track, not
shorter than its input, and the video and the audio within 3 s of each other's length) before it gets its name, and
the parts then go to the `tools rm` trash. A fragment that never arrives fails its track, except in a broadcast still
on air, whose newest fragment is asked for before it exists; there yt-dlp skips it. A skipped fragment with a later one
after it is a hole in the middle: the file is still joined (a broadcast cannot be fetched again), but the parts stay,
a warning names the fragments, and `--json` carries them in `holes` with the folder in `keptParts`.
`--quality 720` takes the best video not taller than 720 and fails when the video has none that low. Run the same
command again to resume; a finished file is not downloaded again. A choice that is not the default is part of both
names (`… [<id>].720p.mp4` and `<id>.720p.parts`; `from-now` for `--no-from-start` on a live stream or its replay;
`720p-from-now` for both), so a run with other options downloads its own file. `--max-hours` (default 12) stops a stream that
never ends. `--progress-every <seconds>` (default 1) sets how often the progress line updates; it updates in place. Needs `yt-dlp` and `ffmpeg`; when one is missing, the command stops at once and prints the `brew install` line
for it. When YouTube changes its player, run `yt-dlp -U` first.

### youtube list, youtube heatmap

```sh
tools video youtube list @somechannel --tab streams --limit 50 --json
tools video youtube list @somechannel --tab shorts --limit 5 --exact
tools video youtube heatmap "https://www.youtube.com/watch?v=<id>" --json
```

`list` reads one tab of a channel (`--tab videos|streams|shorts`, default `videos`), newest first, `--limit` 30 (`0` for
all). The channel is an @handle, a `UC…` id or a URL. YouTube's list says "2 weeks ago", so `publishedAt` is counted
back from that and is days to months off for an old video, and it says no date, views or length for shorts. `--exact`
opens each video for the real values, about 2 s each. A channel without the tab gives `hasTab: false` and no videos.
`heatmap` gives about 100 spans with `value` 0 to 1 (1 is the most replayed); `heatmap` is null when YouTube has none,
as for a new video or one with few views. The chat replay of a YouTube stream is not offered: YouTube answered "Sign in
to confirm you're not a bot" for it (2026-12-27).

### channel: what a channel says about itself

```sh
tools video kick channel somechannel
tools video twitch channel somechannel --json
tools video youtube channel @somechannel --json
```

`--json` prints one profile with the same fields for the three sites: name, profile text, followers, `verified` (Kick's
checkmark, Twitch's partner role), creation date, last stream, links (`from` the profile or a `panel`), panel texts, Kick's
chat rules, and the public commands of StreamElements, Nightbot and Fossabot. Null and an empty list mean that the
channel does not say it. A source that could not be read is named in `failed`, and the rest still counts. Average
viewers and streamed hours of the last 30 days come from TwitchTracker, so only Twitch has them. The bots find a channel
by its name, so a Kick channel shows the commands of the bot account with the same name.

### kick, twitch: clips, VODs and the clips manifest

`tools video kick …` and `tools video twitch …` have the same commands. Each site is one `ClipProvider`
(`src/video/kick/provider.ts`, `src/video/twitch/provider.ts`) in the `CLIP_PROVIDERS` table
(`src/video/clips/providers.ts`); the commands, the download, the manifest and the VOD cut in `src/video/clips/` are
shared. A new site is one folder, its id in `CLIP_PROVIDER_IDS` (`src/video/clips/types.ts`) and one entry in that
table, with its permitted HTTPS CDN hosts in `MEDIA_HOSTS` (`src/video/clips/files.ts`). The table's key type makes a missing id or entry a compile error.

```sh
tools video kick list-clips "https://kick.com/somechannel/clips?sort=date&range=day"
tools video kick download somechannel --since 12h --limit 0 --out-dir ./clips
tools video twitch list-clips "https://www.twitch.tv/somechannel/clips?filter=clips&range=7d" --limit 50
tools video twitch download "https://www.twitch.tv/somechannel/clip/SomeClipName-a1B2c3D4e5F6g7H8" --out-dir ./clips
tools video twitch download somechannel --quality 720p --out-dir ./clips-720p
tools video kick vods somechannel
tools video kick download-vod "https://kick.com/somechannel/videos/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b" \
    --from 1:00:00 \
    --to 1:05:00
tools video twitch download-vod \
    --clip "https://www.twitch.tv/somechannel/clip/SomeClipName-a1B2c3D4e5F6g7H8" \
    --pad 30s \
    --quality 720p \
    --out-dir ./vods
tools video kick manifest ./clips --backfill
tools video kick clips check ./clips
tools video kick clips repair ./clips
```

- `list-clips <channel>` takes a name, a channel page, or a clips page URL copied from the browser. The page's own
  sort (Kick) and range are used; `--sort` and `--range` override them.
- `download <targets...>` takes clip URLs, bare clip ids (Kick `clip_…`, Twitch slugs) and channel or clips page
  URLs. A channel downloads the clips that `list-clips` shows for the same flags.
- `--sort`: Kick `date` (default) or `view`; Twitch `view` (default), `trending` or `date`. Twitch's API refuses a date
  order, so Twitch `date` reads every page of the range by views and sorts it here.
  A list that a site cuts short (a refused page, empty pages without end) fails with exit code 1, never as a short list. `--range day|week|month|all`
  (default Kick `all`, Twitch `week`), `--limit <n>` clips per channel (default 20, `0` for all).
- `--since <when>` keeps only clips made since then: a duration back from now (`12h`, `90m`, `2d`), `HH:MM` today, or
  an ISO date. With Kick `--sort date` the pages stop at the first page that reaches back past it.
- `--quality <name>` (`download`): `best` (default), `worst`, a height such as `720p`, or a name such as `720p60`.
  Twitch serves a clip in several qualities (measured 2026-11-21 on one clip: `1080p60`, `720p60`, `480p`, `360p`); a
  clip that lacks the asked one fails and names the ones it has. Kick serves a clip only in the stream's own quality
  (one media playlist, no other renditions), so Kick `download` refuses any other `--quality`; cut a lower quality from
  the VOD with `download-vod --clip … --quality …`.
- `--out-dir <dir>` (default the current folder), `--jobs <n>` clips at once (default 3), `--force` downloads a clip
  again. Without `--force` a clip whose file exists is skipped, so a rerun only fetches new clips.
- Kick's clip list has no `vodOffsetSec` and no `likes` (0); `streamId` is the VOD that was recording at the clip's time,
  and null for a clip older than the channel's VOD list. `download` and `manifest` find the place in the VOD themselves.
- `--json` prints the clips (`list-clips`) or one row per clip with `status` `saved`, `exists` or `failed` and its
  `source` (`download`). A failed clip sets exit code 1.

Clip files are named `<channel>-<YYYY-MM-DD>-<title>[-<quality>]-<id>.mp4` (Kick: the clip id without `clip_`;
Twitch: `tw_<slug>`). Every part from the site's answer keeps only letters, digits, `_` and `-`, so a name never
leaves `--out-dir`. The quality is in the name only when the site offers a better one, so a `720p60` copy sits next to
the best one instead of replacing it. The parts of a Kick clip are byte ranges of several files: each one is loaded and
checked by itself, and `ffmpeg -c copy` joins them; a Twitch clip is one MP4. This happens in a private hidden folder made
for that run (`.video-part-XXXXXX/` in `--out-dir`), and the file takes its final name only after ffmpeg exits 0 and the
times of its packets show no hole over 0.3 s in the picture or the sound; a clip with a hole is loaded once more and
then fails. Without `--force` a file another run published meanwhile stays, and the clip reports `exists`. A
failed or stopped copy leaves nothing behind, and one clip's failure (ffmpeg or the disk) is a `failed` row that does
not stop the others. A filesystem without hard-link publication requires `--force`. Provider URLs, redirects and HLS references must use the provider's HTTPS CDN hosts. ffmpeg uses `-protocol_whitelist https,tls,tcp,crypto`, and
the day log shows media URLs without their query, which carries Twitch's playback token. No command needs a login:
Kick's public web API, and Twitch's GQL with the client id twitch.tv itself sends, or for lists the one TwitchDownloader
sends, because GQL refuses page 2 to the first ("failed integrity check"). These are unofficial APIs that change: Kick's
older API lost every clip since 16 December 2026 without an error.

**The manifest.** `download` writes `clips-manifest.json` into the folder, one section per site
(`providers.kick`, `providers.twitch`), each with `clips` (by clip id), `vods` (by stream id, which is the VOD's id) and `vodParts` (by file).
A clip record holds the title, the clip page URL, the media URL (Kick's playlist; Twitch's best MP4 without its token,
which plays only once signed), channel, creator, category, views, length, its latest file with that file's `quality`
(`1080p60`, Kick `source`; null for a file only read by `--backfill`), `files` (every saved file of the clip by name,
each with its own `bytes` and `quality`, so a `720p` copy beside the best one keeps its own), and its `source`: the
stream id, the VOD id and page, the stream time it covers (`startAt`, `endAt`) and its place in the VOD
(`vodOffsetSec`, `vodEndOffsetSec`, and Twitch's `vodUrlAtClip` with `?t=`). Each write reads the file again under a
lock (`clips-manifest.json.lock` while it writes), so a Kick download, a Twitch download and a VOD cut into one folder
at once keep each other's records. In December 2026 Kick gave its VODs new ids and dropped the stream number that older
manifests used; the next write into such a folder moves the records of a VOD to its new id. Kick clips have no description;
Twitch's API gives none either. `offsetFrom` says how the place was found:

- `site`: the site names the offset. Twitch: `videoOffsetSeconds`. Kick, when the VOD playlist is closed:
  `vod_starts_at`, which is the exact offset rounded down to a whole second (measured 2026-11-21 on 309 clips with a
  `vod-playlist` offset: 0 to 0.97 s early). So every clip of a VOD puts the VOD's start in a one-second window, and
  the clips together narrow it: on three public VODs the window was 0.07 to 0.15 s wide and its middle within 0.05 s
  of the playlist's own start. The offsets count from that middle, so clips of one VOD keep their exact distances. One
  clip alone is within 0.5 s, so run `manifest --backfill` to fit with all clips of the folder. Kick gives 0 until it
  has placed a fresh clip; 0 counts as none, as does a value that is not a whole number of seconds under a week. A Kick
  clip whose playlist carries no stream time keeps this offset with no `startAt`.
- `vod-playlist`: Kick clip and VOD playlists both carry the stream time of every segment (also for a clip cut from a
  VOD later), so the offset is their difference. For a clip with subtitles Kick wraps that playlist in a master
  playlist, and the best variant is read. Measured 2026-11-20 on one viewer's clip: the clip's audio matched
  the cut at that offset within 0.07 s.
- A VOD playlist read once keeps its start in the manifest's `vods`. When the site closes it later (Kick turned a public
  VOD subscriber-only within a day), Kick clips of that VOD are still placed from that start (`vod-playlist`). A Twitch
  clip keeps Twitch's own offset, since its stream time is derived from that offset.
- `stream-clock`: the VOD playlist is closed and Kick names no offset. The video of a clip keeps the clock of its stream,
  and second 0 of a VOD stands at 60.03 s plus the distance of two keyframes, so the first bytes of one clip place all
  clips of that VOD. Measured 2026-12-28 on 48 open VODs of 10 channels: 42 within 0.1 s, the worst 3.3 s off.
- `stream-start`: none of these, so the offset counts from Kick's stream start, a few seconds off
  (on 80 subscriber-only clips: 3.6 to 4.8 s early). `manifest` marks these with `~`.

`manifest <dir>` prints the clips by VOD, sorted by their place. It names a clip that overlaps another by at least
90% of the longer one ("same as …", the same span clipped twice) and a clip that lies inside a longer clip
("inside …"). Two clips are compared on VOD offsets when both have them, else on stream time when both have it.
`--json` prints the manifest and every overlapping pair with `duplicate`, `contained` and `containedId` (the clip
inside the other). `--backfill` reads every non-empty clip file of that site in the folder from the site again and
records it: use it for files saved before the manifest existed.

**Missing parts.** `clips check <dir>` reads the packets of every clip that the manifest names and lists the files that
miss a part of their picture or sound (exit code 1 when there are any). Kick clips saved before 2026-12-28 miss two of
every ten seconds: ffmpeg asks for the next part ahead of time, and with byte ranges of several files it left one out at
each new file, with exit 0 and the right length in the header. It changes nothing.
`clips repair <dir>` loads each of those clips again beside the old
file and puts the new one in its place only when it is whole and not shorter; a clip that the site no longer has keeps its
old file and is named. Kick itself has only the first part of a few clips. The repair says so and writes it into the
manifest (`siteSec`), and from then on the check counts such a file as whole.

**VOD cuts.** `vods <channel>` lists the streams and their VOD access (Kick's word; Twitch's list does not say, so
`unknown`). `download-vod [vod]` cuts the VOD (a VOD URL or id) with `ffmpeg -ss … -t … -c copy` into
`<channel>-<date>-<title>-<VOD id>[-<from>_<to>]-<quality>.mp4` and records it in `vodParts`. The range is in the name
to the millisecond (`1-02-03.250`) and is left out only for the whole VOD. `--from` and `--to` take `1:02:03`, `62:03`,
seconds or `90m`. `--clip <clip>` cuts the clip's moment plus `--pad` (default `30s`) on each side and finds the VOD
itself; it refuses `--from` and `--to`, and a `[vod]` of another stream than the clip's. `--quality` picks a variant as `download`
does (`best`, `worst`, `720p`, `720p60`; default the highest bitrate). A variant is named by its height and frame rate
(`720p60`; 30 fps and below take no suffix), and two variants of one name add their folder (`720p-720p30`). A variant
whose audio is a separate playlist is refused, since the copy would have no sound. A cut whose size estimate (variant
bitrate times length, 12 Mbit/s when the playlist names no bitrate) does not fit on the disk with 2 GB to spare is
refused. A subscriber-only VOD (Kick `subscriber_only`, Twitch's CDN answering 403) cannot be cut without a login.

**Long cuts and whole VODs.** From 10 minutes on, `download-vod` first saves the VOD's segments in `<file>.parts/`
(`--jobs` at once, default 6), checks each one (its full length, whole MPEG-TS packets), asks again for a broken one up to
4 times, and then joins them with `ffmpeg -c copy`. A run that was stopped, or killed, keeps the parts: the same command
goes on with the ones that are missing. After the join the parts go to the `tools rm` trash. Parts and file are on the disk
together for a while, so the size check asks for twice the size. A part the site no longer has is left out, and one that
Twitch muted is saved without sound; both are named with their time in the VOD, and in `holes` with `--json`.
`--json --progress` writes one JSON line per step to stderr: `{"type":"progress","phase":"download","unit":"parts",
"done":180,"total":1424,"resumed":0,"bytes":65365344,"bytesPerSec":2797662,"etaSec":161}`, and `phase` `join` at the end.
Measured 2026-12-27 on a Kick VOD of 3:57:12, killed after 181 of 1,424 parts: the file is 0.05 s longer than the playlist.

**Chat replay.** `download-chat <vod>` saves the chat of a finished stream, or of `--from` to `--to`, as JSON lines in
`<channel>-<date>-<title>-<VOD id>[-<from>_<to>]-chat.jsonl` (or `--out`): `id`, `offsetSec` (seconds into the VOD), `sentAt`,
`type`, `user` (`id`, `name`), `text` with each emote as its name, and `emotes` (`id`, `name`). A stopped run keeps
`<file>.part` and the same command goes on from there. Twitch: 1 hour with 6,529 messages took 13 s. Kick answers 5 s of chat
per request and lets an address send about one request per second (measured 2026-12-27), so 1 hour of Kick chat takes about
12 minutes, however quiet it was; other Kick commands on the same network slow it down. `--progress` works as for `download-vod`.

## Measure what happens in a video

`tools video readout` turns a video into readings: a value with its error, the rule that found it, what it was read
from and, where there is enough to compare with, its distance from the usual of the same person. A reading never says
what a value means. The lie meter puts a few of them together and says how little they tell.

```sh
tools video readout preflight ./talk.mp4                      # what can be measured, and what you must do first
tools video readout run ./talk.mp4 --speakers 1               # measure; a second run starts no pass again
tools video readout run ./talk.mp4 --words ./talk.json        # with a transcript that you already have
tools video readout show <id> --json                          # the same readings again
tools video readout open ./talk.mp4                           # the same in a window
```

Without `--speakers`, nothing is said about a speaker: the number is never guessed. A transcription is never started;
`preflight` prints the command that you can run yourself. A video over 20 minutes needs `--from` and `--to`.

GenesisTools.app reads the voice, the faces and the followed points (`--sense`, in its part `sensors`). With an app that
has no such part, `preflight` says so and the other detectors still work. To measure a jump or a fall, name the thing
(`readout follow`) and a length that you know beside it (`readout length`). Laughter comes from Apple's sound
classifier, which the scan of Clips uses too; a laugh is never counted as the pitch of a voice.

The pitch and the tilt of the head always name the farthest moment. `STANDS OUT` says whether it is further off than
chance explains. Measured on two public films: the middle pitch of a speaker came out at 120 Hz where the film's maker
had read 119, and two jumps on the Moon at 1.72 and 1.73 m/s2 (the Moon pulls with 1.62; the maker read 1.76 and 1.73).

| Command | What it does |
|---------|--------------|
| `readout preflight <video>` | What can be measured (yes, weak or no, with the reason) and the time it takes; saves nothing |
| `readout run <video or id>` | Runs the passes that are missing, then the detectors |
| `readout sense <video or id> --passes words,turns` | Runs only these passes |
| `readout show <id>`, `readout list` | The readings of one analysis; all analyses |
| `readout forget <id>` | Remove an analysis with its answers, report and film; the video stays. `tools rm restore` brings it back for an hour |
| `readout who <id> --speaker A --name <name>` | Who speaks: the number of people, a name, a face |
| `readout follow`, `readout length` | Save a point to follow and a length that you know |
| `readout baseline <id> --of speaker:A --from 10 --to 60` | Choose by hand what a subject is compared with |
| `readout note <id> --reading <reading> --text <text>` | A possible meaning, kept apart from the measurement |
| `readout clues [id or video] [--id pitch]` | Every clue: what research says with its sources, how it is read here, and the values of one analysis with their times |
| `readout exchanges <video or id> --speakers 2` | Each question beside its answer, with times and marks |
| `readout mark <video or id> --property replies --quote <words>` | A mark on words; refused when nobody said them. `--id <mark> --agreed` agrees with one |
| `readout fair <video or id>` | Whether a speaker's moments may be compared; `--speaker A --question same-topic --answer no --because <why>` answers one question; `--agree` takes over what a model answered |
| `readout meter <id>` | The lie meter of each moment: how far it leans, its range, what each clue adds, and which questions are open |
| `readout truth <id> --moment <moment> --says lie --source <where from>` | A moment whose truth you know from outside the video; without arguments, how often the meter was right |
| `readout look <video or id>` | A model picks moments to measure closely, marks words and answers fairness questions |
| `readout judge <id> [--to file.json]` | Writes one JSON file for any judging model: moments, values, clues, pictures, and empty fields to fill in |
| `readout report <file or id> [--as md,html]` | Checks the filled-in fields and makes the report, as Markdown and as one HTML page |
| `readout conclude <id>` | A model of your account fills in the same fields |
| `readout open [video or id]` | Opens the window: the video over its curves and moments, the lie meter of each moment, every clue, and the report |
| `readout serve` | The service behind the window, which starts it by itself; it ends after 10 minutes without a window or a measurement |
| `readout film <id>` | Writes an edit for the recorder: the video with its curves, and the chosen moments again with their values. `tools recorder edit <file>` opens it. A film that you changed is kept when a new one is made |
| `readout answers` | Films you in the browser: 24 short answers, 12 of them lies, to test the lie meter |
| `readout prove-meter [--sets own]` | Tests the lie meter on people whose lies are known, beside each clue alone and a guess from the recording alone |
| `readout prove [--sets larynx,voices]` | Runs each clue over material whose answer is known, and says how far off it was; exit code 1 when a clue got worse |

### The lie meter

50 says nothing. Over 50, such a moment is a little more frequent in lies than in truths over many people; under 50, a
little less. It is never the chance that somebody lies, and that sentence stands beside every meter. Code computes it,
and no model can set it. Only clues whose studies found a difference push it: the pitch, repeated words, "I do not
remember", and two marks on words (details that somebody could check, statements that do not fit) when a person set
them or agreed. Pauses, blinks and the pace of speech push nothing, because lies and truths do not differ in them. One
clue that stands far off gives about 57, with a range of 50 to 72.

- "I do not remember" counts only when nobody asked for it. In the first 15 words of an answer it is a reply, and the
  studies leave replies out.
- A moment that may not be compared says "cannot say". Open questions give a range without a point. Laughter in a tenth of
  the speech or more ends the comparison by itself, until you say that the sound is clean.
- It says how often chance alone makes the highest moment of a video stand that high.
- It says "not tested" until `readout truth` holds 40 lies and 40 truths of 10 people.

### How often it is right

Each clue shows how far off it was on material whose answer is known: in `readout clues`, in the window and in the report.
`readout prove` makes that table again. It uses made voices with known pauses, 250 invented sentences, drawn throws of a
ball, portraits that are turned by a known angle, people whose voice was recorded at the larynx too (PTDB-TUG), and
meetings with marked laughs (AMI). Each is shown clean and spoiled: with noise, over a telephone, small, dark, compressed.

```sh
tools video readout prove --fetch                            # all sets; real material is fetched once
tools video readout prove --sets larynx --worst 20           # one set, with its 20 worst mistakes
```

A run takes the whole Mac for about an hour, so it works only while nobody has used the Mac for 5 minutes. When somebody
comes back it stops with exit code 75. What the app read of a film is kept (`~/.genesis-tools/video/readout-passes`), so the
same command goes on from there, and after a change of a rule nothing is read again. `--now` runs it at once, with a low load.

Half of the real people are kept back: their rows are counted, and their mistakes are never listed, so no rule can be
fitted to them. This says how well a value is read. It says nothing about lies.

### Film answers whose truth is known

```sh
tools video readout answers                 # opens a page in your browser (--language cs: in Czech)
tools video readout answers --list
tools video readout answers --forget <id>   # deletes one recording with everything that was read of it
```

The page shows 24 cards, about 11 minutes. Above each question stands "truth" or "lie", so the answer needs no mark
afterwards. The questions come in pairs about the same kind of memory: one of each pair is answered with the truth and the
other with a lie, in different halves of the recording. The browser films with your camera and microphone, without its
own changes to the loudness. Film and answers lie in `~/.genesis-tools/video/readout-sets/own/<id>` and go nowhere else. A
page that is closed before the end keeps nothing. One person gives no hit rate: that needs ten.

### How often the lie meter is right

```sh
tools video readout prove-meter                 # every set that is on this Mac
tools video readout prove-meter --sets own      # only your own answers
```

It judges statements whose truth is known and says how often the meter stood on the right side, and how often a lie stood
above a truth. Chance is 50% for both. Beside the meter stand each clue alone, the meter without it, and what the recording
alone gives away: the length, the loudness, the place and the laughter. When one of these parts lies from truths as well as
the meter does, or when there are fewer than 40 lies, 40 truths and 10 people, the table says that it is no hit rate.

Your own answers work without a transcript, by the voice only. The command names the local transcription that adds the
words. Two sets are known: `own`, and `box-of-lies`, a research set that is never fetched for you.

### Let a model judge, and read the report

```sh
tools video readout judge <id> --to ./judge/readout.json      # the file, with a picture of each moment beside it
# give the file to any model; it fills in the fields under "judge"
tools video readout report ./judge/readout.json --to ./report # readout.md, and readout.html as one file
```

Each moment, each clue and the whole have the same empty fields: a description, its proofs by id, reasons against it, a
confidence, and what would settle it. The file says how to fill them in. `report` takes only these fields and reads
every value from the analysis again, so a changed value in the file changes nothing and is named. A field is refused,
with the reason, when it names no proof or nothing against itself, when a number in it stands in none of the rows that
it names, or when a word judges a person or names a feeling.

A mark and a judgement are no measurements: `show` prints them apart, each with its writer. `look` and `conclude`
are the only commands that use an AI account. They ask you first, take Claude subscription accounts only, and send
frames (`look`), the words and the values.

Each command takes `--json`. Agents have the same calls over MCP (`video_readout_*`) and in the REPL
(`video.readout_*`). An analysis is a folder under `~/.genesis-tools/video/measure/`.

## How it works

Where data lives:

- `~/.genesis-tools/video/evidence/<id>/`: `frames` generations (the default `--out`), each with `manifest.json`.
- `~/.genesis-tools/video/captures/`: HAR files from `--chrome-cdp`, mode 600, since they hold the browser's cookies
  and tokens. Nothing removes old captures or old generations; delete them with `tools rm` when you are done.
- Beside a stream output: `<out>.parts/` (segments and `state.json`, mode 600) and `<out>.part` (a recording
  download in progress).
- Beside a long VOD cut: `<file>.parts/`; beside a chat file: `<file>.part`; both only until the download is complete.
- In a clips `--out-dir`: `clips-manifest.json`, `clips-manifest.json.lock` while a run writes it, and a hidden
  `.video-part-XXXXXX/` folder while ffmpeg copies a clip or cuts a VOD.
- Beside an encode input: the hidden `.<name>.<ext>.<codec>-XXXXXX/` work folder while it runs, then
  `<name>.<codec>.<ext>`, or the original path with `--replace`.
- Beside a shrink input: the result as `<name>.<codec>.<ext>` (or the original path with `--replace`), and
  `<name>.compare.mp4` with `--compare`. The samples are in the system temp folder.

What it calls:

- `ffprobe` and `ffmpeg` for local inspection, conversion and clip downloads. Listing and manifest commands need neither. The encoders are `hevc_videotoolbox` (macOS only), `libx264`, `libx265` and
  `libsvtav1`; scores need the `libvmaf` filter (without it, SSIM only). Check what your ffmpeg has with
  `ffmpeg -encoders` and `ffmpeg -filters`.
- The `tools rm` trash for `--replace` originals and finished parts folders.
- Your Chromium browser over its DevTools debug port for `--chrome-cdp`.
- The CDN and, for StreamYard, the platform's public webinar API, with the headers from the HAR.
- For `kick`: Kick's public web API (`web.kick.com/api/v1`, `kick.com/api/v2`) and its clip and VOD CDN. For `twitch`:
  Twitch's GQL (`gql.twitch.tv`), its playback token route (`usher.ttvnw.net`) and its clip and VOD CDN. Listing
  (`list-clips`, `vods`, `manifest`) needs no ffmpeg. `channel` also asks the public APIs of StreamElements, Nightbot,
  Fossabot and TwitchTracker, or reads the channel's page on `youtube.com`.
- Nothing else goes over the network, and nothing costs money.

## For agents

- `probe` and `frames` print one JSON document. The `frames` manifest has `version`, `createdAt`, `id`, `source` (the probe fields plus
  `sha256`), `settings`, `frames` (`id`, `requestedUs`, `actualUs`, `sourceIndex`, `path`, `kept`, `differencePct`, `comparedToId`),
  `sheets` (`path`, `frameIds`, `firstUs`, `lastUs`, `columns`, `rows`, `tileWidth`, `tileHeight`, `scale`), `counts` and `manifestPath`.
- `encode --format json|jsonl` and `shrink --format json|jsonl` are made for parsing; `stream download --json` prints
  the result, and `--list --json` lists the sources without their headers.
- Exit codes: `encode` exits 0 even when rows are skipped or discarded, and 1 when any row failed. `shrink` exits 1
  when its result was not written ("The encode did not finish: <reason>") or when "No preset can encode this file on
  this machine". Other failures and usage errors exit 1; Ctrl-C exits 130. A stream or recording stopped with Ctrl-C
  keeps what it downloaded.
- Without a terminal, `shrink` needs `--yes` or `--preset` to encode, and `stream download` takes the best source
  (or exits 1 while that is a recording not made yet).
- `--replace` from an agent leaves a file the rm rules mark "ask" in place and keeps the result beside it.
- The `macos-control` skill uses `probe` and `frames` to review screen recordings:
  [video-review.md](../../plugins/genesis-tools/skills/macos-control/references/video-review.md) and
  [capturing-animations.md](../../plugins/genesis-tools/skills/macos-control/references/capturing-animations.md).

## Troubleshooting

- **"Cannot encode: this ffmpeg has no ... encoder".** Your ffmpeg build lacks that encoder. Install an ffmpeg that
  has it, or pick another `--codec` or `--preset`. `hevc` runs only on macOS.
- **A shrink table without VMAF ("no libvmaf").** This ffmpeg has no `libvmaf` filter, so the ranking uses SSIM in
  decibels.
- **"the size target leaves N kbit/s for the video, below 80".** The target is too small for the length. Pick a
  larger `--to` or `--target-size`.
- **"Video exceeds the 10-minute or 48-megapixel limit", "HDR evidence needs an explicit SDR conversion".** These are
  the `frames` limits. Export a shorter or an SDR copy first.
- **"is not a movie ffprobe can read (moov atom not found)".** The recording did not finish, so it has no index.
- **The stream API answers 401.** The HAR's player session (about a month) expired. Save a fresh HAR or use
  `--chrome-cdp`.
- **"No source is ready to download".** The best source is a recording that is not made yet. Wait with
  `--wait-recording`, or take a stream now with `--stream <id>`.
- **`--chrome-cdp` cannot connect.** The browser has no debug port. Run `tools chrome-devtools restart --browser
  brave --port 9222` (or your browser), then try again.
- **"Kick answered HTTP 429".** Kick's firewall blocked this address for longer than the 90 s the tool waits. Try again
  after a minute, and run fewer Kick commands at once.
- **"Kick has no VOD …" for an old link.** Kick gave its VODs new ids in December 2026. `kick vods <channel>` has the new URL.
- **Segments still fail after the retries.** Rerun the printed command to retry them, or stitch without them with
  `--stitch-only`.

## Related

- [tools recorder](../recorder/README.md): record the screen into a movie to review with `frames`.
- [tools chrome-devtools](../chrome-devtools/README.md): the browser debug port that `--chrome-cdp` needs.
- [tools har-analyzer](../har-analyzer/README.md): read a HAR file before you download from it.
- [tools rm](../rm/README.md): the trash behind `--replace` and the parts cleanup, and `tools rm restore`.
