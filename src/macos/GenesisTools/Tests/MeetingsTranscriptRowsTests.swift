import AppKit
import Foundation
import GenesisKitTestSupport
import SwiftUI
import Vision
import XCTest
@testable import GenesisToolsMeetings

/// The transcript pane's line rows of the gap plan (P9): the indicator survives the threshold, an open question keeps
/// the guess form, the engine's unclear marks pass through, the band count, the range that named a line, the
/// indicator's words, the guess style and the spot-check rate. Invented people only.
@MainActor
final class MeetingsTranscriptRowsTests: XCTestCase {

    private func line(_ speaker: String, at start: Double, confidence: Double? = nil, suggested: String? = nil,
                      questioned: Bool? = nil, band: String? = nil,
                      indicator: TranscriptLine.Indicator? = nil) -> TranscriptLine {
        TranscriptLine(indicator: indicator, id: "l\(Int(start))", startSec: start, speaker: speaker, text: "Some words.",
                       confidence: confidence, suggestedSpeaker: suggested, questioned: questioned,
                       guess: speaker.hasSuffix(" %]"), band: band)
    }

    private func items(_ json: String) throws -> [MeetingItem] {
        try JSONDecoder().decode([MeetingItem].self, from: Data(json.utf8))
    }

    func testX10EngineThresholdMigratesOnlyAnUnsetValueAndRestoresAfterFailure() async throws {
        let defaults = try XCTUnwrap(UserDefaults(suiteName: "MeetingsTranscriptRowsTests.\(UUID().uuidString)"))
        defaults.set(80, forKey: MeetingsApplyThreshold.legacyKey)
        var saved = 0.7
        var writes = 0
        var refuses = false
        let model = MeetingsApplyThreshold(defaults: defaults, read: {
            .init(path: "fixture", value: .object(["global": .object(["suggest": .object(["applyAbove": .number(saved)])])]))
        }, write: { next, expected in
            XCTAssertEqual(expected, saved)
            if refuses { saved = 0.6; throw MeetingsService.Unavailable(reason: "refused") }
            writes += 1; saved = next; return saved
        })
        model.stored = { _ in .object([:]) }
        await model.load()
        XCTAssertEqual(model.percent, 80)
        XCTAssertNil(defaults.object(forKey: MeetingsApplyThreshold.legacyKey))
        await model.load()
        XCTAssertEqual(writes, 1, "migration writes once")
        refuses = true
        await model.set(90)
        XCTAssertEqual(model.percent, 60, "a refusal returns the control to the saved engine value")
        XCTAssertNotNil(model.failure)
        await model.load(clearFailure: false)
        XCTAssertNotNil(model.failure, "a background refresh cannot dismiss a refused write")
        defaults.set(90, forKey: MeetingsApplyThreshold.legacyKey)
        model.stored = { _ in .object(["global": .object(["suggest": .object(["applyAbove": .number(0.6)])])]) }
        await model.load()
        XCTAssertEqual(model.percent, 60, "a saved engine value wins over the legacy window preference")
        XCTAssertEqual(writes, 1)
        XCTAssertNil(model.failure)
        let row = SidePanelCatalog.thresholdRow(model)
        XCTAssertEqual(row.store, .engine(path: MeetingsApplyThreshold.path))
        XCTAssertEqual(row.value, .number(60))
        XCTAssertFalse(SidePanelCatalog.windowSections(defaults).flatMap(\.rows).contains { $0.id == MeetingsApplyThreshold.legacyKey })
        defaults.set(90, forKey: MeetingsApplyThreshold.legacyKey)
        let snapshot = MeetingsApplyThreshold(defaults: defaults, migrates: false, read: model.read, write: model.write)
        await snapshot.load()
        XCTAssertEqual(defaults.integer(forKey: MeetingsApplyThreshold.legacyKey), 90, "a picture never migrates live preferences")
        defaults.removeObject(forKey: MeetingsApplyThreshold.legacyKey)
    }

    /// A file event that lands while a read or a write is in flight is read again when that operation ends, so a value
    /// another Settings window saved after the operation's own read still reaches the control.
    func testAThresholdChangeDuringABusyReadOrWriteIsReadOnceItEnds() async throws {
        let defaults = try XCTUnwrap(UserDefaults(suiteName: "MeetingsTranscriptRowsTests.\(UUID().uuidString)"))
        var saved = 0.5
        var reads = 0
        var holdNextRead = false
        var held: CheckedContinuation<Void, Never>?
        var holdNextWrite = false
        var heldWrite: CheckedContinuation<Void, Never>?
        // Each barrier is an event the parked operation signals, never a poll.
        let readParked = expectation(description: "the first read started")
        let writeParked = expectation(description: "the write started")
        func config(_ value: Double) -> MeetingsAPI.ConfigRead.Result {
            .init(path: "fixture", value: .object(["global": .object(["suggest": .object(["applyAbove": .number(value)])])]))
        }
        let model = MeetingsApplyThreshold(defaults: defaults, migrates: false, read: {
            reads += 1
            let value = saved
            if holdNextRead { holdNextRead = false; await withCheckedContinuation { held = $0; readParked.fulfill() } }
            return config(value)
        }, write: { next, _ in
            if holdNextWrite { holdNextWrite = false; await withCheckedContinuation { heldWrite = $0; writeParked.fulfill() } }
            saved = next; return next
        })
        holdNextRead = true
        let first = Task { await model.load() }
        await fulfillment(of: [readParked], timeout: 5)
        guard let held else {
            // The scenario cannot go on: the read never parked, so there is nothing to release and nothing to await.
            first.cancel()
            return XCTFail("the first read never started")
        }
        saved = 0.8 // another Settings window saves after this read took its value
        await model.load(clearFailure: false) // the file watcher's event, while the read is busy
        held.resume()
        await first.value
        XCTAssertEqual(model.percent, 80, "the event that arrived while busy was read after the read ended")
        XCTAssertEqual(reads, 2)

        holdNextWrite = true
        let write = Task { await model.set(60) }
        await fulfillment(of: [writeParked], timeout: 5)
        guard let heldWrite else {
            write.cancel()
            return XCTFail("the write never started")
        }
        await model.load(clearFailure: false)
        XCTAssertEqual(reads, 2, "no read runs while the write is in flight")
        heldWrite.resume()
        await write.value
        XCTAssertEqual(reads, 3, "the event during the write is read once the write ends")
        XCTAssertEqual(model.percent, 60)
        XCTAssertFalse(model.busy)
    }

    func testT12SkippedSwapNamesTheSwapAndUsesSourceIndexes() throws {
        let swaps = try items("""
        [{"id":"i1","kind":"speaker-range","status":"suggested","fromSec":5,"toSec":30,"speaker":"Alice Example"}]
        """)
        var source = line("Bob Example", at: 10)
        source.sourceIndex = 42
        let evidence = WindowLineEvidence(index: 42, startSec: 10, endSec: 12, swapSkippedBy: ["i1"])
        let block = try XCTUnwrap(TranscriptBlock.build(from: [source], evidence: [evidence], items: swaps).first)
        let marks = try XCTUnwrap(block.lines.first).evidenceMarks
        XCTAssertEqual(marks.map(\.kind), [.swapSkipped])
        XCTAssertEqual(try XCTUnwrap(marks.first).text, "Skipped by swap to Alice Example at 00:05 to 00:30")
        let rejected = swaps.map { item in var item = item; item.status = "rejected"; return item }
        XCTAssertTrue(TranscriptEvidenceMark.build(evidence, items: rejected, echoAbove: 70).isEmpty)
    }

    func testX6NoRemotePresenceHasItsOwnCauseAndMark() throws {
        let unknown = WindowLineEvidence(index: 0, startSec: 0, endSec: 1)
        XCTAssertTrue(TranscriptEvidenceMark.build(unknown, items: [], echoAbove: 70).isEmpty)
        var absent = unknown; absent.noRemotePresent = true
        let mark = try XCTUnwrap(TranscriptEvidenceMark.build(absent, items: [], echoAbove: 70).first)
        XCTAssertEqual(mark.kind, .noRemotePresent)
        XCTAssertEqual(mark.text, "No remote person was in the call at this time")
    }

    func testX17AcousticMeasurementsStayOptionalAndEchoGateIsConfigurable() throws {
        let old = try JSONDecoder().decode(ReviewRows.self, from: Data(#"{"meeting":"fixture","rows":[],"hidden":{"lowPriority":0,"minPriority":0}}"#.utf8))
        XCTAssertNil(old.lineEvidence)
        let evidence = WindowLineEvidence(index: 0, startSec: 0, endSec: 1, micShare: 0.4, callRms: 0.0123, echoOfCall: 0.8, acousticQuality: "linear-estimate")
        XCTAssertEqual(evidence.acousticText, ["Microphone share: 40 %", "Call level (RMS): 0.0123", "Linear acoustic estimate"])
        XCTAssertEqual(evidence.echoText, "Echo of call: 80 % of microphone power")
        XCTAssertNil(WindowLineEvidence(index: 0, startSec: 0, endSec: 1).echoText)
        XCTAssertTrue(WindowLineEvidence(index: 0, startSec: 0, endSec: 1).acousticText.isEmpty)
        XCTAssertEqual(TranscriptEvidenceMark.build(evidence, items: [], echoAbove: 70).map(\.kind), [.callEcho])
        XCTAssertTrue(TranscriptEvidenceMark.build(evidence, items: [], echoAbove: 90).isEmpty)
        XCTAssertTrue(TranscriptEvidenceMark.build(evidence, items: [], echoAbove: 0).isEmpty)
        let kinds: [TranscriptLineMark] = [.swapSkipped, .noRemotePresent, .callEcho]
        XCTAssertEqual(Set(kinds.map { TranscriptEvidenceMark(kind: $0, text: "").symbol }).count, 3)
        for kind in kinds { XCTAssertNotNil(NSImage(systemSymbolName: TranscriptEvidenceMark(kind: kind, text: "").symbol, accessibilityDescription: nil)) }
        let enriched = try JSONDecoder().decode(ReviewRows.self, from: Data(#"{"meeting":"fixture","rows":[],"hidden":{"lowPriority":0,"minPriority":0},"attendanceWarning":"Not available","lineEvidence":[{"index":42,"startSec":10,"endSec":12,"callRms":0}],"questionDetails":[{"id":"q1","decidedLines":[{"index":42,"speaker":"Alice Example","text":"Words"}],"impact":{"lines":1,"words":1,"sameDoubtLines":1},"raisedLines":[]}]}"#.utf8))
        XCTAssertEqual(enriched.attendanceWarning, "Not available")
        XCTAssertEqual(enriched.questionDetails?.first?.decidedLines.first?.index, 42)
        XCTAssertEqual(enriched.lineEvidence?.first?.acousticText, ["Call level (RMS): 0.0000"], "a measured zero is different from a missing value")
        XCTAssertEqual(Set(kinds.map { TranscriptEvidenceMark(kind: $0, text: "").color }).count, 3)
    }

    /// C1, C2, T7, T8: a line under an open suggestion is rebuilt with the name, and keeps its indicator.
    func testASuggestedLineKeepsItsIndicator() throws {
        let indicator = TranscriptLine.Indicator(names: ["Bob Example"], ignored: "stretch-stuck")
        let shown = try XCTUnwrap(TranscriptBlocksPane.shownLines(
            [line("Speaker 2", at: 10, confidence: 0.8, suggested: "Alice Example", band: "applied", indicator: indicator)],
            applyAbove: 70).first)
        XCTAssertEqual(shown.who, .name("Alice Example"))
        XCTAssertEqual(shown.speaker, "Speaker 2", "the label the engine sent stays, for a rename or an assignment")
        XCTAssertEqual(shown.indicator, indicator)
        let below = TranscriptBlocksPane.shownLines(
            [line("Speaker 2", at: 10, confidence: 0.6, suggested: "Alice Example", band: "applied", indicator: indicator)],
            applyAbove: 70)
        let guessed = try XCTUnwrap(below.first)
        XCTAssertEqual(guessed.who, .guess("Alice Example", percent: 60))
        XCTAssertEqual(guessed.indicator, indicator)
        let block = try XCTUnwrap(TranscriptBlock.build(from: below).first)
        XCTAssertEqual(try XCTUnwrap(block.lines.first).indicator, indicator, "the block line draws the glyph from it")
    }

    func testVoiceSourceDoesNotOverrideAGuessOrAReviewHold() throws {
        var voiced = line("Speaker 1", at: 5, confidence: 0.6, suggested: "Alice Example", band: "guess")
        voiced.nameSource = "voice"
        voiced.nameScore = 0.64
        let below = TranscriptBlocksPane.shownLines([voiced], applyAbove: 70)
        XCTAssertEqual(below.first?.who, .guess("Alice Example", percent: 60))
        XCTAssertEqual(TranscriptBlocksPane.BandCount(below), .init(guesses: 1))
        let block = try XCTUnwrap(TranscriptBlock.build(from: below).first)
        XCTAssertTrue(try XCTUnwrap(block.lines.first).marks.contains(.byVoice))
        XCTAssertEqual(block.lines.first?.voiceScore, 0.64)
        XCTAssertEqual(TranscriptBlocksPane.shownLines([voiced], applyAbove: 50).first?.who, .voice("Alice Example"))

        voiced.speakerReviewOnly = true
        for threshold in [0.0, 50.0, 90.0] {
            let held = TranscriptBlocksPane.shownLines([voiced], applyAbove: threshold)
            XCTAssertEqual(held.first?.who, .guess("Alice Example", percent: 60))
            XCTAssertEqual(TranscriptBlocksPane.BandCount(held), .init(guesses: 1))
        }
    }

    /// C15: a line an open question decides shows the guess form even above the threshold.
    func testAQuestionedLineStaysAGuess() throws {
        let shown = try XCTUnwrap(TranscriptBlocksPane.shownLines(
            [line("Speaker 2", at: 10, confidence: 0.9, suggested: "Alice Example", questioned: true, band: "applied")],
            applyAbove: 70).first)
        XCTAssertEqual(shown.who, .guess("Alice Example", percent: 90))
        XCTAssertEqual(shown.guess, true)
    }

    /// X8: the engine's unclear mark (no suggested name) and a confirmed name reach the pane unchanged.
    func testTheEnginesUnclearMarkPassesThrough() {
        let unclear = line("[unclear: \"Speaker 2\"; 1) Alice Example 2) Bob Example]", at: 10, confidence: 0.4, band: "applied")
        let confirmed = line("Alice Example", at: 20, confidence: 0.4, suggested: "Alice Example", band: "confirmed")
        XCTAssertEqual(TranscriptBlocksPane.shownLines([unclear, confirmed], applyAbove: 90), [unclear, confirmed])
    }

    /// X9: the count per band follows the threshold and leaves out lines no suggestion covers.
    func testTheBandCountFollowsTheThreshold() {
        let entries = [
            line("Alice Example", at: 1),
            line("Speaker 2", at: 2, confidence: 0.95, suggested: "Alice Example", band: "applied"),
            line("Speaker 2", at: 3, confidence: 0.75, suggested: "Bob Example", band: "applied"),
            line("Speaker 2", at: 4, confidence: 0.55, suggested: "Bob Example", band: "guess"),
            line("[unclear: \"Speaker 3\"]", at: 5, confidence: 0.3, band: "open"),
            line("Bob Example", at: 6, confidence: 0.3, suggested: "Bob Example", band: "confirmed"),
        ]
        let at70 = TranscriptBlocksPane.BandCount(TranscriptBlocksPane.shownLines(entries, applyAbove: 70))
        XCTAssertEqual(at70, .init(applied: 3, guesses: 1, open: 1))
        XCTAssertEqual(at70.words, "3 named · 1 guessed · 1 open lines")
        let at90 = TranscriptBlocksPane.BandCount(TranscriptBlocksPane.shownLines(entries, applyAbove: 90))
        XCTAssertEqual(at90.words, "2 named · 2 guessed · 1 open lines")
    }

    /// T3: the popover names the one range that set the line's name, not every range over its time.
    func testTheNamingRangeIsTheOneTheEnginePicks() throws {
        let all = try items("""
        [{"id":"i1","kind":"speaker-range","status":"rejected","fromSec":0,"toSec":60,"speaker":"Alice Example","confidence":0.8,"rules":["old-rule"]},
         {"id":"i2","kind":"speaker-range","status":"suggested","fromSec":0,"toSec":60,"speaker":"Bob Example","confidence":0.7,"rules":["other-voice"]},
         {"id":"i3","kind":"speaker-range","status":"suggested","fromSec":5,"toSec":30,"speaker":"Alice Example","confidence":0.8,"rules":["roster-solo"]},
         {"id":"i4","kind":"speaker-range","status":"suggested","fromSec":40,"toSec":50,"speaker":"Alice Example","confidence":0.8,"rules":["far-away"]}]
        """)
        let named = line("Speaker 2", at: 10, confidence: 0.8, suggested: "Alice Example", band: "applied")
        XCTAssertEqual(TranscriptBlocksPane.namingRange(of: named, in: all)?.id, "i3")
        XCTAssertNil(TranscriptBlocksPane.namingRange(of: line("Alice Example", at: 10), in: all), "no suggestion, no range")
        let evidence = TranscriptBlocksPane.lineEvidence([named, named], items: all, ruleNames: ["roster-solo": "Only one person was in the call."])
        XCTAssertEqual(evidence, ["Named by the speaker range 00:05 to 00:30. Only one person was in the call."])
        XCTAssertEqual(TranscriptBlocksPane.lineEvidence([named], items: all, ruleNames: [:]), ["Named by the speaker range 00:05 to 00:30."],
                       "before the sentences arrive the range is named, its rule ids are not shown")

        let confirmed = try items("""
        [{"id":"c1","kind":"speaker-range","status":"confirmed","fromSec":0,"toSec":60,"speaker":"Alice Example","confidence":0.8,"rules":["answer"]},
         {"id":"c2","kind":"speaker-range","status":"suggested","fromSec":0,"toSec":60,"speaker":"Alice Example","confidence":0.8,"rules":["later"]}]
        """)
        XCTAssertEqual(TranscriptBlocksPane.namingRange(of: named, in: confirmed)?.id, "c1", "a confirmed range wins")
    }

    /// w_av97ayas: the selection popover's facts are made once per selection change, outside its body, and say what the
    /// popover said when its body filtered every line and every item on each redraw.
    func testTheSelectionFactsAreMadeOnceAndSayWhatThePopoverSaid() throws {
        let all = try items("""
        [{"id":"i1","kind":"speaker-range","status":"rejected","fromSec":0,"toSec":60,"speaker":"Alice Example","confidence":0.8,"rules":["old-rule"]},
         {"id":"i3","kind":"speaker-range","status":"suggested","fromSec":5,"toSec":30,"speaker":"Alice Example","confidence":0.8,"rules":["roster-solo"]},
         {"id":"n1","kind":"note","status":"suggested","fromSec":0,"toSec":60}]
        """)
        let entries = [
            line("Speaker 2", at: 10, confidence: 0.8, suggested: "Alice Example", band: "applied"),
            line("Speaker 2", at: 20, confidence: 0.8, suggested: "Alice Example", band: "applied"),
            line("Bob Example", at: 45),
        ]
        let shown = TranscriptBlocksPane.shownLines(entries, applyAbove: 70)
        let built = TranscriptBlock.build(from: shown, durationSec: 60)
        let ids = built.flatMap(\.lines).map(\.id)
        XCTAssertEqual(ids.count, 3)
        let evidence = try JSONDecoder().decode([WindowLineEvidence].self,
                                                from: Data(#"[{"index":1,"startSec":20,"endSec":21,"callRms":0}]"#.utf8))
        var input = TranscriptSelectionFacts.Input(selection: Set(ids.prefix(2)), built: built, shown: shown, entries: entries,
                                                   evidence: evidence, items: all, ruleNames: ["roster-solo": "Only one person was in the call."])
        var cache = TranscriptSelectionFacts.Cache()
        var builds = 0
        func update(_ next: TranscriptSelectionFacts.Input?) {
            cache.update(next) { builds += 1; return TranscriptSelectionFacts.make($0) }
        }
        for _ in 0..<10 { update(input) }
        XCTAssertEqual(builds, 1)
        let facts = try XCTUnwrap(cache.facts)
        XCTAssertEqual(facts.lines.map(\.id), Array(ids.prefix(2)), "the selected lines in transcript order")
        XCTAssertEqual(facts.speakerEvidence, TranscriptBlocksPane.lineEvidence(Array(shown.prefix(2)), items: all, ruleNames: input.ruleNames),
                       "the speaker ranges taken out once give the sentences the popover gave from every item")
        XCTAssertEqual(facts.speakerEvidence, ["Named by the speaker range 00:05 to 00:30. Only one person was in the call."])
        XCTAssertEqual(facts.notes.map(\.id), [try ids.required(1)], "only the line with evidence has notes")
        XCTAssertEqual(facts.notes.first?.acoustic, ["Call level (RMS): 0.0000"])
        input.evidence = []
        update(input)
        XCTAssertEqual(builds, 2)
        XCTAssertEqual(cache.facts?.notes, [])
        input.selection = [try ids.required(2)]
        update(input)
        XCTAssertEqual(builds, 3)
        XCTAssertEqual(cache.facts?.lines.map(\.id), [try ids.required(2)])
        update(nil)
        XCTAssertNil(cache.facts)
        XCTAssertEqual(builds, 3, "closing the popover releases the input without rebuilding")
    }

    /// C2, T7: the indicator's reason in words, in the popover too.
    func testTheIndicatorSaysWhyItIsIgnored() {
        XCTAssertEqual(TranscriptLine.Indicator(names: ["Bob Example"], ignored: nil).shownText, "Bob Example")
        let stuck = TranscriptLine.Indicator(names: ["Bob Example"], ignored: "meeting-dominance").shownText
        XCTAssertTrue(stuck.contains("most of the meeting"), stuck)
        XCTAssertFalse(stuck.contains("meeting-dominance"))
        XCTAssertFalse(TranscriptLine.Indicator(names: [], ignored: "stretch-stuck").shownText.contains("stretch-stuck"))
        let lines = [line("Bob Example", at: 3, indicator: .init(names: ["Bob Example"], ignored: nil))]
        XCTAssertEqual(TranscriptBlocksPane.lineEvidence(lines, items: [], ruleNames: [:]), ["Speaking indicator: Bob Example"])
    }

    /// L21: a guessed block takes the guess style; a name or an open question does not.
    func testOnlyAGuessTakesTheGuessStyle() {
        XCTAssertTrue(TranscriptBlock(id: "b", speaker: "Speaker 2", who: .guess("Alice Example", percent: 60), lines: []).isGuess)
        XCTAssertFalse(TranscriptBlock(id: "b", speaker: "Alice Example", lines: []).isGuess)
        XCTAssertFalse(TranscriptBlock(id: "b", speaker: "[unclear: \"Speaker 2\"]", who: .open(label: "Speaker 2", candidates: []), lines: []).isGuess)
    }

    /// Window audit H2a: the speaker is one of three typed states read from the engine's fields, and the export's mark
    /// never reaches a chip, an initials badge or a person colour.
    func testSpeakerStatesComeFromTheTypedFieldsNeverFromTheMark() throws {
        let json = #"""
        [{"id":"o1","startSec":1,"speaker":"[unclear: \"Speaker 2\"; 1) Alice Example 2) Bob Example]","text":"First words.","band":"open","guess":false,"unclear":{"label":"Speaker 2","readings":["Alice Example","Bob Example"]}},
         {"id":"o2","startSec":2,"speaker":"[unclear: \"Speaker 2\"; 1) Alice Example 2) Bob Example]","text":"Second words.","band":"open","guess":false,"unclear":{"label":"Speaker 2","readings":["Alice Example","Bob Example"]}},
         {"id":"g1","startSec":3,"speaker":"[Bob Example: 63 %]","text":"Guessed words.","band":"guess","guess":true,"confidence":0.63,"suggestedSpeaker":"Bob Example"},
         {"id":"v1","startSec":4,"speaker":"[unclear: Alice Example + Bob Example]","text":"Both talk.","band":"open","guess":false,"voices":["Alice Example","Bob Example"]},
         {"id":"n1","startSec":5,"speaker":"Alice Example","text":"Named words."}]
        """#
        let lines = try JSONDecoder().decode([TranscriptLine].self, from: Data(json.utf8))
        XCTAssertEqual(lines.map(\.who), [.open(label: "Speaker 2", candidates: ["Alice Example", "Bob Example"]),
                                           .open(label: "Speaker 2", candidates: ["Alice Example", "Bob Example"]),
                                           .guess("Bob Example", percent: 63), .name("Alice Example + Bob Example"),
                                           .name("Alice Example")])
        let blocks = TranscriptBlock.build(from: TranscriptBlocksPane.shownLines(lines, applyAbove: 70))
        XCTAssertEqual(blocks.map(\.who.title), ["Who is this?", "Bob Example", "Alice Example + Bob Example", "Alice Example"],
                       "the two open lines of one question are one block")
        XCTAssertEqual(TranscriptBlock.names(blocks), ["Alice Example", "Alice Example + Bob Example", "Bob Example"],
                       "an open question takes no person colour")
        XCTAssertEqual(TranscriptAvatar.initials(try XCTUnwrap(blocks.first).who.personName), "?")
        XCTAssertEqual(TranscriptBlocksPane.BandCount(TranscriptBlocksPane.shownLines(lines, applyAbove: 70)).words,
                       "0 named · 1 guessed · 3 open lines", "mixed speakers remain visible without counting as individually assigned")

        // Drawn: the chip says "Who is this?" and the guess's percent, never the mark's words.
        let view = VStack(alignment: .leading) {
            ForEach(blocks) { block in TranscriptBlockView(block: block, heardLineID: nil, selected: [], past: false, play: { _ in }) }
        }
        .frame(width: 460).padding(12).background(Color(white: 0.12)).environment(\.colorScheme, .dark)
        let renderer = ImageRenderer(content: view)
        renderer.scale = 2
        let image = try XCTUnwrap(renderer.cgImage)
        let request = VNRecognizeTextRequest(); request.recognitionLevel = .accurate; request.usesLanguageCorrection = false
        try recognizeText(in: image, with: request)
        let text = (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: " ")
        XCTAssertTrue(text.contains("Who is this?"), text)
        XCTAssertTrue(text.contains("63 %"), text)
        XCTAssertFalse(text.contains("unclear"), text)
        XCTAssertFalse(text.contains("1)"), text)
    }

    /// M12 and M10: a line's indicator glyph shows only what the block does not say, and a service failure reads as words.
    func testTheIndicatorGlyphAndTheServiceFailureSaySomething() {
        XCTAssertFalse(TranscriptLine.Indicator(names: ["Alice Example"], ignored: nil).addsTo(speaker: "Alice Example"))
        XCTAssertFalse(TranscriptLine.Indicator(names: [], ignored: nil).addsTo(speaker: "Alice Example"))
        XCTAssertTrue(TranscriptLine.Indicator(names: ["Bob Example"], ignored: nil).addsTo(speaker: "Alice Example"))
        XCTAssertTrue(TranscriptLine.Indicator(names: ["Alice Example"], ignored: "stretch-stuck").addsTo(speaker: "Alice Example"))
        XCTAssertEqual(MeetingsService.Unavailable(reason: "refused").localizedDescription, "The Meetings service did not answer (refused)")
    }

    /// L23: the spot check's measured share, from the answered spot-check questions.
    func testTheSpotCheckRate() throws {
        XCTAssertNil(SpotCheckRate.of([]))
        let answered = try items("""
        [{"id":"q1","kind":"question","status":"confirmed","group":"spot-check","answer":"Bob Example","evidence":{"originalSpeaker":"Alice Example"}},
         {"id":"q2","kind":"question","status":"confirmed","group":"spot-check","answer":"Alice Example","evidence":{"originalSpeaker":"Alice Example"}},
         {"id":"q3","kind":"question","status":"suggested","group":"spot-check"},
         {"id":"q4","kind":"question","status":"confirmed","group":"long-stretch","answer":"Bob Example","evidence":{"originalSpeaker":"Alice Example"}}]
        """)
        let rate = try XCTUnwrap(SpotCheckRate.of(answered))
        XCTAssertEqual(rate.changed, 1)
        XCTAssertEqual(rate.answered, 2)
        XCTAssertEqual(rate.sentence, "1 of 2 answers changed the speaker (50 %)", "the pane and the Items bar say it one way")
    }
}
