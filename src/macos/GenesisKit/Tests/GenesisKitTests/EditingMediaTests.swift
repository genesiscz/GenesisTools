import SwiftUI
import XCTest
import GenesisKitEditing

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
}
