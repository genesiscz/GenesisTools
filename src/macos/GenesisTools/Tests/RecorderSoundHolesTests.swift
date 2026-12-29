import AVFoundation
import GenesisKit
import XCTest
@testable import GenesisToolsRecorder

/// A loader or a recorder can lose a stretch of a movie, and only the times of the file say so. AVFoundation plays such a
/// sound packed, so a clip of 22 s came with 18 s of sound that ran up to 4 s early. A made movie flashes white and clicks
/// at the same moments, stretches of it are left out, and what is left has to be heard with its flash.
final class RecorderSoundHolesTests: XCTestCase {
    private static let seconds = 9
    private static let moments = (0..<18).map { 0.25 + Double($0) / 2 }

    private struct Case {
        let name: String
        var sound: [Range<Double>] = []
        var picture: [Range<Double>] = []
    }

    /// No hole touches a click or a flash.
    private static let cases = [
        Case(name: "in the sound", sound: [2..<3.6, 6.1..<7]),
        Case(name: "in the picture", picture: [2..<3.6, 6.1..<7]),
        Case(name: "in both", sound: [2.05..<3.65, 6.1..<7], picture: [2..<3.6, 6.1..<7]),
        Case(name: "at the start of the sound", sound: [0..<1.6]),
        Case(name: "at the start of the picture", picture: [0..<1.6]),
        Case(name: "at the end of the sound", sound: [7..<9]),
        Case(name: "at the end of the picture", picture: [7..<9]),
        Case(name: "of one packet", sound: [4..<4.02]),
    ]

    private func folder() throws -> URL {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("sound-holes-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        addTeardownBlock { try FileManager.default.removeItem(at: url) }
        return url
    }

    /// The movie without a hole takes the writer nine seconds, so all tests cut their own from one.
    private static let wholeFile = FileManager.default.temporaryDirectory.appendingPathComponent("sound-holes-whole-\(UUID().uuidString).mov")
    private static let whole = Task { try await FlashClickMovie(moments: moments, seconds: seconds).write(to: wholeFile) }

    override class func tearDown() {
        try? FileManager.default.removeItem(at: wholeFile)
        super.tearDown()
    }

    private func made(_ holes: Case, in dir: URL) async throws -> URL {
        try await Self.whole.value
        let url = dir.appendingPathComponent("\(UUID().uuidString).mov")
        try await FlashClickMovie.copy(Self.wholeFile, to: url, withoutSound: holes.sound, withoutPicture: holes.picture)
        return url
    }

    private func project(_ source: URL) -> EditProject {
        EditProject.whole(video: source.path, durationUs: Int64(Self.seconds) * 1_000_000, width: FlashClickMovie.side, height: FlashClickMovie.side,
                          cursor: nil, recording: nil)
    }

    private func isMissing(_ moment: Double, in holes: [Range<Double>]) -> Bool { holes.contains { $0.contains(moment) } }

    /// Each flash and each click that the file still has comes at its own second, and in a hole of the sound nothing is heard.
    private func check(_ holes: Case, flashes: [Double], samples: [Float], where place: String) {
        let seen = Self.moments.filter { !isMissing($0, in: holes.picture) }
        XCTAssertEqual(flashes.count, seen.count, "\(place), a hole \(holes.name): the flashes are \(flashes)")
        for (flash, moment) in zip(flashes, seen) { XCTAssertEqual(flash, moment, accuracy: 0.001, "\(place), a hole \(holes.name): a flash") }
        var late: [Double] = []
        for moment in Self.moments {
            let heard = FlashClickMovie.click(near: moment, within: 0.2, in: samples)
            guard !isMissing(moment, in: holes.sound) else {
                XCTAssertNil(heard, "\(place), a hole \(holes.name): something is heard at \(moment) s")
                continue
            }
            guard let heard else { XCTFail("\(place), a hole \(holes.name): no click at \(moment) s"); continue }
            late.append((heard - moment) * 1000)
            XCTAssertEqual(late.last ?? 0, 0, accuracy: 2, "\(place), a hole \(holes.name): the click of \(moment) s")
        }
        print("holes: \(place), \(holes.name), \(flashes.count) flashes, \(late.count) clicks, late in ms: \(late.map { String(format: "%.1f", $0) })")
    }

    func testEachClickIsHeardWithItsFlashBesideAHole() async throws {
        let dir = try folder()
        for holes in Self.cases {
            let source = try await made(holes, in: dir)
            let out = dir.appendingPathComponent("\(UUID().uuidString).mp4")
            _ = try await EditExporter.export(project: project(source), to: out) { _ in }
            let movie = AVURLAsset(url: out)
            let samples = try await FlashClickMovie.sound(movie)
            check(holes, flashes: try await FlashClickMovie.flashTimes(movie), samples: samples, where: "export")
            let length = try await movie.load(.duration).seconds
            XCTAssertEqual(length, Double(Self.seconds), accuracy: 0.03, "a hole \(holes.name): the export is \(length) s long")
        }
    }

    /// The preview plays the same composition as the export draws, in the Mac's own player.
    func testThePreviewPlaysTheSoundWithItsHoles() async throws {
        let dir = try folder(), holes = Self.cases[2], source = try await made(holes, in: dir), edit = project(source)
        let rendered = try await EditRenderer.render(project: edit, asset: AVURLAsset(url: source), zoom: ZoomState(project: edit, cursor: nil),
                                                     maxHeight: FlashClickMovie.side)
        check(holes, flashes: try await FlashClickMovie.flashTimes(rendered.composition), samples: try await FlashClickMovie.sound(rendered.composition),
              where: "preview")
    }

    /// A slowed clip that has the hole inside, between two at normal speed.
    func testASlowedPartKeepsItsClicksOverAHole() async throws {
        let dir = try folder(), source = try await made(Case(name: "in the sound", sound: [2.9..<3.7]), in: dir)
        var edit = project(source)
        edit.clips = [.init(id: "a", fromUs: 1_000_000, toUs: 2_000_000), .init(id: "b", fromUs: 2_000_000, toUs: 5_000_000, speed: 0.5),
                      .init(id: "c", fromUs: 5_000_000, toUs: 8_000_000)]
        let out = dir.appendingPathComponent("slowed.mp4")
        _ = try await EditExporter.export(project: edit, to: out) { _ in }
        let samples = try await FlashClickMovie.sound(AVURLAsset(url: out))
        var late: [String] = []
        for moment in Self.moments where moment > 1 && moment < 8 && !(2.9..<3.7).contains(moment) {
            let expected = moment < 2 ? moment - 1 : moment < 5 ? 1 + (moment - 2) * 2 : moment + 2
            let heard = try XCTUnwrap(FlashClickMovie.click(near: expected, within: 0.2, in: samples), "no click of \(moment) s")
            late.append(String(format: "%.1f", (heard - expected) * 1000))
            XCTAssertEqual(heard, expected, accuracy: 0.002, "the click of \(moment) s")
        }
        print("holes: slowed, late in ms: \(late)")
    }

    /// The last packet stands alone behind a hole, and it is silent with the hole: the track has to stay as long.
    func testAHoleUpToTheEndKeepsTheLengthOfTheSound() async throws {
        let dir = try folder()
        var reached = 0
        // Where the last packet begins depends on the encoder, so the hole ends at a few places around it.
        for last in [8.99, 9.0, 9.01, 9.02] {
            let source = AVURLAsset(url: try await made(Case(name: "up to the last packet", sound: [7..<last]), in: dir))
            let tracks = try await source.loadTracks(withMediaType: .audio), track = try XCTUnwrap(tracks.first)
            let holes = try await SoundHoles.ranges(of: track), before = try await track.load(.timeRange)
            print("holes: up to \(last), the track ends at \(before.end.seconds), the holes end at \(holes.map(\.end.seconds))")
            guard let end = holes.last?.end, end >= before.end else { continue }
            reached += 1
            let filled = try await SoundHoles.filled(source)
            let sounds = try await filled.loadTracks(withMediaType: .audio)
            let after = try await XCTUnwrap(sounds.first).load(.timeRange)
            XCTAssertEqual(after.end.seconds, before.end.seconds, accuracy: 0.001, "up to \(last)")
        }
        XCTAssertGreaterThan(reached, 0, "no hole reaches the end, so this says nothing")
    }

    /// The repair of an open-GOP movie writes the file anew, and a hole that it forgets is lost for good.
    func testARewrittenMovieKeepsItsHoles() async throws {
        let dir = try folder(), source = AVURLAsset(url: try await made(Self.cases[0], in: dir)), copy = dir.appendingPathComponent("rewritten.mov")
        try await OpenGOPRepair.rewrite(asset: source, to: copy, type: .mov)
        let rewritten = AVURLAsset(url: copy)
        let sounds = try await (source.loadTracks(withMediaType: .audio), rewritten.loadTracks(withMediaType: .audio))
        let before = try await SoundHoles.ranges(of: XCTUnwrap(sounds.0.first)), after = try await SoundHoles.ranges(of: XCTUnwrap(sounds.1.first))
        XCTAssertEqual(before.count, 2)
        XCTAssertEqual(after.map(\.start.seconds), before.map(\.start.seconds))
        XCTAssertEqual(after.map(\.end.seconds), before.map(\.end.seconds))
    }

    func testAMovieWithoutAHoleIsNotTouched() async throws {
        let dir = try folder(), asset = AVURLAsset(url: try await made(Case(name: "nowhere"), in: dir))
        let filled = try await SoundHoles.filled(asset)
        XCTAssertTrue(filled === asset)
    }

    /// The sound curve of the timeline is empty over the hole and has each click at its own place.
    @MainActor
    func testTheSoundCurveIsEmptyOverAHole() async throws {
        let dir = try folder(), holes = Self.cases[0], wave = Waveform()
        wave.load(video: try await made(holes, in: dir), buckets: Self.seconds * 100)
        let deadline = Date().addingTimeInterval(10)
        while !wave.loaded, Date() < deadline { try await Task.sleep(for: .milliseconds(100)) }
        let peaks = try XCTUnwrap(wave.peaks.first)
        let heard = Self.moments.filter { moment in (peaks[Int(moment * 100) - 1...Int(moment * 100) + 1].max() ?? 0) > 0.3 }
        XCTAssertEqual(heard, Self.moments.filter { !isMissing($0, in: holes.sound) })
        XCTAssertLessThan(peaks[205..<355].max() ?? 1, 0.01)
    }
}
