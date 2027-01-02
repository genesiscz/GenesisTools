import CoreGraphics
import XCTest
@testable import GenesisKitVideo

/// The rules of the sensors that read a movie, on made-up pictures. The models themselves are Apple's and are not tested here.
final class MovieSensorTests: XCTestCase {
    func testAfterAGapInTheMovieTheNextFrameWaitsOneStepAgain() {
        XCTAssertEqual(FrameSampler.after(1, taken: 1.01, step: 0.5), 1.5, accuracy: 1e-9, "the grid stays")
        XCTAssertEqual(FrameSampler.after(1, taken: 3.2, step: 0.5), 3.7, accuracy: 1e-9)
        XCTAssertEqual(FrameSampler.after(1, taken: 1.5, step: 0.5), 2, accuracy: 1e-9)
    }

    private let width = 320, height = 180
    private let window = CGRect(x: 0.75, y: 0, width: 0.25, height: 0.3)

    /// A game that changes in every frame, with a calm window over it from `shownFrom` on.
    private func planes(windowFrom shownFrom: Int?, count: Int = 30) -> [GreyPlane] {
        var noise: UInt32 = 7
        return (0..<count).map { index in
            var pixels = [UInt8](repeating: 0, count: width * height)
            for y in 0..<height {
                for x in 0..<width {
                    // Blocks of 8 pixels, so the game has edges of its own, and they move as a game does.
                    if (x + index * 3) % 8 == 0 || x == 0 { noise = noise &* 1_664_525 &+ 1_013_904_223 }
                    let game = UInt8(60 + (noise >> 24) % 120)
                    let inside = shownFrom.map { index >= $0 } ?? false
                        && x >= Int(window.minX * 320) && y < Int((window.maxY * 180).rounded())
                    pixels[y * width + x] = inside ? UInt8(20 + (x - 240) / 8) : game
                }
            }
            return GreyPlane(atSec: Double(index) * 0.2, width: width, height: height, pixels: pixels)
        }
    }

    private func samples(_ box: CGRect, count: Int = 30) -> [HeadSensor.Sample] {
        (0..<count).map { .init(atSec: Double($0) * 0.2, faces: [.init(box: box, mouthOpen: nil)]) }
    }

    func testAWindowOverAGameIsFoundWithTheTimeItShows() throws {
        let finder = WebcamFinder(planes: planes(windowFrom: 10), step: 0.2, durationSec: 6)
        let face = CGRect(x: 0.84, y: 0.08, width: 0.06, height: 0.12)
        let seen = samples(face).filter { $0.atSec >= 2.2 }
        let webcam = try XCTUnwrap(finder.find(seen, known: nil).first)
        XCTAssertEqual(webcam.box.minX, window.minX, accuracy: 0.01)
        XCTAssertEqual(webcam.box.minY, 0)
        XCTAssertEqual(webcam.box.maxX, 1)
        XCTAssertEqual(webcam.box.maxY, window.maxY, accuracy: 0.012)
        XCTAssertEqual(webcam.fromSec, 2, accuracy: 0.21)
        XCTAssertEqual(webcam.toSec, 6, accuracy: 0.01)
        XCTAssertGreaterThan(webcam.score, 0.4)
        // The box of an earlier clip needs no face; one that is not in the picture is not repeated.
        XCTAssertEqual(finder.find([], known: window).first?.fromSec ?? -1, 2, accuracy: 0.21)
        XCTAssertTrue(finder.find([], known: CGRect(x: 0.1, y: 0.4, width: 0.3, height: 0.3)).isEmpty)
        // A box drawn by hand misses each line by a little and still finds the window.
        let drawn = CGRect(x: window.minX - 0.012, y: 0.01, width: window.width + 0.004, height: window.height - 0.02)
        let snapped = try XCTUnwrap(finder.find([], known: drawn).first)
        XCTAssertEqual(snapped.box.minX, window.minX, accuracy: 0.01)
        XCTAssertEqual(snapped.box.maxY, window.maxY, accuracy: 0.012)
        XCTAssertEqual(snapped.box.maxX, 1)
    }

    func testMotionNamesTheCellsThatChange() throws {
        var sensor = MotionSensor(), found: [MotionSensor.Found] = []
        for index in 0..<11 {
            // The left upper corner flickers, the rest stands still.
            let pixels = (0..<height).flatMap { y in (0..<width).map { x in UInt8(x < 20 && y < 20 && index % 2 == 0 ? 140 : 100) } }
            if let one = sensor.add(GreyPlane(atSec: Double(index) * 0.2, width: width, height: height, pixels: pixels)) { found.append(one) }
        }
        let first = try XCTUnwrap(found.first)
        XCTAssertEqual(first.cells.count, MotionSensor.columns * MotionSensor.rows)
        XCTAssertEqual(first.cells[0], 40, accuracy: 0.5)
        XCTAssertEqual(first.cells[1], 0)
        XCTAssertTrue(first.text.hasPrefix("2800"))
        XCTAssertGreaterThanOrEqual(found.count, 3)
    }

    func testAClickIsAPlaceAndAMoment() throws {
        let asked = try XCTUnwrap(ScanRequest(["--movie", "a.mp4", "--sensors", "track", "--track-for", "3", "--track-at", "0.4,0.6,12.5"]))
        XCTAssertEqual(asked.seed, .init(x: 0.4, y: 0.6, atSec: 12.5, forSec: 3))
        XCTAssertNil(ScanRequest(["--movie", "a.mp4", "--sensors", "track"]))
        XCTAssertNil(ScanRequest(["--movie", "a.mp4", "--sensors", "track", "--track-at", "400,600,1"]))
        XCTAssertFalse(try XCTUnwrap(ScanRequest(["--movie", "a.mp4"])).sensors.contains(.track))
        let keys = [1, 0.9, 0.2, 0.5, 0.3, 0.1].enumerated().map {
            ObjectSensor.Key(atSec: Double($0.offset), box: .zero, confidence: $0.element)
        }
        XCTAssertEqual(ObjectSensor.sure(keys).map(\.atSec), [0, 1, 2, 3], "a moment of doubt stays, a lost end goes")
    }

    func testAPersonWhoFillsThePictureHasNoWebcamWindow() {
        // A room: soft light, and one shelf edge that ends long before the picture does.
        let room = (0..<height).flatMap { y in
            (0..<width).map { x in UInt8(90 + 40 * sin(Double(x) / 23) + 30 * cos(Double(y) / 17) + (x > 250 && y < 60 ? 45 : 0)) }
        }
        let still = (0..<30).map { GreyPlane(atSec: Double($0) * 0.2, width: width, height: height, pixels: room) }
        let finder = WebcamFinder(planes: still, step: 0.2, durationSec: 6)
        XCTAssertTrue(finder.find(samples(CGRect(x: 0.35, y: 0.2, width: 0.25, height: 0.45)), known: nil).isEmpty)
        XCTAssertTrue(finder.find([], known: nil).isEmpty)
    }

    func testATextIsNamedOnceUntilItWasGone() {
        var sensor = ScreenTextSensor(languages: [])
        let line = ScreenTextSensor.Found(text: "GOAL 120 / 500", box: CGRect(x: 0.1, y: 0.1, width: 0.3, height: 0.05))
        XCTAssertEqual(sensor.add([line], atSec: 0), 1)
        XCTAssertEqual(sensor.add([line], atSec: 2), 0)
        XCTAssertEqual(sensor.add([line], atSec: 4), 0)
        XCTAssertEqual(sensor.add([line], atSec: 9), 1)
        XCTAssertEqual(sensor.add([.init(text: "GÓAL 12O / 500", box: line.box)], atSec: 10), 0, "the same line, read a little differently")
        XCTAssertEqual(sensor.add([.init(text: "GOAL 121 / 500", box: line.box)], atSec: 11), 1, "another number is another line")
        XCTAssertEqual(sensor.lines.map(\.toSec), [4, 10, 11])
        XCTAssertEqual(sensor.lines.map(\.readings), [3, 2, 1])
    }

    func testNeighbouringSoundWindowsAreOneSpanWithTheBestScore() {
        let windows = [0.2, 0.5, 0.8, 0.1, 0.4].enumerated().map { index, score in
            SoundSensor.Window(fromSec: Double(index) * 0.75, toSec: Double(index) * 0.75 + 1.5, scores: ["laugh": score])
        }
        XCTAssertEqual(SoundSensor.spans(windows), [
            .init(label: "laugh", fromSec: 0.75, toSec: 4.5, score: 0.8),
        ])
    }

    private func plane(_ value: (Int, Int) -> UInt8) -> Plane {
        Plane(width: 64, height: 36, pixels: (0..<36).flatMap { y in (0..<64).map { x in value(x, y) } })
    }

    func testTheMaskHoldsStillInAStillPictureAndFollowsAMove() {
        let grey = plane { x, _ in UInt8(40 + x) }
        var steady = SteadyMask()
        _ = steady.next(plane { x, _ in x < 30 ? 255 : 0 }, grey: grey)
        // The edge breathes between two frames of a still picture: grey levels, not a move.
        var raw = SteadyMask.Flicker(), held = SteadyMask.Flicker()
        for index in 0..<20 {
            let step = steady.next(plane { x, _ in x < 30 ? 255 : x < 34 ? (index % 2 == 0 ? 170 : 120) : 0 }, grey: grey)
            raw = raw + step.raw
            held = held + step.held
        }
        XCTAssertGreaterThan(raw.mean, 40)
        XCTAssertLessThan(held.mean, raw.mean / 4)
        // The person steps to the right, and the picture changes there.
        let moved = plane { x, _ in x < 44 ? 200 : UInt8(40 + x) }
        let step = steady.next(plane { x, _ in x < 44 ? 255 : 0 }, grey: moved)
        XCTAssertGreaterThan(step.mask.pixels[18 * 64 + 38], 200)
        // A dark cap in front of a dark wall: the picture hardly changes, and the model is sure.
        var dark = SteadyMask()
        let wall = plane { _, _ in 12 }
        _ = dark.next(plane { _, _ in 0 }, grey: wall)
        var last = Plane(width: 0, height: 0, pixels: [])
        for _ in 0..<4 { last = dark.next(plane { x, _ in x < 20 ? 255 : 0 }, grey: wall).mask }
        XCTAssertGreaterThan(last.pixels[18 * 64 + 10], 230)
    }

    func testOnlyAMaskThatHoldsStillIsNamed() {
        let window = CGRect(x: 0.7, y: 0, width: 0.3, height: 0.3), whole = CGRect(x: 0, y: 0, width: 1, height: 1)
        func reading(_ at: Double, box: CGRect, cover: Double = 0.3, change: Double) -> SteadySpans.Reading {
            var flicker = SteadyMask.Flicker()
            flicker.add(change * 100, pixels: 100)
            return .init(atSec: at, box: box, cover: cover, flicker: flicker, top: 0.1 + at / 100)
        }
        let times = stride(from: 0.0, to: 9.0, by: 0.1)
        let found = SteadySpans.find(times.map { at in
            switch at {
            case ..<2.95: reading(at, box: window, change: 1)
            case ..<4.95: reading(at, box: whole, change: 40)
            case ..<6.95: reading(at, box: whole, change: 2)
            default: reading(at, box: whole, cover: 0.01, change: 0)
            }
        })
        XCTAssertEqual(found.map(\.box), [window, whole])
        XCTAssertEqual(found.first?.toSec ?? 0, 3, accuracy: 0.11)
        XCTAssertEqual(found.last?.fromSec ?? 0, 5, accuracy: 0.51)
        XCTAssertGreaterThan(found.first?.score ?? 0, found.last?.score ?? 1)
        XCTAssertEqual(found.first?.tops.first, .init(atSec: 0, y: 0.1))
        XCTAssertEqual(plane { x, y in y >= 9 && x > 20 && x < 40 ? 255 : 0 }.top, 0.25)
        XCTAssertNil(plane { x, y in x == 3 && y == 3 ? 255 : 0 }.top)
    }

    func testAMaskBetweenTwoMasksIsTheirMixAndDoubtIsCutOff() {
        let a = Plane(width: 2, height: 1, pixels: [0, 200]), b = Plane(width: 2, height: 1, pixels: [100, 0])
        XCTAssertEqual(a.mixed(with: b, share: 0.5).pixels, [50, 100])
        XCTAssertEqual(Plane(width: 3, height: 1, pixels: [90, 165, 240]).withoutDoubt().pixels.map { $0 == 0 ? 0 : $0 == 255 ? 2 : 1 }, [0, 1, 2])
    }

    func testTheMatteRequest() throws {
        let args = ["--movie", "/tmp/a.mp4", "--sensors", "matte", "--matte", "/tmp/a.mp4.matte.json", "--matte-spans", "0,2,0,0,1,1;2,3.5,0.7,0,0.3,0.3"]
        let request = try XCTUnwrap(ScanRequest(args))
        XCTAssertEqual(request.matteSpans.map(\.toSec), [2, 3.5])
        XCTAssertEqual(request.matteSpans.last?.box, CGRect(x: 0.7, y: 0, width: 0.3, height: 0.3))
        XCTAssertNil(ScanRequest(["--movie", "/tmp/a.mp4", "--sensors", "matte"]), "a matte needs a place to go")
        XCTAssertFalse(try XCTUnwrap(ScanRequest(["--movie", "/tmp/a.mp4"])).sensors.contains(.matte), "it runs only when it is named")
    }

    func testTheVoiceRequest() throws {
        let request = try XCTUnwrap(ScanRequest(["--movie", "/tmp/a.mp4", "--sensors", "voice", "--voice", "/tmp/a.voice.m4a"]))
        XCTAssertEqual(request.voice?.lastPathComponent, "a.voice.m4a")
        XCTAssertNil(ScanRequest(["--movie", "/tmp/a.mp4", "--sensors", "voice"]), "a voice needs a place to go")
        XCTAssertFalse(try XCTUnwrap(ScanRequest(["--movie", "/tmp/a.mp4"])).sensors.contains(.voice), "it runs only when it is named")
    }

    func testTheRequestAndTheRest() throws {
        let request = try XCTUnwrap(ScanRequest(["--movie", "/tmp/a.mp4", "--sensors", "head,text", "--max-load", "25", "--webcam-box", "0.7,0,0.3,0.3"]))
        XCTAssertEqual(request.sensors, [.head, .text])
        XCTAssertEqual(request.knownBox, CGRect(x: 0.7, y: 0, width: 0.3, height: 0.3))
        XCTAssertNil(ScanRequest(["--sensors", "head"]))
        XCTAssertNil(ScanRequest(["--movie", "/tmp/a.mp4", "--sensors", "smell"]))
        XCTAssertEqual(Pace(maxLoad: 25).restSeconds(afterBusy: 0.1), 0.3, accuracy: 1e-9)
        XCTAssertEqual(Pace(maxLoad: 25).restSeconds(afterBusy: 40, isFirst: true), 2)
        // Only the first call of a stage, which loads its model, is let off; a steady one rests its whole share.
        XCTAssertEqual(Pace(maxLoad: 25).restSeconds(afterBusy: 40), 120)
        XCTAssertEqual(Pace(maxLoad: 100).restSeconds(afterBusy: 0.1), 0)
    }

    /// A number that does not read must not move the others into its place, and a region that does not read is not dropped.
    func testAMalformedRegionFailsTheWholeRequest() {
        let movie = ["--movie", "/tmp/a.mp4"]
        for broken in [["--webcam-box", "0.1,x,0.2,0.3,0.4"], ["--webcam-box", "0.1,,0.2,0.3,0.4"], ["--webcam-box", "nan,0,0.3,0.3"],
                       ["--track-at", "0.5,0.5,oops,1"], ["--matte-spans", "0,2,0,0,0.3,,0.3"],
                       ["--windows", "0,0,0.5,0.5;0,0,x,0.5"], ["--zones", "money:0.9,0,0.1,0.1;nobox"]] {
            XCTAssertNil(ScanRequest(movie + broken), "\(broken)")
        }
        XCTAssertEqual(ScanRequest(movie + ["--windows", "0,0,0.5,0.5;0.5,0,0.5,0.5"])?.watch.windows.count, 2)
    }
}
