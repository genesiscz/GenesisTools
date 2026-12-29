import AVFoundation
import XCTest
@testable import GenesisToolsRecorder

/// A made movie flashes white and clicks at the same moments. Whatever the speeds of its parts are, a viewer of the export
/// has to hear each click with its flash. With one track for normal and changed parts such a sound came up to 80 ms late,
/// a sound in one piece at most 11.
final class RecorderChangedSpeedSoundTests: XCTestCase {
    private static let seconds = 9
    /// Seconds of the source; all of them lie on a picture of the export at every speed used here.
    private static let moments: [Double] = [0.5, 1.5, 2, 2.5, 3.5, 4, 4.5, 4.9, 5.5, 6.5, 7, 7.5, 8.5]

    private struct Part {
        let name: String, from: Double, to: Double, speed: Double, start: Double
        func holds(_ moment: Double) -> Bool { moment > from && moment < to }
        func plays(_ moment: Double) -> Double { start + (moment - from) / speed }
    }

    /// Normal, half speed, normal, double speed, normal. The edit begins inside the movie, as most of them do.
    private static let parts: [Part] = {
        var at = 0.0
        return [("before", 1.0, 3.0, 1.0), ("slowed", 3, 5, 0.5), ("after slowed", 5, 6, 1), ("fast", 6, 8, 2), ("after fast", 8, 9, 1)].map {
            defer { at += ($0.2 - $0.1) / $0.3 }
            return Part(name: $0.0, from: $0.1, to: $0.2, speed: $0.3, start: at)
        }
    }()

    private func folder() throws -> URL {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("changed-speed-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        addTeardownBlock { try FileManager.default.removeItem(at: url) }
        return url
    }

    /// Only a changed speed brings the second track. Both have the same level, and a muted lane has neither.
    func testOnlyAChangedSpeedMakesASecondTrackWithTheSameLevels() async throws {
        let source = try folder().appendingPathComponent("flashes.mov")
        try await FlashClickMovie(moments: Self.moments, seconds: 2).write(to: source)
        var project = EditProject.whole(video: source.path, durationUs: 2_000_000, width: FlashClickMovie.side, height: FlashClickMovie.side,
                                        cursor: nil, recording: nil)
        func inputs() async throws -> [AVAudioMixInputParameters] {
            let rendered = try await EditRenderer.render(project: project, asset: AVURLAsset(url: source),
                                                         zoom: ZoomState(project: project, cursor: nil), maxHeight: FlashClickMovie.side)
            let mix = rendered.audioMix?.inputParameters ?? []
            XCTAssertEqual(rendered.composition.tracks(withMediaType: .audio).count, mix.count)
            return mix
        }
        project.clips = [.init(id: "a", fromUs: 0, toUs: 1_000_000), .init(id: "b", fromUs: 1_200_000, toUs: 2_000_000)]
        let plain = try await inputs()
        XCTAssertEqual(plain.count, 1)
        XCTAssertNil(plain.first?.audioTimePitchAlgorithm)

        project.clips[1].speed = 0.5
        project.audio.volume = 0.5
        project.audio.lanes = [.init(id: "movie", source: .movie, track: 0)]
        let slowed = try await inputs()
        XCTAssertEqual(slowed.map(\.audioTimePitchAlgorithm), [nil, .spectral])
        for input in slowed {
            var from: Float = -1, to: Float = -1, range = CMTimeRange.zero
            XCTAssertTrue(input.getVolumeRamp(for: CMTime(value: 1, timescale: 2), startVolume: &from, endVolume: &to, timeRange: &range))
            XCTAssertEqual(from, 0.5, accuracy: 0.001)
        }
        project.audio.lanes?[0].muted = true
        let muted = try await inputs()
        XCTAssertTrue(muted.isEmpty)
    }

    func testEachClickIsHeardWithItsFlashBeforeInsideAndAfterAChangedSpeed() async throws {
        let dir = try folder(), source = dir.appendingPathComponent("flashes.mov")
        try await FlashClickMovie(moments: Self.moments, seconds: Self.seconds).write(to: source)
        var project = EditProject.whole(video: source.path, durationUs: Int64(Self.seconds) * 1_000_000, width: FlashClickMovie.side, height: FlashClickMovie.side,
                                        cursor: nil, recording: nil)
        project.clips = Self.parts.enumerated().map { index, part in
            .init(id: "c\(index)", fromUs: Int64(part.from * 1_000_000), toUs: Int64(part.to * 1_000_000), speed: part.speed)
        }
        let out = dir.appendingPathComponent("out.mp4")
        _ = try await EditExporter.export(project: project, to: out) { _ in }
        let movie = AVURLAsset(url: out)
        let flashes = try await FlashClickMovie.flashTimes(movie), samples = try await FlashClickMovie.sound(movie)
        let kept = Self.moments.filter { moment in Self.parts.contains { $0.holds(moment) } }
        XCTAssertEqual(flashes.count, kept.count, "a flash is missing: \(flashes)")
        XCTAssertEqual(Double(samples.count) / Double(FlashClickMovie.rate), 9, accuracy: 0.03, "the sound is not as long as the picture")

        for part in Self.parts {
            var late: [Double] = []
            for moment in Self.moments where part.holds(moment) {
                let expected = part.plays(moment)
                let flash = try XCTUnwrap(flashes.min { abs($0 - expected) < abs($1 - expected) })
                XCTAssertEqual(flash, expected, accuracy: 0.001, "the flash of \(moment) s, \(part.name)")
                let heard = FlashClickMovie.click(near: expected, within: part.speed > 1 ? 0.12 : 0.2, in: samples)
                let ms = (try XCTUnwrap(heard, "no click for the flash of \(moment) s, \(part.name)") - flash) * 1000
                late.append(ms)
                // The stretch of a fast part works in grains, so one click there can miss its place by some milliseconds.
                XCTAssertEqual(ms, 0, accuracy: part.speed > 1 ? 10 : 2, "the click of \(moment) s, \(part.name)")
            }
            print("changed speed: \(part.name) x\(part.speed), click after flash in ms: \(late.map { String(format: "%.1f", $0) })")
            XCTAssertEqual(late.reduce(0, +) / Double(max(1, late.count)), 0, accuracy: 2, "the mean of the part \(part.name)")
        }
    }
}
