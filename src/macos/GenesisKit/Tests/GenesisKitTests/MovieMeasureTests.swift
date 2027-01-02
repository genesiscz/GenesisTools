import CoreGraphics
import XCTest
@testable import GenesisKitVideo

/// The numbers that a pass over a recording reads, on made-up sound. The models themselves are Apple's.
final class MovieMeasureTests: XCTestCase {
    private let rate = SoundFrames.rate

    /// Six notes of a brass horn, each a fifth of a second: a sound that a game always plays the same way.
    private func horn(_ at: Double) -> Float {
        let notes = [440.0, 660, 880, 587, 1174, 740]
        let note = Int(at / 0.2)
        guard at >= 0, note < notes.count else { return 0 }
        let fades = 1 - 0.7 * (at / 0.2 - Double(note))
        return Float(0.2 * fades * (1...6).reduce(0.0) { $0 + sin(2 * .pi * notes[note] * Double($1) * at) / Double($1).squareRoot() })
    }

    /// A deep voice with its overtones that talks all the time, louder and softer.
    private func voice(_ at: Double) -> Float {
        let tone = (1...12).reduce(0.0) { $0 + sin(2 * .pi * 130 * Double($1) * at) / Double($1) }
        return Float(0.12 * tone * (0.6 + 0.4 * sin(2 * .pi * 3 * at)))
    }

    private func frames(sec: Double, pitch rule: PitchRule = .sound, _ sound: (Double) -> Float) throws -> [SoundFrame] {
        let samples = (0..<Int(sec * rate)).map { sound(Double($0) / rate) }
        var found: [SoundFrame] = []
        let cutter = try SoundFrames(pitch: rule)
        // In uneven blocks, as a decoder hands them over.
        for from in stride(from: 0, to: samples.count, by: 1111) {
            Array(samples[from..<min(samples.count, from + 1111)]).withUnsafeBufferPointer { block in cutter.add(block) { found.append($0) } }
        }
        return found
    }

    private func heard(_ frames: [SoundFrame], _ print: SoundPrint) throws -> MeasureTrack {
        var known = KnownSounds([print])
        for frame in frames { known.add(frame) }
        return try XCTUnwrap(known.tracks.first)
    }

    func testAKnownSoundIsFoundUnderAVoice() throws {
        let clean = SoundPrint(id: "horn", levels: try frames(sec: 1.2, horn).map(SoundPrint.bandLevels))
        let print = try XCTUnwrap(SoundPrint(id: "horn", text: clean.text), "a print that was saved can be read")
        XCTAssertEqual(print.frames, clean.frames)

        let track = try heard(frames(sec: 12) { voice($0) + horn($0 - 7) }, print)
        XCTAssertEqual(track.name, "known.horn")
        let values = track.values.map { $0 ?? 0 }
        let best = try XCTUnwrap(values.indices.max { values[$0] < values[$1] })
        XCTAssertEqual(track.fromSec + Double(best) * track.stepSec, 7, accuracy: 0.6)
        XCTAssertGreaterThan(values[best], 0.43, "from here on src/clips/lib/signals/blocks/known-sound.ts takes it")

        let without = try heard(frames(sec: 12, voice), print).values.compactMap { $0 }
        XCTAssertLessThan(without.max() ?? 0, 0.43)
        XCTAssertNil(SoundPrint(id: "horn", text: "not a print"))
    }

    func testTheRowsOfASoundSayItsLevelAndItsPitch() throws {
        var level = LevelMeasure(), pitch = PitchMeasure()
        for frame in try frames(sec: 0.6, voice) {
            level.add(frame)
            pitch.add(frame)
        }
        let voiced = pitch.row()
        XCTAssertEqual(try XCTUnwrap(voiced[0]), 130, accuracy: 3)
        XCTAssertGreaterThan(try XCTUnwrap(voiced[2]), 0.9)
        XCTAssertEqual(try XCTUnwrap(level.row()[0]), -18, accuracy: 8)

        for frame in try frames(sec: 0.6, { _ in 0 }) { pitch.add(frame) }
        let silent = pitch.row()
        XCTAssertNil(silent[0], "silence has no pitch, which is not a pitch of zero")
        XCTAssertEqual(silent[2], 0)
    }

    /// A telephone passes 300 to 3400 Hz, so the lowest line of a voice is missing, and one formant is louder than the rest.
    private func telephone(_ hz: Double) -> (Double) -> Float {
        { at in
            let lines = (Int((300 / hz).rounded(.up))...Int(3400 / hz)).map { line -> Double in
                let far = (Double(line) * hz - 4 * hz) / 90
                return (0.05 + exp(-far * far)) * sin(2 * .pi * hz * Double(line) * at + Double(line * line))
            }
            return Float(0.1 * lines.reduce(0, +))
        }
    }

    func testAVoiceOnATelephoneKeepsItsPitch() throws {
        func middle(_ rule: PitchRule) throws -> Double {
            let heard = try frames(sec: 1, pitch: rule, telephone(120)).compactMap(\.pitch).sorted()
            return try XCTUnwrap(heard.dropFirst(heard.count / 2).first)
        }
        XCTAssertEqual(try middle(.speech), 120, accuracy: 2)
        XCTAssertGreaterThan(try middle(.sound), 150, "the rule for any sound follows the formant, so this voice tests the other one")
    }

    func testSpeechIsHeardDownToSixtyHertz() throws {
        let deep: (Double) -> Float = { at in Float((1...20).reduce(0.0) { $0 + 0.05 * sin(2 * .pi * 64 * Double($1) * at) / Double($1).squareRoot() }) }
        let heard = try frames(sec: 1, pitch: .speech, deep).compactMap(\.pitch)
        XCTAssertEqual(try XCTUnwrap(heard.sorted().dropFirst(heard.count / 2).first), 64, accuracy: 1)
    }

    func testATrackSaysWhereNothingWasRead() throws {
        let even = MeasureTrack(name: "pitch", fromSec: 1.5, stepSec: 0.5, values: [120, nil, .nan]).line
        let values = try XCTUnwrap(even["values"] as? [Any])
        XCTAssertEqual(values[0] as? Double, 120)
        XCTAssertTrue(values[1] is NSNull && values[2] is NSNull)
        XCTAssertEqual(even["fromSec"] as? Double, 1.5)
        XCTAssertNil(MeasureTrack(name: "x", at: [0, 0.4], values: [1, 2]).line["fromSec"], "uneven values carry their own times")
    }

    func testAPassOverARecordingRunsOnlyWhenItIsNamed() throws {
        let plain = try XCTUnwrap(ScanRequest(["--movie", "a.mp4"]))
        XCTAssertTrue(plain.sensors.isDisjoint(with: [.listen, .watch, .print]))
        let asked = try XCTUnwrap(ScanRequest([
            "--movie", "a.mp4", "--sensors", "watch", "--measures", "face,zones", "--windows", "0.7,0,0.3,0.3;0,0,1,1",
            "--zones", "money:0.9,0.02,0.1,0.09",
        ]))
        XCTAssertEqual(asked.watch.windows, [CGRect(x: 0.7, y: 0, width: 0.3, height: 0.3), CGRect(x: 0, y: 0, width: 1, height: 1)])
        XCTAssertEqual(asked.watch.zones.map(\.id), ["money"])
        XCTAssertNotNil(PictureMeasures.named(asked.watch.measures, PictureSetup()))
        XCTAssertNil(PictureMeasures.named(["face", "smell"], PictureSetup()), "a wrong name is an error and no quiet gap")
        XCTAssertNil(ScanRequest(["--movie", "a.mp4", "--sensors", "print"]), "a print needs its stretch")
        XCTAssertNil(ScanRequest(["--movie", "a.mp4", "--sensors", "print", "--print-of", "horn,9,7"]))
    }
}
