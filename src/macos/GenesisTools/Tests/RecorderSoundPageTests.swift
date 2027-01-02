import GenesisKitEditing
import SwiftUI
import XCTest
@testable import GenesisToolsRecorder

/// The Sound tool: loudness in dB, the music under the voice, and what a choice in the mixer does.
@MainActor
final class RecorderSoundPageTests: XCTestCase {
    private func link(_ change: (inout EditProject) -> Void = { _ in }) -> (EditorModel, FakeServiceLink) {
        var project = EditProject.whole(video: "/none.mp4", durationUs: 20_000_000, width: 1920, height: 1080, cursor: nil, recording: nil)
        project.audio.music = .init(file: "/music/night-chase.mp3")
        project.audio.voiceovers = [.init(id: "v1", atUs: 2_000_000, file: "/voice/alice.wav", durationUs: 3_000_000)]
        project.audio.lanes = [.init(id: "movie-0", source: .movie, track: 0), .init(id: "v1", source: .voiceover), .init(id: "music", source: .music)]
        change(&project)
        let link = FakeServiceLink(project: project)
        return (EditorModel.on(link, store: ProjectStore(url: FileManager.default.temporaryDirectory.appendingPathComponent("sound-\(UUID().uuidString).json"))), link)
    }

    private func row(_ id: String, _ model: EditorModel) throws -> EditorSoundRow { try XCTUnwrap(model.soundRows.first { $0.id == id }) }

    func testLoudnessIsInDecibelsAndEndsAtOff() {
        XCTAssertEqual(Loudness.db(1), 0)
        XCTAssertEqual(Loudness.db(0.5), -6.02, accuracy: 0.01)
        XCTAssertEqual(Loudness.db(0), Loudness.off)
        XCTAssertEqual(Loudness.volume(Loudness.off), 0, "the end of the slider is silence and no whisper")
        XCTAssertEqual(Loudness.volume(Loudness.db(0.13)), 0.13, accuracy: 0.0001)
        XCTAssertEqual([-40, -17.7, 0, 6].map(Loudness.words), ["off", "\u{2212}18 dB", "0 dB", "+6 dB"])
    }

    func testASongThatPlaysOnceEndsWithItsFileInTheCurveAndInTheLevel() throws {
        var music = EditProject.Music(file: "/music/bed.mp3")
        XCTAssertEqual(MusicMix.stopsUs(music, fileUs: 9_000_000, lengthUs: 28_000_000), 28_000_000, "it plays again until the end")
        music.loop = false
        XCTAssertEqual(MusicMix.stopsUs(music, fileUs: 9_000_000, lengthUs: 28_000_000), 9_000_000)
        XCTAssertEqual(MusicMix.stopsUs(music, fileUs: 40_000_000, lengthUs: 28_000_000), 28_000_000)
        XCTAssertEqual(MusicMix.stopsUs(music, fileUs: nil, lengthUs: 28_000_000), 28_000_000, "its file is not read yet")
        music.startMs = 2000
        let end = MusicMix.stopsUs(music, fileUs: 9_000_000, lengthUs: 28_000_000)
        XCTAssertEqual(end, 7_000_000)
        let last = try XCTUnwrap(MusicMix.keyframes(music: music, speech: [], lengthUs: end).last)
        XCTAssertEqual(last.us, end)
        XCTAssertEqual(last.volume, 0, accuracy: 0.0001)
        XCTAssertEqual(MusicMix.gain(atUs: 12_000_000, music: music, speech: [], lengthUs: end), 0, accuracy: 0.0001)
    }

    func testAFlatLineIsExplainedOnlyWhenTheTalkHasNoGap() {
        XCTAssertTrue(MusicCurve.hasNoGap([(200_000, 19_800_000)], lengthUs: 20_000_000))
        XCTAssertFalse(MusicCurve.hasNoGap([(200_000, 9_000_000), (12_000_000, 19_800_000)], lengthUs: 20_000_000))
        XCTAssertFalse(MusicCurve.hasNoGap([(200_000, 9_000_000)], lengthUs: 20_000_000))
        XCTAssertFalse(MusicCurve.hasNoGap([], lengthUs: 20_000_000))
    }

    func testTheOlderShareReadsAsDecibelsAndGoesOnAsThem() {
        let (model, link) = link()
        XCTAssertEqual(model.project.audio.underVoiceDb, 7.96, accuracy: 0.01, "60 % less is 8 dB")
        model.setUnderVoice { $0.fadeMs = 700 }
        model.finishGesture()
        XCTAssertEqual(link.sentTags, ["ducking"])
        XCTAssertEqual(link.sentOps[0]["db"] as? Double, 8, "a new speed keeps how far it goes down")
        XCTAssertEqual(link.sentOps[0]["fadeMs"] as? Int, 700)
    }

    func testAPresetIsKnownAgainAndAMutedMusicPlaysInIt() {
        for preset in SoundPreset.all where preset.music != nil {
            var audio = EditProject.AudioSettings()
            audio.music = .init(file: "/m.mp3", volume: Loudness.volume(preset.music ?? 0))
            audio.ducking = .init(db: preset.under, fadeMs: preset.fadeMs)
            XCTAssertEqual(SoundPreset.now(audio), preset)
            audio.lanes = [.init(id: "music", source: .music, muted: true)]
            XCTAssertEqual(SoundPreset.now(audio)?.id, "none")
        }
        XCTAssertNil(SoundPreset.now(.init()), "an edit without music is in none")
        let muted = EditProject.AudioLane(id: "music", source: .music, muted: true)
        XCTAssertEqual(SoundPreset.all[0].ops(muted).first, .audioLane(.init(id: "music", muted: false)))
        XCTAssertEqual(SoundPreset.all[0].ops(nil).count, 2)
    }

    func testEachSoundIsTurnedWhereItsNumberStands() throws {
        let (model, link) = link { $0.audio.voiceovers?[0].volume = 0.5 }
        try model.setLoudness(row("movie-0", model), db: -6)
        try model.setLoudness(row("v1", model), db: 0)
        try model.setLoudness(row("music", model), db: -20)
        model.finishGesture()
        XCTAssertEqual(link.sentTags, ["audioLane", "audioLane", "music"])
        XCTAssertEqual(try XCTUnwrap(link.sentOps[0]["volume"] as? Double), 0.501, accuracy: 0.001)
        XCTAssertEqual(try XCTUnwrap(link.sentOps[1]["volume"] as? Double), 2, accuracy: 0.001, "its own half is made up for by its track")
        XCTAssertEqual(try XCTUnwrap(link.sentOps[2]["volume"] as? Double), 0.1, accuracy: 0.001)
    }

    func testAChosenSoundOpensTheToolAndDeleteTakesOnlyWhatCanGo() throws {
        let (model, link) = link(), table = ToolTable([RecorderTools.all(model)])
        for id in ["v1", "music", "movie-0"] {
            model.selection = .sound(id)
            XCTAssertEqual(model.tool, table.tool(owning: "sound")?.id)
            model.deleteSelection()
        }
        XCTAssertEqual(link.sentTags, ["unvoiceover", "music", "audioLane"])
        XCTAssertEqual(link.sentOps[1]["enabled"] as? Bool, false)
        XCTAssertEqual(link.sentOps[2]["muted"] as? Bool, true, "the sound of the movie is turned off and not lost")
        XCTAssertEqual(EditorSelection(ItemRef(kind: "sound", id: "music")), .sound("music"))
    }

    func testTheMixerSaysWhereASoundPlays() throws {
        let (model, _) = link { $0.audio.lanes?[0].mutedRanges = [.init(id: "m", startUs: 0, endUs: 1_000_000)] }
        XCTAssertEqual(try model.says(row("movie-0", model)), "1 part of it silent")
        XCTAssertEqual(try model.says(row("v1", model)), "from 0:02, 3.0 s")
        XCTAssertEqual(try model.says(row("music", model)), "to the end of the movie")
        XCTAssertEqual(try row("music", model).title, "night-chase")
        XCTAssertEqual(try row("v1", model).title, "alice")
    }

    func testTheMusicAloneIsAsLoudAsTheEditSetsIt() {
        XCTAssertEqual(AudioPreviewPlayer.volume(of: .init(file: "/m.mp3", volume: 0.05)), 0.05, accuracy: 0.0001)
        XCTAssertEqual(AudioPreviewPlayer.volume(of: .init(file: "/m.mp3", volume: 0)), 0)
    }

    func testTheSpokenPartsAreWalkedAgainOnlyWhenWhatMakesThemChanged() {
        let (model, _) = link(), spoken = SpokenParts()
        let first = spoken.parts(lines: [], project: model.project)
        XCTAssertEqual(first.map(\.fromUs), [2_000_000], "the voiceover")
        var project = model.project
        project.audio.volume = 0.5
        _ = spoken.parts(lines: [], project: project)
        XCTAssertEqual(spoken.walks, 1, "another tick, and a loudness that moves no part")
        project.audio.voiceovers?[0].atUs = 6_000_000
        XCTAssertEqual(spoken.parts(lines: [], project: project).map(\.fromUs), [6_000_000])
        XCTAssertEqual(spoken.walks, 2)
    }

    func testTheLoudnessOfTheMovieStandsInItsFieldWithItsUnitAndReadsBack() {
        XCTAssertEqual(Loudness.lufsWords(-16), "\u{2212}16 LUFS")
        let number = InspectorRow.Number(-16, in: -30 ... -8, step: 0.5, words: Loudness.lufsWords) { _ in }
        XCTAssertEqual(number.shownTimes, 1, "the number in the words is the number")
        XCTAssertEqual(InspectorNumberField.read("\u{2212}14 LUFS"), -14)
    }

}
