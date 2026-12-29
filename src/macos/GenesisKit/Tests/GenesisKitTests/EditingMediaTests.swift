import AVFoundation
import SwiftUI
import XCTest
import GenesisKitEditing
import AVFoundation
@testable import GenesisKit

/// The picture strip and the sound bars of the editing blocks: which pictures and bars stand where.
@MainActor
final class EditingMediaTests: XCTestCase {
    private func picture(_ width: Int, _ height: Int) throws -> CGImage {
        let context = try XCTUnwrap(CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
                                              space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        return try XCTUnwrap(context.makeImage())
    }

    func testAStripShowsThePictureNearestTheMiddleOfEachPlace() throws {
        let images = try (0..<10).map { _ in try picture(160, 100) }
        let strip = Filmstrip(images: images, spacingUs: 1_000_000)
        // 64 pt high makes 102.4 pt wide places: 5 of them cover 500 pt, 1 s of the 10 s stand on 50 pt.
        let places = strip.places(of: 0..<10_000_000, size: CGSize(width: 500, height: 64))
        XCTAssertEqual(places.count, 5)
        XCTAssertEqual(places.map { place in images.firstIndex { $0 === place.image } }, [1, 3, 5, 7, 9])
        XCTAssertEqual(places[1].frame, CGRect(x: 102.4, y: 0, width: 102.4, height: 64))
        XCTAssertTrue(Filmstrip().places(of: 0..<10_000_000, size: CGSize(width: 500, height: 64)).isEmpty, "a strip without pictures draws none")
    }

    func testAZoomedStripAsksOnlyForThePlacesOnScreen() throws {
        let strip = Filmstrip(images: [try picture(100, 100)], spacingUs: 1_000_000)
        let size = CGSize(width: 10_000, height: 50)
        let all = strip.places(of: 0..<1_000_000, size: size), shown = strip.places(of: 0..<1_000_000, size: size, window: 1_000...1_120)
        XCTAssertEqual(all.count, 200)
        XCTAssertEqual(shown.map(\.frame.minX), [1_000, 1_050, 1_100])
    }

    func testAStripWithoutRoomOrOutsideItsWindowDrawsNothing() throws {
        let strip = Filmstrip(images: [try picture(160, 100)], spacingUs: 1_000_000)
        XCTAssertTrue(Filmstrip().places(of: 0..<1_000_000, size: CGSize(width: 500, height: 0)).isEmpty)
        XCTAssertTrue(Filmstrip().places(of: 0..<1_000_000, size: .zero).isEmpty)
        XCTAssertTrue(strip.places(of: 0..<1_000_000, size: CGSize(width: 160, height: 10), window: 320...336).isEmpty)
    }

    func testTheTimesOfAStripFollowTheSpacingItKeeps() throws {
        let strip = Filmstrip(images: [try picture(16, 10), try picture(16, 10)], spacingUs: 0)
        XCTAssertEqual(strip.tiles.map(\.sourceUs), [0, 1])
    }

    func testTilesOnScreenKeepTheirSpacingUntilTheNewOnesArrive() async throws {
        let movie = folder.appendingPathComponent("frames.mp4")
        try await tenGreyFrames(at: movie)
        let strip = Filmstrip()
        strip.load(video: movie, durationUs: 1_000_000, count: 10)
        try await until { strip.loaded }
        XCTAssertEqual(strip.tile(atSource: 900_000)?.sourceUs, 900_000)
        strip.load(video: movie, durationUs: 1_000_000, count: 2)
        XCTAssertEqual(strip.tile(atSource: 900_000)?.sourceUs, 900_000, "the old tiles are still there")
        try await until { strip.loaded }
        XCTAssertEqual(strip.tile(atSource: 900_000)?.sourceUs, 500_000)
    }

    func testAShortTrackFillsEveryBucketOfTheWave() async throws {
        let sound = folder.appendingPathComponent("short.wav")
        let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 8000, channels: 1))
        let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 800))
        buffer.frameLength = 800
        for index in 0..<800 { buffer.floatChannelData?[0][index] = 0.5 }
        // The file is closed, and so complete, when it goes out of scope.
        try autoreleasepool {
            try AVAudioFile(forWriting: sound, settings: format.settings).write(from: buffer)
        }
        let wave = Waveform()
        wave.load(video: sound)
        try await until { wave.loaded }
        let peaks = try XCTUnwrap(wave.peaks.first)
        XCTAssertEqual(peaks.count, 1200)
        XCTAssertGreaterThan(peaks.min() ?? 0, 0.4, "a tenth of a second has fewer samples than the wave has buckets")
    }

    private var folder: URL!

    override func setUp() async throws {
        folder = FileManager.default.temporaryDirectory.appendingPathComponent("editing-media-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    }

    override func tearDown() async throws { try? FileManager.default.removeItem(at: folder) }

    private func until(_ done: () -> Bool) async throws {
        let end = Date().addingTimeInterval(20)
        while !done(), Date() < end { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertTrue(done())
    }

    func testBarsCoverEachPieceAndAMutedPartHasItsOwnPath() {
        let pieces = [WaveformBars.Piece(x: 0, width: 30), .init(x: 100, width: 15)]
        var asked: [Int] = []
        let bars = WaveformBars.paths(pieces, height: 20) { index, from, _ in
            asked.append(index)
            return .init(0.5, muted: index == 1 && from >= 0.4)
        }
        XCTAssertEqual(asked, Array(repeating: 0, count: 10) + Array(repeating: 1, count: 5))
        XCTAssertEqual(bars.sounding.boundingBox, CGRect(x: 0, y: 5, width: 105, height: 10))
        XCTAssertEqual(bars.muted.boundingBox, CGRect(x: 106, y: 5, width: 8, height: 10))
    }

    func testAZoomedLaneAsksOnlyForTheBarsOnScreen() {
        var asked = 0
        _ = WaveformBars.paths([.init(x: 0, width: 30_000)], height: 20, window: 3_000...3_300) { _, _, _ in
            asked += 1
            return .init(1)
        }
        XCTAssertEqual(asked, 101)
    }

    /// 48 kHz AAC in a file with 600 ticks a second: a packet lasts 12.8 ticks, and its times say 12 or 13.
    func testOneLostPacketMakesASecondLateInRoundedTimes() {
        let ticks = { (packet: Int64) in CMTime(value: 64 * packet / 5, timescale: 600) }
        let steps = (0..<101).map { ticks(Int64($0) + 1) - ticks(Int64($0)) }
        let pace = SoundHoles.pace(of: steps + [CMTime(value: 26, timescale: 600)], around: CMTime(value: 13, timescale: 600))
        XCTAssertEqual(pace, 1024.0 / 48000, accuracy: 0.0001)
        XCTAssertFalse(SoundHoles.isLate(ticks(46), packets: 46, pace: pace))
        XCTAssertTrue(SoundHoles.isLate(ticks(46) + CMTime(value: 13, timescale: 600), packets: 46, pace: pace))
    }

    func testAPacketOfUnknownLengthCountsNoHoles() {
        XCTAssertFalse(SoundHoles.canCount(with: .indefinite))
        XCTAssertFalse(SoundHoles.canCount(with: .invalid))
        XCTAssertFalse(SoundHoles.canCount(with: .zero))
        XCTAssertTrue(SoundHoles.canCount(with: CMTime(value: 1024, timescale: 48000)))
    }
}
