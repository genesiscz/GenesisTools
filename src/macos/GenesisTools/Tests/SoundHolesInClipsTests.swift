import AVFoundation
import XCTest
@testable import GenesisToolsClips

/// The window plays a clip's own movie until its preview is drawn, and the Mac's player packs a sound with a hole.
@MainActor
final class SoundHolesInClipsTests: XCTestCase {
    func testTheWindowPlaysAMovieThatLostPartsAtItsOwnTimes() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("clips-holes-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock { try FileManager.default.removeItem(at: dir) }
        let whole = dir.appendingPathComponent("whole.mov"), holed = dir.appendingPathComponent("holed.mov")
        try await FlashClickMovie(moments: [0.25, 2.75], seconds: 3).write(to: whole)
        try await FlashClickMovie.copy(whole, to: holed, withoutSound: [1..<2], withoutPicture: [1..<2])

        let defaults = try XCTUnwrap(UserDefaults(suiteName: "clips-holes-\(UUID().uuidString)"))
        let player = ClipsPlayer(defaults: defaults, silent: true)
        player.load(holed, page: nil, start: 0.5)
        try await until("a movie with silence in the place of the hole") { player.av.currentItem?.asset is AVComposition && player.status == .ready }
        XCTAssertEqual(player.second, 0.5, accuracy: 0.01, "it stays where it was opened")
        let asset = try XCTUnwrap(player.av.currentItem?.asset)
        let flashes = try await FlashClickMovie.flashTimes(asset), samples = try await FlashClickMovie.sound(asset)
        XCTAssertEqual(flashes, [0.25, 2.75])
        for flash in flashes {
            XCTAssertEqual(try XCTUnwrap(FlashClickMovie.click(near: flash, within: 0.2, in: samples)), flash, accuracy: 0.002)
        }

        player.load(whole, page: nil)
        try await until("the whole movie") { player.status == .ready }
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertTrue(player.av.currentItem?.asset is AVURLAsset, "a whole movie is played as it is")
    }
}
