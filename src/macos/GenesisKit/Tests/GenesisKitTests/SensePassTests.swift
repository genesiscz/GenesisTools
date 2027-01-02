import AVFoundation
import XCTest
@testable import GenesisKitVideo

/// The numbers over time that `--sense` reads, on a made-up sound and made-up pictures. The face model is Apple's.
final class SensePassTests: XCTestCase {
    private func format(_ rate: Double) throws -> AVAudioFormat {
        try XCTUnwrap(AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: rate, channels: 1, interleaved: false))
    }

    /// Nothing for a second, then a tone of 200 Hz for half a second, then nothing.
    private func tone(_ rate: Double) -> [Float] {
        (0..<Int(2 * rate)).map { index in
            let sec = Double(index) / rate
            return (1..<1.5).contains(sec) ? Float(0.5 * sin(2 * .pi * 200 * sec)) : 0
        }
    }

    func testTheRateChangeGivesTheSameSoundWhateverThePiecesAre() throws {
        let sound = tone(48_000)
        func changed(pieces: Int) throws -> [Float] {
            let change = try RateChange(from: format(48_000), to: format(SoundFrames.rate), blockFrames: 8192)
            var out: [Float] = []
            let take = { (buffer: AVAudioPCMBuffer) in
                out.append(contentsOf: UnsafeBufferPointer(start: buffer.floatChannelData![0], count: Int(buffer.frameLength)))
            }
            for from in stride(from: 0, to: sound.count, by: pieces) {
                try Array(sound[from..<min(sound.count, from + pieces)]).withUnsafeBufferPointer { try change.add($0, take) }
            }
            try change.finish(take)
            return out
        }
        let whole = try changed(pieces: sound.count)
        XCTAssertEqual(whole.count, Int(2 * SoundFrames.rate), accuracy: 32)
        for pieces in [1024, 1111, 8192, 9000] { XCTAssertEqual(try changed(pieces: pieces), whole, "pieces of \(pieces)") }
    }

    func testTheSoundOfAFileStandsWhereItPlays() async throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("sense-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let url = folder.appendingPathComponent("tone.wav"), sound = tone(44_100)
        try { // The file is whole only when its writer is gone.
            let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: try format(44_100), frameCapacity: AVAudioFrameCount(sound.count)))
            buffer.frameLength = AVAudioFrameCount(sound.count)
            sound.withUnsafeBufferPointer { buffer.floatChannelData![0].update(from: $0.baseAddress!, count: sound.count) }
            try AVAudioFile(forWriting: url, settings: [AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: 44_100, AVNumberOfChannelsKey: 1,
                                                        AVLinearPCMBitDepthKey: 16]).write(from: buffer)
        }()
        let asset = AVURLAsset(url: url)
        let track = try await asset.loadTracks(withMediaType: .audio)[0]

        func heard(from: Double) throws -> (startSec: Double, samples: [Float]) {
            var startSec = -1.0, samples: [Float] = []
            let range = CMTimeRange(start: CMTime(seconds: from, preferredTimescale: 90_000), duration: CMTime(seconds: 2 - from, preferredTimescale: 90_000))
            try SoundBlocks.read(asset: asset, track: track, format: format(SoundFrames.rate), range: range) { buffer, atSec in
                startSec = atSec
                samples.append(contentsOf: UnsafeBufferPointer(start: buffer.floatChannelData![0], count: Int(buffer.frameLength)))
            }
            return (startSec, samples)
        }
        for from in [0, 0.7] {
            let (startSec, samples) = try heard(from: from)
            let first = try XCTUnwrap(samples.firstIndex { abs($0) > 0.1 })
            XCTAssertEqual(startSec + Double(first) / SoundFrames.rate, 1, accuracy: 0.002, "read from \(from) s")
        }
    }

    func testAPictureIsTheSameOrNewOrAnotherShot() {
        var changes = PictureChanges()
        func plane(_ grey: (Int, Int) -> Int) -> GreyPlane {
            GreyPlane(atSec: 0, width: 160, height: 90, pixels: (0..<90).flatMap { y in (0..<160).map { x in UInt8(grey(x, y)) } })
        }
        let room = { (shift: Int) in plane { x, y in 90 + (((x + shift) / 8 + y / 8) % 2) * 6 } }
        XCTAssertEqual(changes.add(room(0)), .new)
        XCTAssertEqual(changes.add(room(0)), .same)
        XCTAssertEqual(changes.add(room(3)), .new)
        XCTAssertEqual(changes.add(plane { x, _ in 200 - x / 4 }), .cut)
        XCTAssertEqual(changes.add(plane { x, _ in 200 - x / 4 }), .same)

        // A grainy film of one wall has no cut at its second picture, although the grain alone changes it by 12 grey levels,
        // and another place is a cut: it changes five times as much. Under four times a cut cannot be told from the grain.
        var random = UInt32(7)
        let grainy = {
            plane { x, y in
                random = random &* 1_664_525 &+ 1_013_904_223
                return 60 + ((x / 20 + y / 20) % 2) * 90 + Int(random >> 24) / 7
            }
        }
        var start = PictureChanges()
        XCTAssertEqual(start.add(grainy()), .new)
        XCTAssertEqual(start.add(grainy()), .new)
        XCTAssertEqual(start.add(plane { x, _ in 200 - x / 4 }), .cut)
    }

    /// Spots of light, so that no place looks like another one.
    private func picture(shiftX: Double, shiftY: Double) -> GreyPixels {
        struct Spot { let x, y, size, light: Double }
        let spots: [Spot] = (0..<60).map { (index: Int) -> Spot in
            let x = Double((index * 97) % 300) + 10, y = Double((index * 53) % 180) + 10
            return Spot(x: x, y: y, size: 3 + Double(index % 5), light: 60 + Double((index * 31) % 120))
        }
        var values = [Float](repeating: 40, count: 320 * 200)
        for spot in spots {
            let left = Int(spot.x + shiftX) - 30, top = Int(spot.y + shiftY) - 30
            for y in max(0, top)..<min(200, top + 60) {
                for x in max(0, left)..<min(320, left + 60) {
                    let dx = Double(x) - spot.x - shiftX, dy = Double(y) - spot.y - shiftY
                    let away: Double = (dx * dx + dy * dy) / (2 * spot.size * spot.size)
                    values[y * 320 + x] += Float(spot.light * exp(-away))
                }
            }
        }
        return GreyPixels(width: 320, height: 200, values: values)
    }

    func testAPatchIsFollowedToAPartOfAPixel() throws {
        let first = picture(shiftX: 0, shiftY: 0)
        let corner = try XCTUnwrap(first.corners(most: 1, radius: 7, in: CGRect(x: 100, y: 60, width: 120, height: 80), awayFrom: []).first)
        let start = CGPoint(x: corner.x + 0.4, y: corner.y - 0.2)
        var patch = try XCTUnwrap(FollowedPatch(first, at: start, radius: 7))
        for step in 1...6 {
            let (x, y) = (1.7 * Double(step), -2.3 * Double(step))
            patch.follow(picture(shiftX: x, shiftY: y))
            XCTAssertEqual(patch.at.x, start.x + x, accuracy: 0.15)
            XCTAssertEqual(patch.at.y, start.y + y, accuracy: 0.15)
            XCTAssertGreaterThan(patch.match, 0.95)
        }
        let last = patch.at
        patch.follow(GreyPixels(width: 320, height: 200, values: [Float](repeating: 90, count: 320 * 200)))
        XCTAssertLessThan(patch.match, 0.5, "it is gone, and the line says so")
        XCTAssertEqual(patch.at, last)
    }

    func testCornersStayInsideTheAreaAndAwayFromTheNamedPlaces() {
        let area = CGRect(x: 40, y: 40, width: 200, height: 120), named = CGPoint(x: 140, y: 100)
        let corners = picture(shiftX: 0, shiftY: 0).corners(most: 12, radius: 7, in: area, awayFrom: [named])
        XCTAssertGreaterThanOrEqual(corners.count, 6)
        XCTAssertLessThanOrEqual(corners.count, 12)
        XCTAssertTrue(corners.allSatisfy { area.contains($0) && hypot($0.x - named.x, $0.y - named.y) > 7 })
    }

    func testTheRequest() throws {
        let asked = try XCTUnwrap(SenseRequest([
            "a.mp4", "--passes", "voice,points", "--from", "1.5", "--to", "9", "--points", "pack:46.7,111.7,1.7;ball:3,4,2", "--area", "95,200,185,115",
        ]))
        XCTAssertEqual(asked.passes, [.voice, .points])
        XCTAssertEqual(asked.points.map(\.name), ["pack", "ball"])
        XCTAssertEqual(asked.points[0].at, CGPoint(x: 46.7, y: 111.7))
        XCTAssertEqual(asked.area, CGRect(x: 95, y: 200, width: 185, height: 115))
        XCTAssertNil(SenseRequest(["a.mp4"]), "a pass is named, because each costs time")
        XCTAssertNil(SenseRequest(["a.mp4", "--passes", "points"]), "nobody said what to follow")
        XCTAssertNil(SenseRequest(["a.mp4", "--passes", "voice,smell"]))
        XCTAssertNil(SenseRequest(["a.mp4", "--passes", "voice", "--from", "9", "--to", "2"]))
    }
}
