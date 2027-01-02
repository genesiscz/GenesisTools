import AppKit
@testable import GenesisKitEditing
import XCTest

final class DrawingTests: XCTestCase {
    private static let size = CGSize(width: 400, height: 200)

    private func paint(_ marks: String, at us: Int64, clip: (share: Double, seconds: Double)? = nil,
                       place: ((CGPoint) -> CGPoint)? = nil) throws -> NSBitmapImageRep {
        let drawing = try JSONDecoder().decode(Drawing.self, from: Data(##"{"version":1,"marks":[\##(marks)]}"##.utf8))
        let space = try XCTUnwrap(CGColorSpace(name: CGColorSpace.sRGB))
        let context = try XCTUnwrap(CGContext(data: nil, width: 400, height: 200, bitsPerComponent: 8, bytesPerRow: 0, space: space,
                                             bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        DrawingPainter(drawing).draw(in: context, size: Self.size, at: .init(us: us, clip: clip), place: place)
        return NSBitmapImageRep(cgImage: try XCTUnwrap(context.makeImage()))
    }

    /// The strongest alpha in a part of the picture, from the top left.
    private func ink(_ picture: NSBitmapImageRep, _ xs: Range<Int>, _ ys: Range<Int>) -> Double {
        xs.flatMap { x in ys.map { y in Double(picture.colorAt(x: x, y: y)?.alphaComponent ?? 0) } }.max() ?? 0
    }

    private func curve(_ values: String, usual: String = "") -> String {
        ##"{"kind":"curve","as":"line","atUs":[0,250,500,750,1000],"values":\##(values),"low":0,"high":10,"shows":{"fromUs":0,"toUs":1000},\##(usual)"box":[0,0,1,1],"line":0.02,"color":"#FFFFFF"}"##
    }

    func testWhatIsOverIsStrongAndTheRestIsPale() throws {
        let picture = try paint(curve("[5,5,5,5,5]"), at: 500)
        XCTAssertTrue(ink(picture, 50..<150, 95..<105) > 0.95)
        let rest = ink(picture, 250..<350, 95..<105)
        XCTAssertTrue(rest > 0.2 && rest < 0.5)
    }

    func testAValueThatNobodyReadLeavesAHole() throws {
        let picture = try paint(curve("[5,5,null,5,5]"), at: 1000)
        XCTAssertTrue(ink(picture, 20..<80, 0..<200) > 0.95)
        XCTAssertTrue(ink(picture, 120..<280, 0..<200) == 0)
    }

    func testTwoLanesThatOverlapAreNotTwiceAsStrong() throws {
        let shade = ##"{"kind":"events","spans":[{"fromUs":0,"toUs":400,"label":""}],"shows":{"fromUs":0,"toUs":1000},"box":[0,0,1,1],"color":"#FF0000"}"##
        let alone = ink(try paint(shade, at: 900), 50..<60, 20..<30)
        let under = ink(try paint("\(shade),\(curve("[5,5,5,5,5]"))", at: 900), 50..<60, 20..<30)
        XCTAssertTrue(alone > 0.1)
        XCTAssertTrue(abs(alone - under) < 0.01)
    }

    func testAPointOfThePictureGoesWhereThePictureStands() throws {
        let points = ##"{"kind":"outline","as":"points","atUs":[0,1000],"points":[[[0.5,0.5]],null],"color":"#00FF00"}"##
        let inCrop = { (point: CGPoint) in CGPoint(x: 300 + point.x * 100, y: point.y * 100) }
        XCTAssertTrue(ink(try paint(points, at: 10), 195..<205, 95..<105) > 0.9)
        let moved = try paint(points, at: 10, place: inCrop)
        XCTAssertTrue(ink(moved, 345..<355, 45..<55) > 0.9)
        XCTAssertTrue(ink(moved, 195..<205, 95..<105) == 0)
        XCTAssertTrue(ink(try paint(points, at: 1000), 0..<400, 0..<200) == 0)
    }

    func testACountdownRunsOnTheClipAndIsNotThereWithoutOne() throws {
        let countdown = ##"{"kind":"countdown","text":"","box":[0,0,1,1],"color":"#FFFFFF"}"##
        XCTAssertTrue(ink(try paint(countdown, at: 0), 0..<400, 0..<200) == 0)
        let half = try paint(countdown, at: 0, clip: (0.5, 4))
        XCTAssertTrue(ink(half, 100..<180, 190..<198) > 0.95)
        XCTAssertTrue(ink(half, 220..<300, 190..<198) < 0.4)
    }

    func testAFileOfALaterVersionIsRefused() {
        XCTAssertThrowsError(try JSONDecoder().decode(Drawing.self, from: Data(##"{"version":2,"marks":[]}"##.utf8))) { error in
            XCTAssertTrue(error is Drawing.WrongVersion)
        }
    }
}
