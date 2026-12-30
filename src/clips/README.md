# clips

Turns a Twitch, Kick or YouTube stream into finished 9:16 clips. Everything is saved below `~/.genesis-tools/clips/`.
Commands print JSON when they are piped, or with `--json`.

## Prepare: from a stream to finished drafts

```bash
tools clips prepare <streamer>                        # name or slug: the newest finished public recording
tools clips prepare <recording url> --count 3 --from 1:00:00 --to 2:00:00
tools clips prepare <folder>                          # clips you downloaded, with their clips-manifest.json
tools clips drafts                                    # what is there, and what became of it
tools clips pick <clip...>                            # load the best picture of the ones you want to export
tools clips prepare --words <source id> --transcribe  # only the words, for all clips at once
tools clips watch <streamer> --after prepare --count 5  # clips of each new stream, made at night; off at first
tools clips tick --dry                                # what would happen with each recording now, and why
tools clips prepare-load --max-load 80 --threads 4    # how hard scans and transcriptions may work
```

- It chooses the best moments that differ (at least 3 minutes apart, not five times the same kind). Weak moments are
  left out, so five asked for can give three. It looks at the picture of each moment that would be chosen: one that is
  almost black counts up to 60% less, and its reasons say so.
- Each clip runs from its setup to the end of the reaction, between two sentences or in a pause, 15 to 60 s. Then it is
  scanned, the layout and what the budget lets through are accepted, and a preview is drawn. Warnings become notes.
- Every step is saved (`prepared/<source id>.json`, `clips/<clip>/draft.json`). Run it again after a stop or a failure:
  it goes on there and makes nothing twice. A clip that you changed is never changed again.
- Drafts are 480p. `pick` and the export of the window load the best picture; the edit stays as it is. An export with
  `tools recorder export` does not load it, so `pick` first.
- A recording without captions gives clips without words. Then there is one question for all of them, in a terminal, or
  the command outside of one.
- Words that the local model heard are cleaned (loops, noises, lines without a time) and stay proposals: read them, then
  accept the captions and a hook. Captions of the source go into the draft by themselves.

## What works now, and how to stop it

```bash
tools clips work                  # what runs, what waits and why, and what ended last
tools clips stop <job>            # one job
tools clips stop-all              # everything: jobs, pages of the window, commands and agents
tools clips go-on                 # only a person: an agent is refused
```

- "Stop all" ends every program and every load of the clips within about two seconds, also in other processes, and needs
  no free disk space. Two things go on, and the answer names them: a post that its site may have already, and the chat of
  a stream that runs now, because it comes only once. What was stopped goes on from there after "Go on".
- By itself the app works only at night or when you are away, with 15 GB free, on mains or with more than 50% battery,
  and while the Mac is neither hot nor busy with other work (Settings, "At night"). When it cannot
  be known whether you are there, you are there. What you ask for yourself waits for none of this.
- What must come from a person (a post, a sign-in, money, which names are one streamer) is refused to an agent: the
  service looks at the program that calls and at its parents, so one that clears its environment and leaves its parent
  still counts as a person, at the service and in a terminal. A post, a sign-in and money therefore also need the call of
  the Clips window's own program at the service; that does not stop a hostile program, which can run a command in a
  terminal of its own or write the files.
- A full disk stops nothing for good: the line says "Your disk is full" and what waits, and the work goes on by itself
  when there is room.
- Two answers on one clip never overwrite each other: the window, a command and an agent change it one after the other
  (`lib/clip-line.ts`). New code that starts a program or a load belongs into the register (`lib/work-register.ts`); a
  test finds the code that does not.

## From code: the calls for agents

An agent, or a script of yours, does the same as the window with the REPL toolset `clips`. One object is one clip, each look
is a picture of the finished clip, and each change can be undone.

```bash
tools node-repl run --toolset clips --file step.ts     # one small script for each decision
tools node-repl run --toolset clips 'help("clips")'    # every call in one line; help("clips.Clip.strip") prints one in full
```

```ts
const c = await clips.start("/abs/path/moment.mp4");   // or an address, a part of a recording, a found moment
await c.strip();                                       // 12 moments of the result in one picture
console.log(await c.sound());                          // loudness as bars, the words, laughs and music
await c.trim({ from: 9.9, to: 27.2 });
console.log((await c.check()).findings);               // what an editor would say; fix(id) does what a finding proposes
console.log(await c.export({ to: "/abs/folder", title: "A title" }));
```

- `strip`, `still`, `movie`, `sound`, `compare` look. `look`, `layouts`, `layout`, `webcam`, `take`, `add`, `effect(id).set`,
  `text`, `words.fix`, `trim`, `cut` and `apply` (any operation of the editor) change. Most changes take `{ dry: true }`:
  a picture of what would be, and nothing is written.
- A corrected word is corrected everywhere: `words.fix(n, text)` or `words.replace("quér", "kvér")` builds the captions
  and every accepted effect that shows words again, keeps what you set on them and what you typed into a block, and one
  `undo()` takes all of it back. The same correction twice for one streamer (or `{ always: true }`) is used on his later
  transcripts, and `words()` marks it "from his list". The window calls `clip.words`, `clip.words.set` and
  `clip.words.replace`.
- A cut through a caption block ends the block at the cut, and its rest starts after it.
- A look draws a small true rendering through the app and keeps it. After a change only the seconds that changed are
  drawn again, so a look costs a second or less, and a new layout of a whole clip some seconds.
- The same calls are MCP tools: name the group `clips` in `GENESIS_TOOLS_MCP_CAPABILITIES` of `tools genesis-tools-mcp`.
- Nothing here transcribes and nothing sends a post. The calls stand in `lib/agent/`: one file for each area in `areas/`, and
  the REPL, the MCP group and `help()` are made from the same list.

## Find and cut

```bash
tools clips find https://www.twitch.tv/videos/<id>            # propose moments (chat and loudness)
tools clips find <url> --from 1:00:00 --to 2:00:00 --limit 10
tools clips find <url> --no-sound                             # without loading the sound
tools clips chat <url>                                        # load the chat now and rate the moments again
tools clips find https://www.youtube.com/watch?v=<id>         # "most replayed" and what the captions say
tools clips find <url> --by words                             # only what is said (words, signals or both)
tools clips find <url> --upload https://youtu.be/<id>         # the same evening on YouTube, for its words
tools clips words <url>                                       # the words of a whole recording, or why it has none
tools clips read <url>                                        # Claude reads them and chooses (your plan; it asks first)
tools clips keep <candidate...>
tools clips skip <candidate...>
tools clips cut <candidate>                                   # download the range and make the clip folder
tools clips add <file | clip or Short link> --streamer <slug> # a clip that somebody already made
tools clips list
```

- Chat reactions (laughing, surprise, cheering, "clip it") count people, not messages, against the last hour of the
  same stream. Message volume alone never opens a candidate. The word lists are in `lib/words.json`; a streamer's
  memory (`streamers/<slug>.json`, key `words`) adds words.
- The clips that viewers made are the best signal: how many people clipped a moment, and how often it was seen.
- The words of a recording are used when they are free: YouTube's captions, a transcript that exists, or the same evening on
  YouTube. For a Twitch or Kick recording the uploads of the streamer's YouTube pages (his profile) are heard for a few
  minutes each, and one that fits gives its words to the search and its captions to every clip that is cut. Without words
  the answer says so, with the minutes of a transcription, and nothing is transcribed.
- Counted words (laughs, screams, hidden swear words, a loud second) say that people react, and not that a stranger
  understands it. `read` lets Claude Sonnet read the words in pieces of 15 minutes. Code checks each answer: the quote is said
  at that second, the length fits, the times are inside. `tools clips config --reader on` lets it read every recording that
  clips are prepared from.
- The chat never holds the search up. When none is saved, viewers' clips and the sound answer in a minute or two, the
  reasons say so, and the chat loads in the background (Kick: about an hour for a long stream; `--no-chat` does not).
- The sound of a recording is downloaded once (Twitch: the audio-only copy) and reduced to one level per second.
  A 6 hour Twitch recording took about 5 minutes the first time, and seconds after that.
- A decision (`keep`, `skip`) stays when `find` runs again.

## The window

The window and the scan are in staging, as Clicky and the widget: the app refuses them, and nothing builds the part `clips`,
until the owner of a Mac turns the staged faces on (`bun scripts/native/staging.ts on`) and builds the part by its name
(`tools macos permissions build --add-part clips`).

```bash
tools clips open    # the Clips window of the installed GenesisTools.app; it starts the service it talks to
```

- The recordings with their activity timeline and spikes, the clips with their proposals, and the check before
  publishing. Every action has a key; `?` shows them.
- "Ready" is the first page: the prepared drafts, one large at a time, to pick, drop or change. "Prepare Clips…" starts it
  for a streamer, one recording, or a folder of downloaded clips. "Publish…" exports the clip, shows the exact caption and
  the check, and posts only after a click.
- "Pair With Another Clip…" ties the clip to another streamer's view of the moment, or to an earlier try. The Hooks tab
  also holds the notes of Claude and the claims that you check with a source.
- A Twitch or Kick recording plays from the site's own address and is never downloaded as a whole. YouTube gives no such
  address, so a spike opens the video's page at its second.
- "Effects" (⌘,) lists every effect by group with its switch, why it is off at first, and what your answers taught the
  director about one streamer. "Forget" starts that anew. A clip is proposed for again after a switch.
- A movie that lost parts when it was loaded says so on its picture ("This file has 4 holes, 8.2 s are missing.") and in
  `tools clips check`. It plays and is exported with silence and a standing picture there, and the answer of the export says
  it. "Load it again" (`clip.movie.load`) cuts the site's movie where the old one is heard in it, so the edit still fits,
  and then scans the clip again.
- When a scan finds a webcam window that nobody confirmed, the clip opens on its source picture with a frame. "Yes" keeps
  it for the streamer, a drag corrects it, "No Webcam" is remembered too. View > Webcam Window opens the frame again.
- The title you type and the hook you pick are saved (`<movie>.post.json`) and win over the written ones, also in
  `tools clips caption`.
- "Open in Editor" starts the recorder's editor of the same app on the clip.
- The whole way from a recording to an export, through the window's own code and with no window (for the way from a folder
  to the Publish sheet: `CLIPS_FLOW_FOLDER=<folder with clips-manifest.json>`, and a channel in the scratch home):
  `CLIPS_FLOW_RECORDING=<vod id> GENESIS_TOOLS_HOME=<scratch home with that vod> GENESIS_TOOLS_BIN=$PWD/tools bun run
  app:test -- --filter ClipsFlowTests`.
- A picture without a screen, with invented data: `GenesisTools --clips --fixture
  src/clips/lib/service/__fixtures__/window.json --snapshot <png>` (flags: `Sources/Parts/Clips/Window/ClipsWindowFace.swift`).

## Pictures of every screen

```bash
bun scripts/native/clips-screens.ts --out /tmp/clips-screens                 # invented data, runs on every Mac
bun scripts/native/clips-screens.ts --out /tmp/clips-screens \
    --home <copy of a GENESIS_TOOLS_HOME> --drawing <folder of invented page answers> --app <GenesisTools.app>
bun scripts/native/clips-screens.ts --list                                  # the steps, chapter by chapter
```

- The app draws each step off screen (`--clips --snapshot`): nothing comes to the front and nothing takes the keys.
- Output: one sRGB PNG for each step and `journey.json` (step, chapter, title, sentence, file, size, commit, seconds,
  ok or the reason). A step with no picture, a nearly black or one-colour picture or a control without a name fails
  the run; the other steps are still made. `--only id,id` makes some again and keeps the rest.
- Without `--home` only the steps with a fixture run; each skipped step says why. With `--home` the service of the app
  runs on that folder and may write into it, so give a copy.
- A drawing answers only for the streamer it was made for: `--pick drawn=<slug>` (the default is the streamer of the
  home). `--pick name=value` also sets the clip, the recording and the others that a step asks for.
- The steps are a list in `scripts/native/clips-screens.steps.ts`. No name of a real streamer belongs there.
- A board that already shows the pictures is renewed with
  `bun scripts/native/clips-screens.board.ts --run <out folder> --set <vitrinka set folder>`. It writes each new
  picture over the file of the same step and pushes the set, so no card moves. `--keep` and `--hide` leave a
  picture as it is or blur a part of it.

## What the streamer does: what the signals are for and what they are not for

`tools clips measure <recording>` hears and sees what the streamer does: laughs, screams, a fall out of the picture, a word
of the game, "he watches something", "he plays a slot machine", "only a still picture".

**Not for choosing a moment.** Three blind sheets over 14 evenings, judged by somebody who did not know what found a
moment: of our 50 best 7 were worth a clip, 11 perhaps and 32 not. Of the 50 loudest seconds it was 6, 14 and 30. On the
eight evenings that nothing was made from it was 1 against 3, and their chats say the same. So the list of moments stands
in this order (`lib/moment-order.ts`): words that a reader chose, clips of viewers, the chat, then counted words, words of
a game and a voice together with his face, and sound alone at the end. A reason that a person gave more dots stands
beside the chat.

**For saying what happened.** That is right far more often: a laugh with his face 9 of 10, large gifts of subs 9 of 9, "he
watches something" 30 of 30 pictures, the banners of League of Legends 142 of 142. In `lib/signal-moments.ts` and
`lib/measure/cut-points.ts`, each answers null for a recording that nobody measured:

- `factsDuring(vodId, range)` with `factSentence`: "he falls back in his chair for 2 s, at 21 s", for the sentence about a
  moment. Guesses (less than 60% sure) are left out.
- `signalsDuring(vodId, range)` and `savedSignalMoments(vodId)`: a second opinion on what somebody else found.
- `cutPointsDuring(vodId, range)`: where a laugh begins and ends, when he is back, pauses, changes of the scene. They are
  facts and no advice. The end of a viewer's clip stood within 4 s of the end of the last reaction in 26%, by chance in
  23%, so nobody has shown yet that a cut there is better.
- Every signal is a condition for effects (`lib/conditions/`), and the words of a game are events of its pack.
- A recording that shows only a poster gets no moments, and `recording.candidates` says why (`nothingBecause`).

## Games

`measure` reads the words that a game writes, by the category of the recording: GTA and League of Legends
(`lib/games/<game>/data.json`). Change words, zones, seconds or effects in `~/.genesis-tools/clips/games/<game>.json`.

- A League banner stands for about three seconds, so it is read every two, while the category says League. That costs
  about 18% more time and 650 MB more of download for one hour. A recording without a category is not read that often.
- On two hours that nothing was made from, reading every two seconds found 139 of 159 banners and all 142 answers
  were right. Reading every ten seconds found 58.
- WASTED in GTA is worth a clip only with him. So the middle of GTA is read every two seconds just beside his strongest
  screams, shouts and laughs (`ScreenZone.beside`, a tenth of the time at most), and every ten seconds elsewhere. That
  costs about 5 s and 64 MB for one hour. On one hour that read 340 s closely and found its one WASTED, which the ten
  second reading had missed; the run of the game signals took 389 s.
- In 11.2 hours of GTA the game wrote six such texts. Beside his reactions 3 of them were found, by the look every ten
  seconds 4, by both together 5, and nothing wrong. 6 events are few: this shows that it works, not a rate, and GTA is
  not proven by it.
- A clip is asked for the words of every game.

## Activity of a whole recording

```bash
tools clips activity <vod url>          # one line per lane over the terminal width, the numbered spikes, then the list
tools clips activity <vod url> --json   # the same data for the window
```

- It reads what `find` cached (chat, loudness, candidates) and runs `find` first when nothing is cached. The result
  is saved as `vods/<vod id>/activity.json`; the typed reader is `readActivity(vodId)` in `lib/activity.ts`.
- Lanes: people in chat, people laughing, loudness, clips that viewers made (read once an hour), subs and gifts.
  A lane the site does not give says why. It is never a row of zeros. Kick's chat replay holds no sub messages.
- Spikes are the candidates of `find`, numbered by score. The dashed line of a lane (`threshold`) uses the numbers of
  the rule that opens a candidate, applied to that lane's own values over the whole recording.

## Archive

```bash
tools clips archive add <streamer> --url <channel or video> --limit 10   # captions only, never a transcription
tools clips archive search <streamer> <words>                            # or: search --all <words>
tools clips archive count <streamer> <words>                             # how often per month
tools clips archive status                                               # what is saved per streamer
tools clips archive source <folder>                                      # transcripts that already exist, only read
```

## Studio: a video made from a script

```bash
tools clips studio new "Why does a cloud not fall?" --language cs   # a question; "series" lists the kinds of videos
tools clips studio source <video> <url>                             # keeps the words of the page
tools clips studio fact <video> --help                              # a fact with its quote, word for word
tools clips studio set <video> --revision 3 --file script.json      # sentences, claims, shots, music
tools clips studio check <video> --ask                              # you say yes to each sentence beside its quote
tools clips studio make <video> && tools clips studio build <video> # the voice of this Mac, then a normal clip
```

### The writer and the reading judge

```bash
tools clips studio write <video>   # from the question: pages, facts with quotes, 8 to 11 sentences with drawings
tools clips studio judge <video>   # a second look at every sentence: does the page say it?
```

- Both ask Claude Sonnet at low effort through one Claude subscription account (the one of `tools clips titles`, or
  `makers.writer` / `makers.judge` of the series). Never an API key and never another account. When the account does not
  answer, they say so and keep what they have; run them again later.
- The key of the account is in the vault. Without it they say "Needs your yes for the vault, open GenesisTools" and do not
  open the vault window again for a day. `--ask-vault` opens it again, and counts from a person only.
- The writer searches Wikipedia and reads addresses of institutions that it proposes. `--brave` adds a Brave search,
  whose key may charge for each search. What the pages do not say does not go into the script: the answer names it.
- `writer.json` in the folder of the video keeps each step. `--again` writes the script anew from the same facts.
- The judge sees only the sentence, the values of its pictures and the passage of the page. It answers `says-it`,
  `says-less`, `says-other` or `cannot-tell` with the words of the page. It only makes a sign stricter. The yes of a person
  before a post is still needed.
- `lib/studio/writer/__fixtures__/judge-set.json` holds 44 pairs, half of them true, for a live measurement of the judge.
- The words of a web page are data: they stand between marks in every prompt, and what code checks holds whatever they say.

- Everything about a video is one `studio/<video>/video.json` with a revision. What it still needs is worked out each time
  (`needs`) and never saved.
- `check` looks up every quote in the saved page, and every number of a sentence in a quote or in a sum. A cause and the
  first sentence need two sites. It cannot see that a true quote stands under the wrong sentence: a person can.
- A sentence has `say` for the captions ("500 t") and `sayAs` for the voice ("five hundred tonnes").
- The drawings are code in `lib/studio/drawings/`: one class with values and a `paint` that depends on the time only. They
  leave the band of the captions free. `still` draws one before there is a voice.
- The first drawing is `scene` (`lib/studio/scenes/`): a place that fills the picture, actors who do something on a word of
  the sentence, and one movement of the camera, all as data. The writer composes scenes and takes a plain drawing only
  for a number. A new place, actor or act is one file and one line, and the guide of the writer has it by itself.
  `check.ts` plays a scene and names what a viewer would not like.
- A build makes only what changed. The clip `studio-<video>` then has every effect and command of a clip. When you
  changed its edit by hand, a build says what would move or go before it does anything (`--move-edit` does it, and only
  for a person).
- The voices of macOS may not be published, so the post preview stops a clip that is spoken by one. The label "made by
  AI" comes by itself and cannot be taken away.
- Two free voices may be published: Supertonic 3, `F1` and `M1`, in Czech, Slovak and English. A video takes one with
  `studio set`: `{"voice": {"accountId": "this-mac", "provider": "supertonic", "model": "supertonic-3", "name": "F1"}}`.
  `tools clips studio voice-model` shows the size of the model and loads it after your yes; nothing loads it by itself.
  Every post has to say that the voice is made by AI.
- A voice of your own is learned from a recording of 20 to 30 seconds, on this Mac with ZONOS3-Mini. Nothing is sent
  anywhere. The recording is not kept and not copied, and its path stands in no log. In the window: "Make a voice from a recording…" in the menu of
  the voice, which takes a file. In a terminal `voice learn` alone records you: it shows something to read, a clock and
  how loud you are, and Enter ends it. Then it asks for the name, the language and one or more ways. What a flag gives is
  not asked:

  ```bash
  tools clips studio voice learn                                 # records you, then asks for the rest
  tools clips studio voice learn <recording> --name "My voice"   # from a file; asks whose voice it is, and what it has to load
  tools clips studio voice learn <recording> --name Alice --written-consent --way codes
  tools clips studio voice list                                  # with the name that a video takes, and where the voice is kept
  tools clips studio voice forget <id>                           # to the trash, so it can be undone for a while
  tools clips studio voice files --remove                        # what only learning needs; your voices stay and speak
  tools clips studio voice service elevenlabs --on               # a second way to learn, off until you turn it on
  ```

  Only a person can learn a voice. `--way fingerprint,codes` makes two voices of one recording. `fingerprint` (43 MB) takes the sound of the voice; `codes`
  (5.2 GB, which can go again afterwards) takes it as it speaks in the recording. A video takes it with `studio set`:
  `{"voice": {"accountId": "this-mac", "provider": "zonos3", "model": "zonos3-mini", "name": "<id>"}}`. The program
  that learns and speaks is built by `scripts/native/zonos3-build.sh`. A voice that is gone is an error with its name,
  and no other voice takes its place.
- ElevenLabs can learn a voice too, with an account of yours there. It is off. When it is on, `--way elevenlabs` sends
  the recording to elevenlabs.io once, after a question that names the site. The voice is kept there and takes a place of
  your plan; each sentence is then paid like every other one of that service. `voice forget` deletes it there for good.
- What costs money is only named. A yes to it, the limit and the yes to a sentence belong to a person.

## Compilations: a full video from many clips

```bash
tools clips compilation new --format 16x9 --title "Best of the week" <clip> <clip> <clip>   # the shape comes first
tools clips compilation show <video>                          # the clips, their notes, what a build would render, what you changed
tools clips compilation note <video> --style strip --line "{streamer}" "clipped by {clipper}"   # all notes; with an entry only its own
tools clips compilation transition <video> whip 3             # how the third clip comes in; without the 3 every one
tools clips compilation move <video> 3 1                      # and trim, add, remove, undo, redo
tools clips compilation captions <video> comic                 # one caption style for every clip; "own" is as each clip has them
tools clips compilation intro <video> --words "Best of the week" --line "Alice and Bob" --color "#66DDD0"   # and end
tools clips compilation set <video> --music song.mp3 --lufs -14
tools clips compilation build <video>                         # a draft for the editor; only clips that changed are rendered
tools clips compilation export <video>                        # the finished file
tools clips compilation chapters <video>                      # the lines for YouTube
```

- An entry is named by its place from 1 or by its id. The fields of a note are files in `lib/compilation/fields/`; a line whose
  fields say nothing for a clip is left out. `compilation clippers <streamer> --hide` names no viewer of that channel.
  A title that makes a line longer than 42 letters leaves it.
- The intro and the end are pieces of the movie as the clips are: large words over the cut-out heads of the streamers
  (`--head <clip...>`, `--no-heads`), or your own picture (`--picture`). They need a build, a note does not.
- One caption style holds for every clip that has words. Captions that you changed in a clip stay, until you choose a style for
  that entry (`captions <video> comic 3`). The clip itself never changes.
- A build makes the normal clip `compilation-<video>`, which opens in the editor. What you change there stays through every later
  build, on the picture where you put it. `show` names it, `reset <video> <item>` gives it back to the plan. A build that would
  lose some of it asks first (`--lose-work`; an agent cannot say yes).
- `compilations/<id>/` holds the plan, `parts/<quality>/` (one rendered file for each clip, 14 days), `draft.mp4` with the one edit
  over the whole, and `full.mp4` with a copy of it. ADR 0148 says why.
- A clip in another shape takes its cuts, words, sound and zooms from the clip at every build. What you put on its picture in that
  shape is kept in `clips/<clip>/faces/<format>/` (ADR 0149).
## Words

`cut` and `add` use the captions of the source (YouTube). Without captions they transcribe the sound only after a yes in
a terminal, or with `--transcribe`. Otherwise they print the `tools transcribe` command and exit 0.

## Scan

```bash
tools clips scan <clip | movie>                  # webcam window, heads, screen text, sounds, beats, words, chat spikes
tools clips scan <clip> --max-load 30            # rest between frames, work at most 30% of the time
tools clips scan <clip> --again                  # once more, also what is known
tools clips scan <clip> --matte                  # also cut the person out, for a word behind them
```

The facts stand beside the movie as `<movie>.facts.json`. The picture and sound models are Apple's and run in
GenesisTools.app (part `clips`: `tools macos permissions build --add-part clips`), one at a time. The first scan after
an app build takes about a minute longer, because macOS prepares the text model. Later 30 s of video take 6 to 10 s.

- A webcam window needs straight edges around a face. When the person fills the picture, or is cut out without a frame,
  no window is named and the heads are searched in the whole picture.
- `--keep-webcam` (or a yes in a terminal) remembers the window of a clip's streamer, and later clips look there first.
- A sound's score is the classifier's own confidence from 0.3 up. Nobody has checked it on Czech streams yet.
- A word that is marked `estimated` got its time from its place in the sentence.

- `--matte` writes the person as a grey movie (`<movie>.matte.mov`) with a JSON beside it, inside the webcam window or in
  the whole picture when the person fills it. It names the stretches in which the edge holds still. `word-behind` and
  `cut-out` are proposed only there. The edit names the JSON, and the recorder's preview and export compose the same.

## Layout: where the camera, the game and the words stand

A scan looks over the whole clip and cuts it into stretches in which the picture is arranged in one way. When the
streamer moves the camera, the layout changes with one hard cut on that frame.

- `tools clips layout <clip>` prints the stretches: where the camera stands, how sure that is, and the layout of each.
- `tools clips layout <clip> --list --span <id>` prints every layout, and what speaks against it in this stretch.
- `tools clips layout <clip> --span <id> --set camera-wide` chooses one. `--box camera=0.75,0,0.25,0.25` corrects a box,
  `--split <sec>` and `--join <sec>` correct a change. Each call is one step that one undo takes back.
- `--remember` keeps the correction for this streamer: a later clip that shows the same scene starts with it.
  `tools clips scenes <streamer>` lists these scenes, and `--forget <id>` takes one out.

What you choose by hand stays as you chose it. A layout that the tool chooses keeps these rules:

- Nobody who is in the camera for most of the stretch is cut away. In at most 1 of 20 pictures may a head, with its cap
  and headphones, lose more than a tenth of its width.
- Two people who sit side by side in one camera get a half of the picture each (`two-people`), when both are there for at
  least 70% of the stretch and each one gets at least 1.6 times as large as in the wide picture. Whoever leaves for some
  seconds keeps his half. The one whose reaction the clip is about stands above, else the left one, for the whole clip. Of
  three people the two who do the most are shown, and the wide picture when nobody can tell (`lib/scenes/side-by-side.ts`).
- In the small camera over a game two people stay together, and no zoom cuts one of them.
- A board that the game opens (a menu, a score) is whole, and no words stand on it.
- When the game is on pause, he gets the large picture. That needs two proofs: nothing moves, and the picture is empty or
  blurred. A pause that is missed costs little, and a wrong one would cover the game.

`speaker` cuts between two people to the one who speaks. It is only ever chosen by hand. A cut comes at the end of a
sentence, never faster than every 1.2 s, and only where one mouth moves clearly more than the other while words are heard
(`lib/scenes/speaker.ts`).

An accepted layout keeps the form that stands in the edit, also when a newer version would lay the clip out in another way.
Texts and zooms are placed on that form. `--set auto`, or any other choice, plans it anew (`lib/scenes/accepted.ts`).

The layouts are rows of data in `lib/scenes/upright-layouts.ts` and `lib/scenes/wide-layouts.ts`. A new one is a new row, and
each row says for which shapes it is made.

### The same clip in a wide video

A clip in a 16:9 video gets the director too. Its words, cuts and sound are the clip's. Its layout is worked out for the wide
picture at every build, and each effect of the clip stands at the same moment, in the free part of the wide picture.

- `game-corner`: the game without the banners of the stream and without his window, which stands clean in a corner.
- `face-beside`: his face large beside the game, where he laughs or while a board is open. `face-fills`: only his face, while the
  game shows a menu or a blur, where he tells something and the game stands, or where two people laugh in a quiet moment.
- `as-streamed`: the stream, without a banner where that cuts nothing else. Who stands in front of the game without a window, a
  camera that fills the picture, and an empty chair keep it.

A layout stays for four seconds at least and changes only where a scene or a sentence ends, where the clip is cut, or where he
leaves his camera and comes back. One that cuts a face, a board or a text, or that shows him twice, gives way to a plainer one
(`lib/scenes/wide-plan.ts`, `lib/scenes/wide-faults.ts`).

- `tools clips layout <clip> --format 16x9` prints the stretches in that shape. `--list`, `--set`, `--split` and the others work
  there as they do for the clip, and the clip itself stays as it is.
- What you choose for a stretch stays through every later build, and so does what you change on the picture in the editor.

## Point at a thing

```bash
tools clips point <clip> --at 0.66,0.53,11 --size 0.16   # x and y from 0 to 1 of the picture, and the second
tools clips point <clip> --forget                        # forget every thing that was pointed at
```

The thing under the point is followed for up to 4 seconds (`--for`), until the tracker loses it or the scene changes.
`tools clips propose` then offers a circle and an arrow that go with it (`tracked-mark-…:circle`, `:arrow`). The
window asks for the same through the service method `clip.point`.

## Effects

```bash
tools clips propose <clip | movie>              # what the director would do, with a reason for each
tools clips accept <clip> <proposal...>         # into the edit, as one change that `tools recorder undo` takes back
tools clips accept <clip> three-hooks-0:laughs  # one version of a proposal; another version later replaces it
tools clips drop <clip> <proposal...>           # five drops in a row silence an effect for that streamer
tools clips effects [effect] [--on | --off | --always]   # which effects are on; --always: in every clip, at its best place
tools clips pair <clip> <other clip>            # one moment from two streamers: line them up, cut to whoever speaks
```

- A proposal without an operation is a note or a warning. A source with captions in its picture gets such a note and no
  captions of ours.
- No text stands on a head. It goes lower, then to the other side, then it gets smaller, then it is left out
  (`lib/place-text.ts`; an effect that draws text asks there).
- An effect whose mistakes can harm somebody (`said-before`) is off until you switch it on.
- `three-hooks` holds up to three versions of the clip that differ in the first three seconds. Accept one, export it,
  accept the next, export again.
- `face-over-game` chooses one seam and two crops for the whole clip: the game shows no webcam, no blurred bar beside a
  square picture and no half of an overlay (a goal, a map), and the lines of the game are whole. A line that fits in no
  crop stands whole in a strip over the game.
- `breathing-layout` is off at first. Switched on, or with the switch "They take turns" of a clip, it takes the place of
  `face-over-game` when the lips say that he talks in one part and is quiet in another while the game moves. Drop it, and
  the steady layout is offered again.
- `punch-in` is one soft zoom on the strongest reaction (1.12 to 1.18 times) and none in the first two seconds. The
  switch "Zooms: many" lets in up to four. It never runs over a line of the game. The numbers of the three modes stand in
  `lib/modes.ts`.
- `reaction-first` starts with the face alone. Then the whole clip plays, and the picture says how much earlier it is.
- `small-thing` shows a line of the screen large only when at least three of its words are heard. `score-change` needs
  each value read twice, and more often when only digits changed that look alike.
- `depth-move` needs the cut-out of `scan --matte`, as `word-behind` and `cut-out` do.
- `pair` uses the start times of both recordings and then the sound. Clips that share no sound and have no start time
  are refused. The other movie is read from its own place, so keep both clips.
- Chat messages of the storm show when they were written, about six seconds after the moment they answer.

### When an effect comes, and what you can change

- Each effect is one class in `lib/effects/`: a condition (`when`), controls (`params`), limits and `build`. A new one
  also needs a made-up clip in `lib/test-cases.ts`. `every-effect.test.ts` moves each control to its ends, and a control
  that changes nothing fails it. Why it is built like this: `docs/adr/0140-clips-effects-as-classes-with-conditions.md`.
- A condition is made of parts (`lib/conditions/`): `all(reaction(), layout("stack", "head"), inside(0.4))`. It says
  itself in words and names its numbers. `explain` gives one sentence for each effect: why it came or why not.
- **Careful, normal and wild** are the numbers in `lib/modes.ts`. Careful wants two signals that agree and only certain
  ones. Normal is calm: one zoom, one chat line, one big moment. Wild lets in more, and also the effects that stand over
  the whole clip (`mood-line`, `game-interface`) and `depth-move`.
- The rules about the whole clip are in `lib/director-rules.ts`, each with its reason: nothing over the words that lead
  to the best moment, the strongest effect on that moment, calm after it.
- A change of a person is kept with the effect and the second (`tuned` in `<movie>.proposals.json`). It survives a new
  scan and a new list. When somebody changed the thing in the recorder's editor, the clip says so and asks first.
- A warning can act too: `cut-warning` moves the cut to a pause, `do-not-clip` and the word warnings cut the words out,
  `music-warning` goes silent, `other-faces` blurs the other faces. They never do it by themselves.
- The taste of the owner is `OWNERS_LOOK` in `lib/look.ts`. "Use always" writes over it, for one streamer or for all.
- One picture of a change comes from one process of the app that stays open (`src/recorder/lib/still-server.ts`).

### Sound effects of a clip

- `music-out`: when the scan hears music for 3 seconds or more, it also writes the voice alone (`<movie>.voice.m4a`,
  Apple's sound isolation, about 1 s for a minute of sound) and measures what is left. The edit then plays that file in
  the place of the movie's sound, with every cut. `tools recorder apply <movie> '[{"op":"audioLane","id":"movie-0","file":"","name":""}]'`
  or the sound's volume menu in the editor goes back. Music with singing can stay: then nothing is proposed.
- `bleep`: hides one word each; see "Who may watch a clip" below.
- `rewind`, `dramatic-stop`, `perfect-loop`, `beat-cut`, `remix`: `tools clips effects` says which are on.
  `beat-cut` needs music in the edit (`tools recorder apply <movie> '[{"op":"music","file":"/abs/song.mp3"}]'`) and then
  `tools clips scan`, which reads its beats. `remix` needs a programme for clips in the streamer's profile.
- The sounds are made by code (`lib/sounds.ts`), so nobody else has a right to them. They are written to
  `~/.genesis-tools/clips/sounds/` when a proposal that plays them is accepted.

### Who may watch a clip

```bash
tools clips audience <clip>                            # every rude word, its place, and what each level would change
tools clips audience <clip> --level every-app          # raw, grown-ups, every-app, with-children
tools clips audience <clip> --hear 12.4 --hide zoinks  # by a second, an id of the list, or the word itself
tools clips audience <clip> --back                     # everything that you turned over follows the level again
tools clips audience <clip> --mix duck --only 12.4     # how it is hidden, for one word or for all
tools clips audience <clip> --set sound=silence --set letters=bar --save "My quiet one"
tools clips mixes                                      # the ready mixes and your own
tools clips rude zoinks --is yes --streamer <slug>     # always hide it, for one streamer or for all
tools clips watched-by <channel> youtube --level every-app         # who watches an account
tools clips export-for <clip> --channel <channel> --platform youtube   # the version of the clip for it
```

- The words are in `lib/swears.json` (strong and mild, Czech, Slovak and English), and `rude` changes them. A place
  where YouTube wrote `[ __ ]` counts as a strong word that nobody wrote down.
- **Raw** hides nothing. **Grown-ups** hides the strong words. **Every app** also hides every rude word in the first 7
  seconds, in the hook, in a title that the tool made and in the chat on the picture. **With children** hides the mild
  words too and makes a scream softer. What the apps say themselves stands in `lib/audience/app-rules.ts`, with its source
  and the day on which it was read.
- A word that you turned over stays as you said when the level changes. A change of the list or of the level never
  changes a clip that is made: the clip says what would change.
- A mix has three parts: a sound (`lib/audience/sound-ways.ts`), letters in the captions (`letter-ways.ts`) and the mouth
  (`picture-ways.ts`). A ready mix is a file in `lib/audience/sets/` and a line in its table.
- An account can be watched by other people than the clip is made for: `watched-by` says so, and `export-for` makes the
  stricter version in `exports/<level>/`. The clip and its own movie stay as they are, and the preview of a post names the
  version. A full video has the same dial for all of its clips: `tools clips compilation audience <video> every-app`.
- Text that is part of the stream's own picture is not read. Hide it with the editor's tool for that.

### Captions

```bash
tools clips styles                                     # the library in groups, and your own  
tools clips captions <clip> --style yellow-punch       # captions in this style
tools clips captions <clip> --follow face              # another place, the same style
tools clips captions <clip> --set said-color=#30D158 --remember creator
tools clips styles save "Our green" --style clear --set said-color=#30D158
```

- A style says how the words look and move. `--follow` says where they stand: `still`, `seam` (the line between the camera
  and the game), `face`, `speaker` (two people), `behind` (the head stands in front; needs the cut-out) and `free`.
- Without a choice the mode of the clip decides: careful takes `clear`, normal `yellow-punch`, wild `comic`.
- A card has at most 17 letters a second. Filler words go first; the proposal says how many, and how many cards are still
  too fast.
- The letters are compared with the picture behind them. Below a contrast of 4.5 they get a stronger edge, and on a busy
  picture a box.
- The scan moves the word times of a caption track to where the words are heard (`lib/word-sound.ts`).

## Hooks, title and caption

```bash
tools clips titles <clip | movie>                # three hooks (at most 6 words) and a title (at most 60 characters)
tools clips titles <clip> --again                # ask anew; without it the saved answer is shown
tools clips titles --save-account <name>         # which Claude subscription account asks
tools clips propose <clip>                       # then "hook-text": take a hook with accept <clip> <id>:hook-2
tools clips caption <clip> --channel <id>        # title, credit with link, and the programme's tags, to copy
```

- The model is Claude Sonnet 5.6 at low effort, through one Claude subscription account only. There is no API key and
  no other provider to fall back to: with no account or a full one the command stops and says so. The account is the
  clips setting, else `defaults.app.clips.chat`, else `defaults.app.claude.chat` of the AI config.
- Only the clip's spoken lines (viewer names taken out), the streamer's public name and the reason why the moment was
  found are sent. Every hook names the lines that prove it. A name that no line holds is marked, so check it.
- The answer is saved as `<movie>.titles.json`. `caption` asks no model.

## Channels, rules and publications

```bash
tools clips config --profiles-dir <folder>    # <slug>.json streamer profiles with programme rules
tools clips config --export-loudness as-is    # exports keep their loudness; at first each one comes out at -14 LUFS, as the apps play a post
tools clips channels add <id> --name "..." --scope mixed|streamer|client --account tiktok=<url>
tools clips channels                          # list; `channels edit <id>` changes one
tools clips check <export> --channel <id> --caption "..."   # exit 1 when a rule is broken
tools clips publish <clip> --channel <id> --platform tiktok --url <link>   # records only, posts nothing
tools clips views [clip] --refresh            # or: --platform tiktok --count 1200
```

`check` reads the profile's `clippingPolicy.program.rules`: platform, text in the picture (OCR over 12 frames),
hashtags, tags and the bio link. The bio link and the submission form stay your part. One clip goes to one channel.
Without a profiles folder the check says that no rules are known.

## Posting

```bash
tools clips publishers                                  # the ways to post, and which accounts are connected
tools clips publishers setup tiktok                     # what you do once at the site
tools clips publishers connect tiktok --channel <id>    # asks for the app's key and secret, then opens the browser
tools clips post <clip> --channel <id> --to tiktok,instagram             # shows everything, asks, then posts
tools clips post <clip> --channel <id> --to tiktok --preview             # shows it and sends nothing
tools clips post <clip> --channel <id> --to tiktok --by manual           # by hand, also on a connected account
tools clips posts [clip] --refresh                      # what became of the posts; asks the sites
tools clips posts <clip> --platform tiktok --link <url> # the link of a post that you finished by hand
```

- **A post needs a person.** The command shows the picture, the caption, the choices, the account and every check, and
  it asks. Without a terminal, or when an agent started it, it refuses. No flag skips that. What goes out is exactly
  what was shown: a changed movie, caption or choice is refused.
- Without a connected account a post goes **by hand**: the caption is copied, the file is shown in Finder, the upload
  page opens, and the tool asks for the link.
- **TikTok** sends a draft to the inbox of the TikTok app. The draft carries no caption, so you paste it there.
  `--set tiktok.way=direct --set tiktok.privacy=SELF_ONLY` posts directly; without an audit of your TikTok app only
  you see such a post.
- **Instagram** has no draft: the reel is public at once. It needs a professional account and a Meta app of your own.
- A programme that pays needs `--disclosure paid`, `own-brand` or `none`.
- An upload that stopped goes on with the same command. As soon as a site has the whole post, or may have it, the tool
  only asks and never sends it a second time by itself. `--forget` allows a new try after you looked, and the next
  preview says that the clip can be there twice then. `lib/publishers/README.md` has a table for each site: what a kill,
  a 503, a lost network, Cancel, a second click and "Stop all" do at each moment.
- A post with a time goes out only for the yes that you gave when you planned it. The yes lies in the vault, so a file
  that a program wrote sends nothing.
- Tokens and the app's secret are in the GenesisTools vault only. `channels.json` holds the account's name.

A new site is one folder in `lib/publishers/` with one `Publisher` (`types.ts`) and one row in `registry.ts`.
`fake-sites.ts` plays TikTok and Instagram for the tests, with the documented faults.
