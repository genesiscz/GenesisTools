import AppKit
import Foundation
import GenesisKit
import GenesisKitTestSupport
import SwiftUI
import Vision
import XCTest
@testable import GenesisToolsMeetings

/// The Speakers page's voice pass card (`global.speakerLabels.voice.compute`): what it reads from the config, the
/// worker count `auto` means, what each choice writes, and that the card draws the measured costs in words.
@MainActor
final class MeetingsVoiceSettingsTests: XCTestCase {
    private func raw(_ json: String) throws -> JSONValue {
        try JSONDecoder().decode(JSONValue.self, from: Data(json.utf8))
    }

    func testCorrectionDraftsStayOffUntilRequestedAndWriteOnlyTheEngineKey() throws {
        let custom = try raw(#"{"global":{"speakerLabels":{"voice":{"prepareCorrectionDrafts":true}}}}"#)
        let malformed = try raw(#"{"global":{"speakerLabels":{"voice":{"prepareCorrectionDrafts":"true"}}}}"#)
        XCTAssertFalse(MeetingsVoiceCompute(raw: nil).prepareCorrectionDrafts)
        XCTAssertFalse(MeetingsVoiceCompute(raw: malformed).prepareCorrectionDrafts)
        let loaded = MeetingsVoiceCompute(raw: custom)
        XCTAssertTrue(loaded.prepareCorrectionDrafts)
        var keys: [String] = []
        var values: [Bool] = []
        let card = MeetingsVoiceLibraryCard(config: loaded) { path, value in
            keys.append(path.joined(separator: "."))
            if let on = value as? Bool { values.append(on) }
        }
        card.chooseCorrectionDrafts(false)
        card.chooseCorrectionDrafts(true)
        XCTAssertEqual(keys, Array(repeating: "global.speakerLabels.voice.prepareCorrectionDrafts", count: 2))
        XCTAssertEqual(values, [false, true])

        let view = card.frame(width: 680).padding(12).background(Color(white: 0.12))
            .environment(\.colorScheme, .dark).environment(\.nativeSettingsTheme, .graphite)
        let renderer = ImageRenderer(content: view)
        renderer.scale = 2
        let image = try XCTUnwrap(renderer.cgImage)
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.usesLanguageCorrection = false
        try recognizeText(in: image, with: request)
        let text = (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: " ")
        XCTAssertTrue(text.contains("Prepare correction drafts"), text)
        XCTAssertTrue(text.contains("earlier meetings"), text)
    }

    func testSampleScopeAndOutlierThresholdComeFromTheSameSpeakerConfig() throws {
        let custom = try raw(#"{"global":{"speakerLabels":{"voice":{"sampleScope":"project","outlierBelow":0.63}}}}"#)
        let loaded = MeetingsVoiceCompute(raw: custom)
        XCTAssertEqual(loaded.sampleScope, "project")
        XCTAssertEqual(loaded.outlierBelow, 0.63)
        XCTAssertEqual(MeetingsVoiceCompute(raw: nil).sampleScope, "all")
        XCTAssertEqual(MeetingsVoiceCompute(raw: nil).outlierBelow, 0.5)
        var writes = [String: String]()
        let card = MeetingsVoiceLibraryCard(config: loaded) { path, value in writes[path.joined(separator: ".")] = "\(value)" }
        card.chooseScope("all")
        card.chooseThreshold(-0.12)
        XCTAssertEqual(writes, ["global.speakerLabels.voice.sampleScope": "all", "global.speakerLabels.voice.outlierBelow": "-0.12"])
    }

    /// w_x5qig18n: the voice support on seat lines is a switch on the Speakers page, not only `tools meetings config set`.
    func testSeatLineSupportReadsItsDefaultAndWritesTheVoiceSetting() throws {
        XCTAssertTrue(MeetingsVoiceNaming(raw: nil).supportOnSeatLines, "the engine's default is on")
        let off = try raw(#"{"global":{"speakerLabels":{"voice":{"supportOnSeatLines":false}}}}"#)
        XCTAssertFalse(MeetingsVoiceNaming(raw: off).supportOnSeatLines)
        var writes = [String: String]()
        let card = MeetingsVoiceNamingCard(naming: MeetingsVoiceNaming(raw: off)) { path, value in
            writes[path.joined(separator: ".")] = "\(value)"
        }
        card.chooseSupport(true)
        XCTAssertEqual(writes, ["global.speakerLabels.voice.supportOnSeatLines": "true"])
    }

    /// w_nlur2jf0: the never-shown-speaking exception is a switch on the Speakers page, on by default as in the engine.
    func testNeverShownSpeakingSkipReadsItsDefaultAndWritesTheVoiceSetting() throws {
        XCTAssertTrue(MeetingsVoiceNaming(raw: nil).skipUnsampledNeverSpeaking, "the engine's default is on")
        let off = try raw(#"{"global":{"speakerLabels":{"voice":{"skipUnsampledNeverSpeaking":false}}}}"#)
        XCTAssertFalse(MeetingsVoiceNaming(raw: off).skipUnsampledNeverSpeaking)
        var writes = [String: String]()
        let card = MeetingsVoiceNamingCard(naming: MeetingsVoiceNaming(raw: off)) { path, value in
            writes[path.joined(separator: ".")] = "\(value)"
        }
        card.chooseSkipNeverSpeaking(true)
        XCTAssertEqual(writes, ["global.speakerLabels.voice.skipUnsampledNeverSpeaking": "true"])
    }

    /// The agreeing-evidence settings are controls on the Speakers page: they read the engine's defaults, refuse what the
    /// config refuses, and each control writes its own key, as the config spells it.
    func testAgreeingEvidenceControlsReadTheirDefaultsAndWriteEachKey() throws {
        let defaults = MeetingsSpeakerEvidence(raw: nil)
        XCTAssertTrue(defaults.countsAgreementTogether, "fusion.mode defaults to independent")
        XCTAssertEqual(defaults.voiceMargin, 0.15)
        XCTAssertEqual(defaults.retire, .calibration)
        XCTAssertEqual(MeetingsSpeakerEvidence(raw: try raw(#"{"global":{"language":"cs"}}"#)), defaults,
                       "a config written before the keys reads as the defaults")

        let set = try raw(#"{"global":{"speakerLabels":{"fusion":{"mode":"off","voiceMargin":0.3},"seat":{"retire":"contradicted"}}}}"#)
        let read = MeetingsSpeakerEvidence(raw: set)
        XCTAssertFalse(read.countsAgreementTogether)
        XCTAssertEqual(read.voiceMargin, 0.3)
        XCTAssertEqual(read.retire, .contradicted)

        let wrong = try raw(#"{"global":{"speakerLabels":{"fusion":{"mode":"sometimes","voiceMargin":1.5},"seat":{"retire":"never"}}}}"#)
        XCTAssertEqual(MeetingsSpeakerEvidence(raw: wrong), defaults, "a value the config refuses reads as the default")

        var writes = [String: String]()
        func card(_ evidence: MeetingsSpeakerEvidence) -> MeetingsSpeakerEvidenceCard {
            MeetingsSpeakerEvidenceCard(evidence: evidence) { path, value in writes[path.joined(separator: ".")] = "\(value)" }
        }
        XCTAssertFalse(card(read).voiceMarginEnabled, "the lead is greyed out while agreement is not counted together")
        XCTAssertTrue(card(defaults).voiceMarginEnabled)
        card(read).chooseCounting(true)
        XCTAssertEqual(writes, ["global.speakerLabels.fusion.mode": "independent"])
        card(defaults).chooseCounting(false)
        XCTAssertEqual(writes["global.speakerLabels.fusion.mode"], "off")
        // Three steps of 0.05 from the slider's lower bound: the saved number is 0.15, not 0.15000000000000002.
        card(defaults).chooseVoiceMargin(3 * 0.05)
        card(defaults).chooseVoiceMargin(1.5)
        card(defaults).chooseRetire(.contradicted)
        XCTAssertEqual(writes, [
            "global.speakerLabels.fusion.mode": "off",
            "global.speakerLabels.fusion.voiceMargin": "0.15",
            "global.speakerLabels.seat.retire": "contradicted",
        ])
        XCTAssertEqual(MeetingsSpeakerEvidence.Retire.allCases.map(\.rawValue), ["calibration", "contradicted"],
                       "the two values SEAT_RETIRE_MODES holds")
    }

    /// The evidence card draws its title, its three rows and the lead's value; the lead is the only row that dims.
    func testTheEvidenceCardDrawsItsRowsWithTheirDefaults() throws {
        let view = MeetingsSpeakerEvidenceCard(evidence: MeetingsSpeakerEvidence(raw: nil)) { _, _ in }
            .frame(width: 680).padding(12).background(Color(white: 0.12)).environment(\.colorScheme, .dark)
            .environment(\.nativeSettingsTheme, .graphite)
        let renderer = ImageRenderer(content: view)
        renderer.scale = 2
        let image = try XCTUnwrap(renderer.cgImage)
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.usesLanguageCorrection = false
        try recognizeText(in: image, with: request)
        let text = (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: "\n")
        for word in ["Combining evidence", "Count agreeing evidence together", "Lead a voice match needs", "0.15",
                     "Replace an older seat name", "Always, when calibration moves the line"] {
            XCTAssertTrue(text.contains(word), "drawn: \(word) in\n\(text)")
        }
    }

    /// w_pg962cdp: the five voice exclusion settings read the engine's defaults, refuse values the config refuses, and
    /// each control writes its own key under `global.speakerLabels.voice.exclusion`.
    func testVoiceExclusionReadsItsDefaultsAndWritesEachKey() throws {
        XCTAssertEqual(MeetingsVoiceNaming(raw: nil).exclusion, MeetingsVoiceNaming.Exclusion())
        let set = try raw(#"""
        {"global":{"speakerLabels":{"voice":{"exclusion":{"enabled":false,"margin":0.3,"maxConfidence":0.5,"minLines":5,"coherence":0.9}}}}}
        """#)
        XCTAssertEqual(MeetingsVoiceNaming(raw: set).exclusion,
                       .init(enabled: false, margin: 0.3, maxConfidence: 0.5, minLines: 5, coherence: 0.9))
        let wrong = try raw(#"{"global":{"speakerLabels":{"voice":{"exclusion":{"margin":3,"maxConfidence":1.5,"minLines":1e300}}}}}"#)
        let read = MeetingsVoiceNaming(raw: wrong).exclusion
        XCTAssertEqual(read.margin, 0.15)
        XCTAssertEqual(read.maxConfidence, 0.69)
        XCTAssertEqual(read.minLines, MeetingsVoiceNaming.Exclusion.maxLines, "a huge count is clamped, never a trap")

        let many = try raw(#"{"global":{"speakerLabels":{"voice":{"exclusion":{"minLines":5000}}}}}"#)
        XCTAssertEqual(MeetingsVoiceNaming(raw: many).exclusion.minLines, 5000, "a saved count shows as it is")

        // The controls the card draws: each shows its own key's value and writes that key.
        var writes = [String: String]()
        let card = MeetingsVoiceNamingCard(naming: MeetingsVoiceNaming(raw: set)) { path, value in
            writes[path.joined(separator: ".")] = "\(value)"
        }
        let sliders = MeetingsVoiceNamingCard.exclusionSliders
        XCTAssertEqual(sliders.map(\.key), ["margin", "maxConfidence", "coherence"], "three sliders, in the card's order")
        let configured: [String: Double] = ["margin": 0.3, "maxConfidence": 0.5, "coherence": 0.9]
        for slider in sliders {
            XCTAssertEqual(card.naming.exclusion[keyPath: slider.value], configured[slider.key], "\(slider.key) shows its own value")
        }
        XCTAssertFalse(card.exclusionEnabled.wrappedValue)
        XCTAssertEqual(card.exclusionMinLines.wrappedValue, 5)
        card.exclusionEnabled.wrappedValue = true
        card.exclusionMinLines.wrappedValue = 4
        let committed: [String: Double] = ["margin": 0.4, "maxConfidence": 0.6, "coherence": 0.7]
        for slider in sliders { card.commit(slider, committed[slider.key] ?? 0) }
        XCTAssertEqual(writes, [
            "global.speakerLabels.voice.exclusion.enabled": "true",
            "global.speakerLabels.voice.exclusion.minLines": "4",
            "global.speakerLabels.voice.exclusion.margin": "0.4",
            "global.speakerLabels.voice.exclusion.maxConfidence": "0.6",
            "global.speakerLabels.voice.exclusion.coherence": "0.7",
        ])
    }

    func testRoomDeviceThresholdReadsAndWritesTheSeatSetting() throws {
        let config = try raw(#"{"global":{"speakerLabels":{"seat":{"deviceOfferMinMeetings":7}}}}"#)
        var writes: [String: Int] = [:]
        let card = RoomDeviceSettingsCard(raw: config) { path, value in writes[path.joined(separator: ".")] = value }
        XCTAssertEqual(card.minimum, 7)
        XCTAssertEqual(RoomDeviceSettingsCard(raw: nil, set: { _, _ in }).minimum, 2)
        card.choose(4)
        card.choose(0)
        XCTAssertEqual(writes, ["global.speakerLabels.seat.deviceOfferMinMeetings": 4])
    }

    func testTheCardReadsTheConfigAndADefaultForAMissingBlock() throws {
        XCTAssertEqual(MeetingsVoiceCompute(raw: nil), MeetingsVoiceCompute(priority: .normal, workers: nil),
                       "no settings read yet: normal and auto")
        XCTAssertEqual(MeetingsVoiceCompute(raw: try raw(#"{"global":{"language":"cs"}}"#)), MeetingsVoiceCompute(),
                       "a config written before the block reads as the defaults")
        let set = try raw(#"{"global":{"speakerLabels":{"voice":{"compute":{"priority":"background","workers":3}}}}}"#)
        XCTAssertEqual(MeetingsVoiceCompute(raw: set), MeetingsVoiceCompute(priority: .background, workers: 3))
        let auto = try raw(#"{"global":{"speakerLabels":{"voice":{"compute":{"priority":"normal","workers":"auto"}}}}}"#)
        XCTAssertEqual(MeetingsVoiceCompute(raw: auto).workers, nil, "\"auto\" is no fixed number")
    }

    func testAutoIsWhatTheEngineCountsAndTheWindowKeepsNoCopyOfTheRule() async throws {
        // The service's own answer (the protocol fixture, from a fixed CPU sample of 2.6 idle of 12 performance cores).
        let fixture = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("meetings/lib/service/__fixtures__/meetings-protocol.json")
        let root = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: fixture)) as? [String: Any])
        let example = try XCTUnwrap((root["examples"] as? [[String: Any]])?.first { $0["method"] as? String == "voices.workers" })
        let reply = try XCTUnwrap((example["reply"] as? [String: Any])?["result"])
        let workers = try JSONDecoder().decode(MeetingsAPI.VoicesWorkers.Result.self,
                                               from: JSONSerialization.data(withJSONObject: reply))
        XCTAssertEqual(workers.auto, 2)
        let noService = await MeetingsVoiceCompute.autoWorkersNow(service: nil)
        XCTAssertNil(noService, "no service: no number, never a guess of the window's own")
        XCTAssertEqual(MeetingsVoicePassCard.autoDetail(now: nil),
                       "Auto uses the cores that are idle when the pass starts (at most 4), so a busy Mac gets one worker.")
        let source = try String(contentsOf: URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Sources/Parts/Meetings/Settings/MeetingsSpeakersPage.swift"), encoding: .utf8)
        XCTAssertFalse(source.contains("getloadavg"), "the page keeps no copy of the engine's rule")
    }

    func testEachChoiceWritesTheConfigPathItShows() throws {
        var writes: [(String, String)] = []
        func card(_ compute: MeetingsVoiceCompute) -> MeetingsVoicePassCard {
            MeetingsVoicePassCard(compute: compute, autoNow: 2) { path, value in writes.append((path.joined(separator: "."), "\(value)")) }
        }
        let path = "global.speakerLabels.voice.compute.workers"
        card(MeetingsVoiceCompute()).chooseWorkers("fixed")
        XCTAssertEqual(writes.last?.0, path)
        XCTAssertEqual(writes.last?.1, "2", "a fixed number starts at what auto means now")
        card(MeetingsVoiceCompute(workers: 5)).chooseWorkers("fixed")
        XCTAssertEqual(writes.count, 1, "picking the fixed number again keeps the saved one")
        card(MeetingsVoiceCompute(workers: 5)).chooseWorkers("auto")
        XCTAssertEqual(writes.last?.0, path)
        XCTAssertEqual(writes.last?.1, "auto")
        let priority = "global.speakerLabels.voice.compute.priority"
        card(MeetingsVoiceCompute()).choosePriority(MeetingsVoiceCompute.Priority.background.rawValue)
        XCTAssertEqual(writes.last?.0, priority)
        XCTAssertEqual(writes.last?.1, "background")
        card(MeetingsVoiceCompute(priority: .background)).choosePriority(MeetingsVoiceCompute.Priority.normal.rawValue)
        XCTAssertEqual(writes.last?.0, priority)
        XCTAssertEqual(writes.last?.1, "normal")
        XCTAssertEqual(MeetingsVoiceCompute(raw: try raw(#"{"global":{"speakerLabels":{"voice":{"compute":{"priority":"background"}}}}}"#)).priority,
                       .background, "what the choice writes reads back as the choice")
        XCTAssertEqual(MeetingsVoicePassCard.autoDetail(now: 1),
                       "Auto uses the cores that are idle when the pass starts (at most 4), so a busy Mac gets one worker. "
                           + "Right now that is 1 worker; it changes with the load.")
    }

    func testTheCardExplainsEachPriorityWithItsMeasuredCost() throws {
        XCTAssertTrue(MeetingsVoicePassCard.normalDetail.contains("about 90 CPU seconds for a one-hour meeting"))
        XCTAssertTrue(MeetingsVoicePassCard.backgroundDetail.contains("32 minutes and 251 CPU seconds"))
        for (compute, expected) in [(MeetingsVoiceCompute(), ["Voice pass", "Normal", "90 CPU seconds", "Auto", "1 worker"]),
                                    (MeetingsVoiceCompute(priority: .background, workers: 6),
                                     // The number itself sits in an AppKit field, which an offscreen render leaves out.
                                     ["In the background", "251 CPU seconds", "A fixed number", "Number of workers", "workers"])] {
            let view = MeetingsVoicePassCard(compute: compute, autoNow: 1) { _, _ in }
                .frame(width: 680).padding(12).background(Color(white: 0.12)).environment(\.colorScheme, .dark)
                // A glass card draws nothing in an offscreen render; the Settings window's solid theme does.
                .environment(\.nativeSettingsTheme, .graphite)
            let renderer = ImageRenderer(content: view)
            renderer.scale = 2
            let image = try XCTUnwrap(renderer.cgImage)
            let request = VNRecognizeTextRequest()
            request.recognitionLevel = .accurate
            request.usesLanguageCorrection = false
            try recognizeText(in: image, with: request)
            let text = (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: "\n")
            for word in expected {
                XCTAssertTrue(text.contains(word), "drawn: \(word) in\n\(text)")
            }
        }
    }
}
