# Architecture decisions

These records describe decisions from 2026-11-18. Accepted records document the agreed design. Proposed records
retain the outstanding choice or evidence condition. A superseded record links to its replacement.

## Meetings architecture

Plan `.claude/plans/2026-11-18-MeetingsArchitecture.md`.

| Number | Decision | Status | Date | Source |
| --- | --- | --- | --- | --- |
| 0001 | [Give term proposals their own module](0001-term-proposals.md) | Accepted | 2026-11-18 | P1A |
| 0002 | [Share the type of a proposed item](0002-new-item-type.md) | Accepted | 2026-11-18 | P1A |
| 0003 | [Move channel evidence rules behind one interface](0003-speaker-evidence.md) | Accepted | 2026-11-18 | P2A |
| 0004 | [Expose the speaker finding for each line](0004-per-line-speaker-evidence.md) | Accepted | 2026-11-18 | P3A |
| 0005 | [Evaluate voice seeds before departures and suggestions after them](0005-evidence-before-and-after-departure.md) | Accepted | 2026-11-18 | P3A |
| 0006 | [Separate question construction from answering](0006-question-answers.md) | Accepted | 2026-11-18 | P4A |
| 0007 | [Keep suggestion order visible in the pipeline](0007-suggestion-order.md) | Accepted | 2026-11-18 | Planner decisions |
| 0008 | [Stage module moves with temporary re-exports](0008-temporary-reexports.md) | Accepted | 2026-11-18 | P1A–P5A |
| 0009 | [Retire eligibility helpers after checking their callers](0009-retire-eligibility-helpers.md) | Accepted | 2026-11-18 | P5A |
| 0010 | [Choose when R3 takes ownership of speaker evidence](0010-when-to-move-evidence.md) | Accepted | 2026-11-18 | D1 / M28 |
| 0011 | [Choose whether to split the Meetings service contract](0011-service-contract-families.md) | Accepted | 2026-11-18 | D2 / M29 |
| 0012 | [Choose when to plan proof grades for speaker rules](0012-proof-grades.md) | Accepted | 2026-11-18 | D3 / M30 |

## Room and call presence

Plan `.claude/plans/2026-11-18-MeetingsRoomAndCallPresence.md`.

| Number | Decision | Status | Date | Source |
| --- | --- | --- | --- | --- |
| 0013 | [Track physical seats independently of call membership](0013-seat-timeline.md) | Accepted | 2026-11-18 | J1 / R1 |
| 0014 | [Ask one module who could have spoken a line](0014-speaker-eligibility.md) | Accepted | 2026-11-18 | J2 / R2–R3 |
| 0015 | [Use explicit mute counts as a seat editor hint](0015-mute-seat-hint.md) | Accepted | 2026-11-18 | J3 / R2 |
| 0016 | [Promote echo pairing on the evidence of one recording](0016-echo-pairing-promotion.md) | Superseded | 2026-11-18 | J4 / original t2 · `h_hxt7a56g:t2` |
| 0017 | [Require evidence across reference meetings before pairing echoes](0017-echo-pairing-evidence.md) | Accepted | 2026-11-18 | J4 / current t2 · `h_hxt7a56g:t2` |
| 0018 | [Infer a seat only from independent positive voice matches](0018-voice-seat-hints.md) | Accepted | 2026-11-18 | J5 / R4 |
| 0019 | [Rank shared-microphone speakers by positive evidence](0019-shared-mic-questions.md) | Accepted | 2026-11-18 | J6 / R3–R4 |
| 0020 | [Ask the owner to identify shared room devices](0020-shared-device-accounts.md) | Proposed | 2026-11-18 | J7 / current t3 · `h_hxt7a56g:t3` |
| 0021 | [Keep elimination review-only at every apply threshold](0021-elimination-review.md) | Accepted | 2026-11-18 | J8 / R3 |
| 0022 | [Plan all suggestion changes and apply them once](0022-suggestion-change-set.md) | Accepted | 2026-11-18 | J9 / R3 |
| 0023 | [Count speaker outcomes once per held-out line](0023-held-out-speaker-measure.md) | Accepted | 2026-11-18 | J10 / R5 |

## Voice library

Plan `.claude/plans/2026-11-18-MeetingsVoiceLibrary.md`.

| Number | Decision | Status | Date | Source |
| --- | --- | --- | --- | --- |
| 0024 | [Give the global voice library its own directory](0024-global-voice-store.md) | Accepted | 2026-11-18 | L1 / P1 |
| 0025 | [Publish a voice-library migration only at a write boundary](0025-voice-migration.md) | Accepted | 2026-11-18 | L1 / P1 |
| 0026 | [Keep original voice ownership through directory merges](0026-voice-owner-provenance.md) | Accepted | 2026-11-18 | L2 / P1 |
| 0027 | [Give samples immutable IDs and refusals a source-line key](0027-sample-and-source-identity.md) | Accepted | 2026-11-18 | L3 / P1–P3 |
| 0028 | [Route every permanent voice attachment through one locked insert](0028-checked-sample-insertion.md) | Accepted | 2026-11-18 | L4 / P2 |
| 0029 | [Use global prediction and explicit scope for voice corrections](0029-voice-prediction-scope.md) | Accepted | 2026-11-18 | L5 / owner D1 |
| 0030 | [Score voice outliers against independent compatible samples](0030-voice-quality.md) | Accepted | 2026-11-18 | L6 / P2 |
| 0031 | [Recover voice-learning jobs from active journal tokens](0031-journal-derived-learning-jobs.md) | Accepted | 2026-11-18 | L7 / P6 |
| 0032 | [Assign each shared file to one writer per joint wave](0032-joint-wave-ownership.md) | Accepted | 2026-11-18 | L8 / joint order |
| 0033 | [Follow the same sample from listing through correction and Undo](0033-voice-library-acceptance.md) | Accepted | 2026-11-18 | L9 / P3–P6 |
| 0034 | [Run voice naming again after a print is published](0034-repropose-after-publication.md) | Accepted | 2026-11-18 | P6 / owner amendment |

## Recorder control bar

Plan `.claude/plans/2026-11-18-RecorderControlBar.md` (handoff `h_d7yjj9aq`).

| Number | Decision | Status | Date | Source |
| --- | --- | --- | --- | --- |
| 0035 | [Use one control bar for the widget and full recorder](0035-one-recording-bar.md) | Accepted | 2026-11-18 | P1, P5–P7 |
| 0036 | [Separate choosing a recording target from starting a take](0036-choose-before-record.md) | Accepted | 2026-11-18 | P3, P6–P7 |
| 0037 | [Distinguish picking a target from recording it](0037-picker-accent-pulse.md) | Accepted | 2026-11-18 | P2 |
| 0038 | [Advertise camera changes only when the engine can apply them](0038-live-camera-capability.md) | Accepted | 2026-11-18 | P6 |
| 0039 | [Put area and click-to-pick selection in GenesisKit](0039-shared-target-picker.md) | Accepted | 2026-11-18 | P3, P5 |
| 0040 | [Exclude recorder controls and markers before capture starts](0040-exclude-recorder-panels.md) | Accepted | 2026-11-18 | P1, P2, P4 |

## Recording editor

Plan `.claude/plans/2026-11-18-RecordingEditorLayers.md` (handoff `h_5yvt1etb`).

| Number | Decision | Status | Date | Source |
| --- | --- | --- | --- | --- |
| 0041 | [Extend edit projects with optional fields at version 1](0041-compatible-edit-project.md) | Accepted | 2026-11-18 | P1, P3 |
| 0042 | [Refer to the camera by ID in the layer stack](0042-camera-layer-id.md) | Accepted | 2026-11-18 | P1, P3 |
| 0043 | [Play each recorded sound source once](0043-sound-lane-sources.md) | Accepted | 2026-11-18 | P1, P2, P4 |
| 0044 | [Apply sound-lane gain and mute to the whole edit](0044-whole-edit-sound-lanes.md) | Accepted | 2026-11-18 | P1, P4 |
| 0045 | [Draw the layer stack at the camera's existing position](0045-layer-render-order.md) | Accepted | 2026-11-18 | P1, P4 |
| 0046 | [Keep imported layer media with the recording](0046-recording-local-media.md) | Accepted | 2026-11-18 | P5 |
| 0047 | [Make the sound of an added video opt-in](0047-video-layer-sound.md) | Accepted | 2026-11-18 | P1, P4 |

## Node REPL parity

Rule `.claude/rules/node-repl-parity.md`.

| Number | Decision | Status | Date | Source |
| --- | --- | --- | --- | --- |
| 0048 | [Ship the node REPL door with its command, method or op](0048-same-change-repl-door.md) | Accepted | 2026-11-18 | REPL parity rule |

## Agent instructions

Util `src/utils/ai/agent-instructions.ts`.

| Number | Decision | Status | Date | Source |
| --- | --- | --- | --- | --- |
| 0049 | [Give every instruction for an agent one shape](0049-agent-instructions.md) | Accepted | 2026-11-24 | D443 |

## Speaker precision

Benchmark `scripts/benchmarks/meetings/speaker-precision.ts`.

| Number | Decision | Status | Date | Source |
| --- | --- | --- | --- | --- |
| 0050 | [Count agreeing speaker findings once per kind of evidence](0050-agreeing-evidence.md) | Accepted | 2026-11-25 | Speaker precision measurement |

## Meeting completion

| Number | Decision | Status | Date | Source |
| --- | --- | --- | --- | --- |
| 0062 | [Run one meeting plan and publish its result under a recoverable intent](0062-meetings-finish-intent.md) | Accepted | 2026-12-16 | Local automatic and three-pass completion |
| 0063 | [Resolve a meeting mode from typed implementations](0063-meetings-composition.md) | Accepted | 2026-12-16 | Mode composition |
| 0064 | [Bind acoustic evidence to exact physical samples](0064-meetings-physical-samples.md) | Accepted | 2026-12-16 | Audio provenance |
| 0065 | [Separate a spoken identity from permission to reuse a sample](0065-meetings-answer-scope.md) | Accepted | 2026-12-16 | Evidence authority |
| 0066 | [Verify a substituted operation through independent readers](0066-meetings-comparison.md) | Accepted | 2026-12-16 | Comparison and promotion |
| 0067 | [Keep portable inference separate from meeting authority](0067-meetings-local-inference.md) | Accepted | 2026-12-16 | Local process boundary |
| 0068 | [Keep anonymous turns separate from a speaker decision](0068-meetings-anonymous-turns.md) | Accepted | 2026-12-17 | Speaker grouping and sampling |
| 0069 | [Keep inference retries separate from meeting publication](0069-meetings-inference-recovery.md) | Accepted | 2026-12-17 | Private placement comparison |

## Pairing and publishing

| Number | Decision | Status | Date | Source |
| --- | --- | --- | --- | --- |
| 0051 | [Share device pairing, publication kinds and transports across tools](0051-pairing-and-publishing-layer.md) | Accepted | 2026-11-26 | Pairing and publishing build spec |
| 0052 | [Watch classified ads in a new tool with typed source chains and a completeness-gated event history](0052-bazar-source-chains-and-event-history.md) | Accepted | 2026-12-01 | PS5 Pro monitor arena |

## Work web

Plan `.claude/plans/2026-12-07-ToolsWorkWeb.md`.

| Number | Decision | Status | Date | Source |
| --- | --- | --- | --- | --- |
| 0053 | [Serve the work dashboard's reads and writes from the dashboard's own server, with no daemon](0053-work-web-door.md) | Accepted | 2026-12-07 | P5, P8 |
| 0054 | [Order siblings with one rank per item in one key space](0054-work-item-rank.md) | Accepted | 2026-12-07 | P1 |
| 0139 | [The work dashboard serves a build and swaps its worker when the code changes](0139-work-dashboard-serves-a-build.md) | Accepted | 2026-12-28 | The dev server grew to 3 GB |
| 0055 | [Place Arc components by their licence and theme them through renamed variables](0055-arc-placement-by-licence.md) | Accepted | 2026-12-07 | D3, D5, P6 |
| 0056 | [Copy the vitrinka kit into the shared UI package and give it its look through tokens](0056-vitrinka-kit-snapshot.md) | Accepted | 2026-12-07 | D2, D4, P7 |
| 0057 | [Keep a tag a word on the item and add a registry of facts about the word](0057-tag-registry.md) | Accepted | 2026-12-08 | UX round P1 |
| 0058 | [Keep the dashboard's UI state in work.db, one revisioned row per namespaced key](0058-ui-state-in-work-db.md) | Accepted | 2026-12-08 | UX round P4 |
| 0059 | [Attachments are pointers, and a pasted file is a copy in the work store's folder](0059-work-attachments-as-pointers.md) | Accepted | 2026-12-09 | UX round F2 |
| 0060 | [Keep sprints in work.db as a table of day spans per project, with no overlap inside a project](0060-work-sprints.md) | Accepted | 2026-12-09 | Work follow-ups round |
| 0061 | [A stored link names the file, and one table of openers decides the app that opens it](0061-work-path-openers.md) | Accepted | 2026-12-16 | The owner's request for configurable file links |
| 0070 | [A hosted work store is the local door behind an entry, and one table says what each method needs](0070-work-hosted-door.md) | Accepted | 2026-12-17 | The owner's request for a hosted work web |
| 0071 | [People of a store join with an invite code or a passkey, behind one provider interface](0071-work-people-and-identity-providers.md) | Accepted | 2026-12-17 | The owner's answer to the identity question |
| 0072 | [Distinguish short boundary speech from a second speaker inside a line](0072-meetings-optional-identity.md) | Accepted | 2026-12-19 | Voice samples polluted by a fraction of the neighbouring turn |
| 0073 | [One engine mode per project and meeting, resolved the same way by every command](0073-meetings-mode-per-project.md) | Accepted | 2026-12-19 | The owner's question why suggest and finish ran different modes |
| 0074 | [The automatic mode groups every voice of a recording at once, and the losing diarizers are removed](0074-meetings-global-grouping.md) | Accepted | 2026-12-19 | The global grouping cut AMI DER from 44.13 % to 23.31 % and named no ledger line worse |
| 0075 | [The automatic mode names whole voice groups as guesses, from a second library tier](0075-meetings-voice-groups-as-guesses.md) | Accepted | 2026-12-19 | The library offered no sample to any replayed meeting, and no line got a voice name |
| 0076 | [A person's answers and a room source's own labels name lines as guesses](0076-meetings-answers-name-groups.md) | Accepted | 2026-12-20 | A finish used none of 129 ear answers and left 1616 lines of five meetings without a name |
| 0077 | [The voice sampler names the window a line offers, and the dominant-stretch rule stays off by default](0077-meetings-sampler-offers-the-window.md) | Accepted | 2026-12-20 | The automatic finish gave 52 clean windows to 5,942 lines of five answered meetings |
| 0078 | [A line heard as several voices is cut at its voice turns, as a guess](0078-meetings-voice-turns-cut-a-line.md) | Accepted | 2026-12-20 | 54 open questions of one meeting asked where the voices change inside lines the grouping had already cut |
| 0079 | [A person's hand enrolments and ear-named lines may support voice guesses, behind one setting that is off](0079-meetings-person-samples-as-guesses.md) | Accepted | 2026-12-20 | 75 hand enrolments of one person changed no number of a blind replay |
| 0080 | [The whole-recording grouping keeps 6 % of each row, and the segmentation stays as it is](0080-meetings-voice-count-and-uncovered-lines.md) | Accepted | 2026-12-20 | The global grouping counted the voices wrong on 4 of 16 AMI test meetings, and 7 of 20 workshop truth lines had no voice |
| 0081 | [The Meetings window picks a mode from the service's own list, on the project summary and in the Context tab](0081-meetings-window-mode-picker.md) | Accepted | 2026-12-20 | The window had no way to see or change the mode of a project or a meeting |
| 0086 | [The tracker connector calls one door, and an MCP server or the tracker's HTTP API opens it](0086-work-tracker-door.md) | Accepted | 2026-12-17 | The owner's question why the connector needs MCP |
| 0087 | [After a recording the engine guesses by itself, in one queue on disk that every door can read](0087-meetings-engine-jobs.md) | Accepted | 2026-12-21 | 11 of the 13 newest meetings held no result, because nothing started the engine |
| 0088 | [Two witnesses name each whole voice, and only a voice they do not agree on asks, once](0088-meetings-words-witness-and-agreement.md) | Accepted | 2026-12-22 | The automatic mode asked 62 questions about five meetings, each about one line, and nothing read the words that name most voices |
| 0089 | [A sample that sounds like another person counts for nobody, and migrated, moved and joined samples support guesses](0089-meetings-doubtful-and-older-samples.md) | Accepted | 2026-12-22 | A new meeting used 2 or 3 of the owner's 30 samples, and one saved sample in four sounds like somebody else |
| 0090 | [With several voices at a microphone and no seats, only the owner's own voice keeps the owner's name](0090-meetings-voices-at-a-shared-microphone.md) | Accepted | 2026-12-22 | On three recordings, 698 lines of another voice had the owner's name at 80 % or more |
| 0091 | [A line takes a guess from its main voice, ear truth is the gate, and a contradicted line teaches no voice](0091-meetings-main-voice-guess-and-ear-truth.md) | Accepted | 2026-12-21 | 31 of 141 lines named by ear had no name in a blind replay, and wrong record truth refused good changes |
| 0092 | [The energy of the sound moves the recorder's segments back, and it chooses a channel for a guess only](0092-meetings-energy-moves-segments-and-chooses-a-channel-for-guesses.md) | Accepted | 2026-12-22 | On seven benchmark meetings 997 lines had no channel, because the recorder's segments and the sound disagreed. A certain offset is taken out where the segments are read. Where they still disagree, a clear sound gives a guess and nothing more. |
| 0093 | [The words the recorder wrote per channel choose a channel for a guess, and cut a line that two people share](0093-meetings-recorder-words-choose-a-channel-and-cut-a-line.md) | Accepted | 2026-12-22 | On seven benchmark meetings 1,022 lines had no name, and 125 lines of two people showed one name |
| 0094 | [An answer can teach the whole voice it names, for guesses only and behind one setting that is off, and a backfill hears the voices of older answers](0094-meetings-whole-voice-of-an-answer.md) | Accepted | 2026-12-22 | 0 of 92 asked lines were clean enough for a sample, and nothing could contradict the samples of 120 ranges decided earlier |
| 0095 | [Suggest reads the ledger of fixed spellings, and one confirmation only proposes](0095-meetings-suggest-reads-the-ledger-of-fixed-spellings.md) | Accepted | 2026-12-22 | A spelling fixed everywhere in one meeting came back wrong in the next one. Suggest proposes it now, and applies it only where a sure term would. |
| 0096 | [A recording without a project is compared with every saved voice, and it asks which project it looks like](0096-meetings-recording-without-a-project.md) | Accepted | 2026-12-22 | 26 of 96 recordings have no project, and the engine compared no saved voice in them |
| 0097 | [The voices found in a recording are kept beside it, and a later run listens again only when something changed](0097-meetings-kept-detections.md) | Accepted | 2026-12-22 | Finding the voices was 89 to 97 % of the time of a run, and `finish` and every answer did it again |
| 0098 | [Lines that an old answer gave to the wrong voice ask one question for each pair of people](0098-meetings-contradicted-answers-ask-once.md) | Accepted | 2026-12-22 | One answer can confirm a wrong name on many lines, and nothing questioned a confirmed line. |
| 0099 | [The meetings engine asks a language model through one door, on subscription accounts unless the owner allows more](0099-meetings-model-door.md) | Accepted | 2026-12-21 | The words of a meeting name its voices, and the engine had no way to ask a model with an account policy and a log |
| 0100 | [The sample of a line with a second voice is cut from its clean part, it supports guesses only, and the automatic mode offers such parts](0100-meetings-sample-from-the-clean-part.md) | Accepted | 2026-12-22 | 0 of 70 answers were about a line that is one clean voice from end to end, so no answer taught a voice |
| 0101 | [An answer teaches the sound that it was asked about, and a voice question plays its longest clean sample](0101-meetings-answer-teaches-the-sound-that-was-heard.md) | Accepted | 2026-12-22 | An answer about several lines saved the lines of other people between them under the wrong name: 101 of 186 samples in the owner's library |
| 0112 | [A meeting's summary is made on request, cites its lines, and says when the transcript changed](0112-meetings-summary-cites-its-lines.md) | Accepted | 2026-12-22 | A model invents points and turns a guessed speaker into a fact: code drops a point whose lines do not exist, and a guessed name never reaches the model |
| 0113 | [A person who played a saved voice sample settles the doubt about it](0113-meetings-a-person-who-heard-the-sample.md) | Accepted | 2026-12-22 | 88 of 189 saved samples count for nobody, and a move to the right person did not bring one back |
| 0114 | [A meeting reads its facts from a list of sources, and one source owns its lines](0114-meetings-a-list-of-sources.md) | Accepted | 2026-12-22 | Our own recording became a second source: gaps are filled and readings are never summed, so a meeting with one source stays the same byte for byte |
| 0115 | ["Several voices" is a decision about one line, and it names nobody](0115-meetings-several-voices-on-a-line.md) | Accepted | 2026-12-22 | 23 of 276 heard lines showed one plain name while several people speak, and no answer fitted |
| 0116 | [A speaker answer names the lines that its clip plays, and no other line](0116-meetings-an-answer-names-what-was-played.md) | Accepted | 2026-12-22 | One answer confirmed 8 lines on average, and 1 of them was played |
| 0117 | [The samples that a person heard judge the samples that nobody heard](0117-meetings-heard-samples-judge-the-others.md) | Accepted | 2026-12-22 | The two checks doubted 23 of 37 right samples; compared with the samples a person played, 32 of 37 are trusted and 54 of 55 wrong ones are doubted |
| 0118 | [A name that an agent confirmed from the voice is open again when a sample behind it is lost](0118-meetings-agent-confirm-rests-on-samples.md) | Accepted | 2026-12-22 | 680 names of four people stayed facts after most of their samples were found to be wrong |
| 0119 | [After a round of answers the engine guesses again by itself](0119-meetings-the-engine-guesses-again-after-answers.md) | Accepted | 2026-12-22 | An answer names only what was played, and nothing started the run that names the other lines |
| 0120 | [The clock of our own tracks has a step where the source stopped and went on](0120-meetings-the-clock-of-our-tracks-has-steps.md) | Accepted | 2026-12-22 | One source closed a hole of 15.8 seconds, and our tracks played the wrong seconds for the 54 minutes after it |
| 0121 | [The percentage of a line counts how its voice speaks there, and a name of the source is one witness](0121-meetings-a-percentage-counts-the-line.md) | Accepted | 2026-12-22 | Guesses between 80 and 89 % were right on 68 %, and the source's name was right on 3 of 144 lines with another person's voice |
| 0122 | [The engine waits for the final lines of a source, and a finish reads them](0122-meetings-the-engine-waits-for-the-final-lines.md) | Accepted | 2026-12-22 | 16 of 73 meetings kept the app's draft, with "Me" on every line, and the run after a recording could name lines that were gone a minute later |
| 0123 | [A changed voice reaches the other meetings where it changes a name](0123-meetings-a-changed-voice-reaches-other-meetings.md) | Accepted | 2026-12-22 | An answer made the voice better for future meetings only, so the owner was asked about the same colleague again |
| 0124 | [The microphone of a recording follows the call](0124-meetings-the-microphone-follows-the-call.md) | Accepted | 2026-12-22 | Headphones put on during a call were recorded by the Mac's microphone. The call app's device, never the first to open a Bluetooth one, both open at a change, one row for each microphone, a notice for a quiet one. |
| 0125 | [The facts of a meeting name its voices and teach them](0125-meetings-witnesses-name-and-teach.md) | Accepted | 2026-12-22 | The call window, the mutes and the seats knew who spoke, and nearly every voice still asked with an empty library. One table of witnesses with measured shares, one setting |
| 0126 | [A recording checks its own speaker marks, and keeps the shape of the call window](0126-meetings-our-call-marks-are-checked.md) | Accepted | 2026-12-22 | No real call had proved our reader, and a call app that changes its class names stops the marks without an error |
| 0127 | [The retention setting of the meetings is the permission to delete](0127-meetings-the-retention-setting-is-the-permission-to-delete.md) | Accepted | 2026-12-22 | No rule of `tools rm` names the meetings store, so the daily pass asked nobody and kept every picture |
| 0128 | [One meeting asks who an unknown voice of several meetings is](0128-meetings-one-question-for-a-voice-of-several-meetings.md) | Accepted | 2026-12-23 | The same unknown colleague was asked about once in each meeting. Voices join from 90 % likeness: 0 of 171 judged pairs of two people joined, and 16 of 90 questions about voices wait |
| 0129 | [A line is also judged by the sound of its own words](0129-meetings-a-line-is-judged-by-its-own-sound.md) | Accepted | 2026-12-23 | A line lasted until the next one starts, so 39 % of the time of all lines was silence, and a short sentence inside a long talk had the other person's name at 91 % |
| 0130 | [A voice that holds two people is taken apart by the sound of its turns](0130-meetings-a-voice-of-two-people-is-taken-apart.md) | Accepted | 2026-12-23 | 22 of 155 long voices fall into two halves, and eight of the ten that people had judged hold two people |
| 0131 | [A run asks its own questions afresh, and an agreeing agent does not own a finding](0131-meetings-a-run-asks-its-own-questions-afresh.md) | Accepted | 2026-12-26 | 168 of 237 open speaker questions came from older runs, a voice whose question a run had closed was never asked again, and an agreeing agent froze 1,370 lines at 69 % |
| 0132 | [A sure voice outranks an older guess of an agent](0132-meetings-a-sure-voice-outranks-an-older-guess-of-an-agent.md) | Accepted | 2026-12-26 | Where an old open guess of an agent and the engine named different people, the ears gave the engine right on 40 lines and the agent on 7, and the agent always won |
| 0133 | [Lines that a source wrote on the clock of a short sound file go back to when they were said](0133-meetings-a-source-that-lost-sound-wrote-its-lines-too-early.md) | Accepted | 2026-12-26 | The app lost 19 minutes of the microphone during a dictation, so 339 lines of the owner stood 19 minutes too early and the last ones a second time under "Me" |
| 0134 | [A term item says something to do, and a run makes its term items afresh](0134-meetings-a-term-item-says-something-to-do.md) | Accepted | 2026-12-26 | 1,763 of 2,065 term items on 72 meetings had no proposal, most of them words that were heard right, and a wrong proposal of an older run stayed open for ever |
| 0136 | [One queue asks the open speaker questions of all meetings, the widest answer first](0136-meetings-one-queue-of-questions-over-all-meetings.md) | Accepted | 2026-12-26 | 59 meetings held 247 open speaker questions, 25 of them were about 4,402 of the 6,155 open lines, and nothing said which meeting to open first |
| 0137 | [The continuous sound proves that it hears before it takes over from the screen pieces](0137-meetings-the-continuous-sound-proves-itself-before-it-takes-over.md) | Accepted | 2026-12-26 | One slow start left the sound of a 6.5 hour recording in the screen pieces, with a hole between each two |
| 0171 | [An outside tool is defined once, and what it finds is filed as a spotted item, each fact once for ever](0171-one-definition-per-outside-tool.md) | Accepted | 2026-12-31 | The owner wants what other tools know about his work on one list, and one shape for every such tool |
| 0172 | [A routine is a row that a person edits, and its telling is a row before it is sent](0172-a-routine-is-a-row-that-a-person-edits.md) | Accepted | 2026-12-31 | The owner wants short lists at fixed moments, and to change them without a build |
| 0173 | [A text goes outside once, after a yes to that exact text](0173-a-text-goes-outside-once-after-a-yes-to-that-text.md) | Accepted | 2026-12-31 | The owner and his agents answer in other tools from an item, and nobody can take such a comment back |
| 0174 | [Only the owner starts an agent on an item](0174-only-the-owner-starts-an-agent-on-an-item.md) | Accepted | 2026-12-31 | One button joins a work item and an agent, and a session costs budget |
| 0175 | [A question reads everything, and a model only what the owner opened](0175-a-question-reads-everything-and-a-model-only-what-the-owner-opened.md) | Accepted | 2026-12-31 | One question over notes, work, sessions, meetings, mail and Teams |
| 0176 | [A model reads only the chats that the owner named, and what it did not read waits](0176-a-model-reads-only-the-chats-that-the-owner-named.md) | Accepted | 2026-12-31 | Teams as a source of the work store |
| 0178 | [Each integration names who reads for it, and a reader that costs money only when the choice says so](0178-each-integration-names-who-reads-and-money-only-by-name.md) | Accepted | 2026-12-31 | One setting for a model in every integration, and Mail for hundreds of mails a day |
| 0179 | [Personal chats are read as Teams is, with no quote of a message in an item](0179-personal-chats-are-read-as-teams-is-with-no-word-in-an-item.md) | Accepted | 2027-01-01 | `tools work`, iMessage and personal Telegram |
| 0180 | [A change names what it touches, and a page reads again only that](0180-a-change-names-what-it-touches.md) | Accepted | 2027-01-01 | Fewer reads of the work web after each write |
| 0181 | [A judged find can wait for somebody, and a setting can keep the day when it was turned on](0181-a-judged-find-can-wait-and-a-setting-can-keep-its-day.md) | Accepted | 2027-01-01 | Mail that the owner sent |
| 0183 | [The log of what the AI accounts did is joined when it is read, and has no store of its own](0183-the-log-of-ai-runs-is-joined-on-read.md) | Accepted | 2027-01-01 | The page "AI usage" of the work store |

## Live computer use

| Number | Decision | Status | Date |
| --- | --- | --- | --- |
| 0082 | [Keep one native process per live application](0082-live-control.md) | Accepted | 2026-12-19 |
| 0083 | [Separate model selection from native delivery](0083-live-decisions.md) | Accepted | 2026-12-19 |
| 0084 | [Generate actions from window observations](0084-live-vision.md) | Accepted | 2026-12-19 |
| 0102 | [Let the model write a list of named steps, and run it while the model writes](0102-live-step-queue.md) | Accepted | 2026-12-22 |
| 0103 | [Hear a command with two recognizers, and start what is harmless before the sentence is final](0103-live-talk.md) | Accepted | 2026-12-22 |
| 0104 | [Click an object that moves in the newest frame, and not in the picture that was checked](0104-objects-that-move.md) | Accepted | 2026-12-22 |
| 0105 | [Give each process that takes pictures at the same time a program path of its own](0105-program-path-for-each-capture.md) | Accepted | 2026-12-22 |
| 0106 | [Do a goal again from the steps that did it, and ask the model only when they do not fit](0106-plans-from-memory.md) | Accepted | 2026-12-22 |
| 0107 | [A spoken command may go to the apps that it names](0107-apps-named-by-the-user.md) | Accepted | 2026-12-22 |
| 0109 | [Read a long list by its visible rows only](0109-long-lists-by-visible-rows.md) | Accepted | 2026-12-22 |

## Music

| Number | Decision | Status | Date |
| --- | --- | --- | --- |
| 0085 | [Make the sounds of a track in code, and state their levels](0085-music-sounds-from-code.md) | Accepted | 2026-12-21 |

## Video downloads

| Number | Decision | Status | Date |
| --- | --- | --- | --- |
| 0108 | [YouTube downloads drive yt-dlp with one process per track](0108-youtube-download-per-track-yt-dlp.md) | Accepted | 2026-12-07 |

## Clips

| Number | Decision | Status | Date | Source |
| --- | --- | --- | --- | --- |
| 0140 | [A clip effect is a class with a condition, controls and limits](0140-clips-effects-as-classes-with-conditions.md) | Accepted | 2026-12-28 | The owner wanted to change every effect after he saw it, and an effect only when a good editor would use it |
| 0142 | [The look of a text is data in the edit, and the place it follows is another choice](0142-recording-editor-looks-as-data.md) | Accepted | 2026-12-28 | The owner wanted many caption styles that a person can change, in the clips and in the recording editor |
| 0150 | [An editor is a rail of tools, and a part of the app adds tools through a table](0150-an-editor-is-a-rail-of-tools.md) | Accepted | 2026-12-28 | The owner called the page of a clip chaotic and asked for tools that he can swap, as in the recording editor |

## AI: parts made to order

| Number | Decision | Status | Date | Source |
| --- | --- | --- | --- | --- |
| 0143 | [A paid part is one order behind one door](0143-media-orders-one-door-to-money.md) | Accepted | 2026-12-28 | The owner allowed no money until he raises the limit himself, and a crash must never pay twice |
| 0144 | [What goes out is known by its content](0144-what-goes-out-is-known-by-its-content.md) | Accepted | 2026-12-28 | An older export with a voice that may not be published was posted, because the last build was asked and not the file |
| 0146 | [A shot of the Studio is a scene as data](0146-studio-scenes-as-data.md) | Accepted | 2026-12-28 | Two whole scripts looked like icon slides, and a writer can only choose what is there |
| 0145 | [A reader chooses the moments of a stream, and code checks each of them](0145-a-reader-chooses-and-code-checks.md) | Accepted | 2026-12-28 | Most good clips live from what is said, and the owner lets a model read only through his subscription |
| 0147 | [A yes belongs to what is heard and to every file](0147-a-yes-belongs-to-what-is-heard-and-to-every-file.md) | Accepted | 2026-12-28 | A second judge brought a forbidden voice and false sentences through as music, in a copy, in the voice and in small words |
| 0148 | [A compilation is a plan, rendered parts and a joined movie under a normal edit](0148-a-compilation-is-a-plan-parts-and-a-joined-movie.md) | Accepted | 2026-12-28 | A full video from many clips, whose clips and whose whole a person changes by hand afterwards |
| 0149 | [The frame format is an axis of a clip's edit](0149-the-frame-format-is-an-axis-of-a-clips-edit.md) | Accepted | 2026-12-28 | The same clip stands in an upright and in a wide video with the same words and cuts |
| 0153 | [The director works out each shape of a clip anew](0153-the-director-works-out-each-shape-anew.md) | Accepted | 2026-12-28 | In the first wide video the clips stood as the raw picture of the stream, with a small face and the names of donors |
| 0156 | [A level for the viewers is worked out from single words, and a hand is saved](0156-a-level-is-worked-out-and-a-hand-is-saved.md) | Accepted | 2026-12-28 | The owner saw words that were hidden by themselves and wanted each of them on the timeline, and one setting for who may watch |
| 0155 | [One Undo over a clip and its shapes](0155-one-undo-over-a-clip-and-its-shapes.md) | Accepted | 2026-12-28 | A clip opened from a wide video was edited upright, and a cut there had no step in the wide editor |
| 0151 | [Notes and transitions are data in the edit](0151-notes-and-transitions-are-data-in-the-edit.md) | Accepted | 2026-12-28 | The owner showed the note he likes, and the editor could draw neither its bar nor its two sizes of letters |
| 0164 | [A tool asks before it uses an AI account, and the yes holds for one kind of work](0164-a-tool-asks-before-it-uses-an-ai-account.md) | Accepted | 2026-12-30 | The owner wants to choose the account and how long his yes holds, and one yes for all work would cover five hours of reading |
| 0165 | [A voice is learned by a driver, only from a prepared recording and only with the yes of a person](0165-a-voice-is-learned-by-a-driver-with-the-yes-of-a-person.md) | Accepted | 2026-12-30 | The owner wants his own voice from a model on his Mac now and perhaps from a paid service later, and nobody may copy the voice of another person |
| 0168 | [Learned voices belong to the AI layer and have one window, which every tool opens](0168-learned-voices-have-one-window-that-every-tool-opens.md) | Accepted | 2026-12-30 | The owner wants to learn a voice once and hear it from `tools say` too, not only in a video |
| 0169 | [A text says how it is spoken, in one syntax for every voice](0169-a-text-says-how-it-is-spoken.md) | Accepted | 2026-12-31 | A voice-over sounded alike throughout, and each engine takes pauses and moods in another way |

## Agent hooks

| Number | Decision | Status | Date |
| --- | --- | --- | --- |
| 0138 | [A shell rule is off for a model that does not need it](0138-hooks-shell-rules-per-model.md) | Accepted | 2026-12-28 |

## Reading X

| Number | Decision | Status | Date |
| --- | --- | --- | --- |
| 0157 | [X is read through a ladder of drivers that say what they can give, and the answers are merged](0157-x-is-read-through-drivers-that-say-what-they-can-give.md) | Accepted | 2026-12-29 |
| 0158 | [An agent looks at a video in two calls: its facts with a plan, then pictures](0158-an-agent-looks-at-a-video-in-two-calls.md) | Accepted | 2026-12-29 |

## Agent transcripts

| Number | Decision | Status | Date |
| --- | --- | --- | --- |
| 0166 | [A long transcript is checked by samples, and its scans outlive the process](0166-a-long-transcript-is-checked-by-samples.md) | Accepted | 2026-12-30 |
| 0167 | [One store for every usage event of the agents' transcripts](0167-one-store-for-every-usage-event.md) | Accepted | 2026-12-30 |
