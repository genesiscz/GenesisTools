import SwiftUI
import XCTest
@testable import GenesisToolsClips

/// The rules of the design that are numbers.
final class ClipsSkinTests: XCTestCase {
    private func value(_ role: ClipsSkin.Role, dark: Bool) throws -> SkinColor.Value {
        let color = try XCTUnwrap(ClipsSkin.cutouts.values[role], "\(role) has no colour")
        return dark ? color.dark : color.light
    }

    func testEveryRoleHasAColour() throws { for role in ClipsSkin.Role.allCases { _ = try value(role, dark: true) } }

    func testTextIsReadableOnItsGrounds() throws {
        for dark in [true, false] {
            for text in [ClipsSkin.Role.text, .second, .third] {
                for ground in [ClipsSkin.Role.window, .side, .field, .sky] {
                    XCTAssertGreaterThanOrEqual(try value(text, dark: dark).contrast(on: value(ground, dark: dark)), 4.5, "\(text) on \(ground), dark \(dark)")
                }
            }
            XCTAssertGreaterThanOrEqual(try value(.keyText, dark: dark).contrast(on: value(.key, dark: dark)), 4.5)
            XCTAssertGreaterThanOrEqual(try value(.mainKeyText, dark: dark).contrast(on: value(.mainKey, dark: dark)), 4.5)
        }
    }

    func testInkIsReadableOnEveryReasonAndEveryMark() throws {
        let ink = try value(.ink, dark: true)
        for (reason, color) in ClipsSkin.reasons { XCTAssertGreaterThanOrEqual(ink.contrast(on: color.dark), 4.5, "\(reason)") }
        for color in ClipsSkin.marks { XCTAssertGreaterThanOrEqual(ink.contrast(on: color.dark), 4.5) }
    }

    func testTheTitleOfTheStageIsReadableInEveryRoom() throws {
        for (reason, color) in ClipsSkin.reasons {
            let room = try XCTUnwrap(ClipsSkin.shades(color)[.room])
            XCTAssertGreaterThanOrEqual(try value(.text, dark: true).contrast(on: room.dark), 4.5, "\(reason)")
            XCTAssertGreaterThanOrEqual(try value(.text, dark: false).contrast(on: room.light), 4.5, "\(reason)")
        }
    }

    func testMixingAllOfAColourGivesTheColourItself() {
        let laugh = SkinColor.Value(0xFFC93C), all = laugh.mixed(1, with: SkinColor.Value(0x131316))
        XCTAssertEqual(all.red, laugh.red, accuracy: 0.002)
        XCTAssertEqual(all.green, laugh.green, accuracy: 0.002)
        XCTAssertEqual(all.blue, laugh.blue, accuracy: 0.002)
    }

    func testATiltIsTheSameEachTimeAndSmall() {
        for id in ["a", "the-bridge", "kick-clip-01m7"] {
            XCTAssertEqual(SignDrawing.tilt(id), SignDrawing.tilt(id))
            XCTAssertTrue((6...10).contains(abs(SignDrawing.tilt(id))), id)
        }
    }

    func testAPathOfTheDesignKeepsItsShape() {
        XCTAssertEqual(Path(sign: "M10,10 H30 V40 L10,40Z").boundingRect, CGRect(x: 10, y: 10, width: 20, height: 30))
        let ways = Path(sign: "M31,45 q6,-9 12,0 M57,45 q6,-9 12,0").boundingRect
        XCTAssertEqual(ways.minX, 31, accuracy: 0.01)
        XCTAssertEqual(ways.maxX, 69, accuracy: 0.01)
        XCTAssertLessThan(ways.minY, 45)
    }

    // MARK: Places on a page

    func testCardsOfANightStandAtTheirHourAndNeverCoverEachOther() {
        XCTAssertEqual(NightField.places([99], in: 704).first?.x, 40)
        for hours in [[CGFloat](repeating: 350, count: 5), [0, 5, 10, 700, 704], (0..<8).map { CGFloat($0) * 80 }, (0..<30).map { CGFloat($0) * 23 }] {
            let places = NightField.places(hours, in: 704)
            XCTAssertFalse(places.isEmpty)
            for (left, right) in zip(places, places.dropFirst()) { XCTAssertGreaterThanOrEqual(right.x - left.x - left.width, 10, "\(hours.count) cards") }
            XCTAssertGreaterThanOrEqual(places.first?.x ?? -1, 36)
            XCTAssertLessThanOrEqual((places.last?.x ?? 0) + (places.last?.width ?? 0), 704 - 34)
            XCTAssertTrue(places.allSatisfy { $0.width >= 72 && $0.width <= 118 })
        }
        XCTAssertTrue(NightField.places([], in: 704).isEmpty)
    }

    func testARowHasFiveCardsAndFourInASmallWindow() {
        XCTAssertEqual(ShellLayout.row(in: 704).count, 5)
        XCTAssertEqual(ShellLayout.row(in: 704).gap, 18.5, accuracy: 0.1)
        let small = ShellLayout(size: ShellLayout.smallest)
        XCTAssertTrue(small.isNarrow)
        XCTAssertEqual(ShellLayout.row(in: small.middle() - 48).count, 4)
        let five = ShellLayout.row(in: 556, of: 5), six = ShellLayout.row(in: 556, of: 6)
        XCTAssertEqual([five.count, six.count], [5, 4], "one card never stands alone in a second row, and two may")
        XCTAssertEqual(five.width * 5 + five.gap * 4, 556, accuracy: 5)
        let row = ShellLayout.row(in: 400)
        XCTAssertLessThanOrEqual(CGFloat(row.count) * row.width + CGFloat(row.count - 1) * row.gap, 400)
    }

    func testTheClipOnTheStageKeepsItsShapeAtEachHeight() {
        for height in stride(from: 720, through: 1600, by: 40) {
            let layout = ShellLayout(size: CGSize(width: 1440, height: height))
            XCTAssertEqual(layout.clip.width / layout.clip.height, 9 / 16, accuracy: 0.01)
            XCTAssertLessThanOrEqual(layout.clip.width, layout.stage)
        }
        XCTAssertEqual(ShellLayout(size: CGSize(width: 1440, height: 900)).clip, CGSize(width: 380, height: 676))
    }

    // MARK: Words

    func testANightIsNamedAsAPersonSaysIt() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try XCTUnwrap(TimeZone(identifier: "Europe/Prague"))
        let at = { (day: Int, hour: Int) in calendar.date(from: DateComponents(year: 2026, month: 12, day: day, hour: hour)) ?? .now }
        let now = at(28, 9)
        XCTAssertEqual(ClipsTime.night(at(27, 21), lasting: 5 * 3600, now: now, calendar: calendar), "Last night")
        XCTAssertEqual(ClipsTime.night(at(27, 18), lasting: 4 * 3600, now: now, calendar: calendar), "Last night")
        XCTAssertEqual(ClipsTime.night(at(27, 10), lasting: 3 * 3600, now: now, calendar: calendar), "Yesterday")
        XCTAssertEqual(ClipsTime.night(at(28, 6), lasting: 3600, now: now, calendar: calendar), "Today")
        XCTAssertEqual(ClipsTime.night(at(25, 12), lasting: 3600, now: now, calendar: calendar), "Friday")
        XCTAssertEqual(ClipsTime.night(at(24, 21), lasting: 5 * 3600, now: now, calendar: calendar), "Thursday", "it ended after midnight")
        XCTAssertEqual(ClipsTime.spoken(18429), "five hours")
        XCTAssertEqual(ClipsTime.spoken(3500), "about an hour")
        XCTAssertEqual(ClipsTime.spoken(1200), "20 minutes")
    }

    func testAnOldSentenceNamesItsReasonOrNone() {
        XCTAssertEqual(ClipsWhy(sentence: "31 viewers made a clip of it, seen 500 times")?.count, 31)
        XCTAssertEqual(ClipsWhy(sentence: "1 viewer made a clip of it, seen 12 times")?.say, "1 clipped it")
        XCTAssertEqual(ClipsWhy(sentence: "he laughs for nine seconds")?.reason, .laugh)
        XCTAssertEqual(ClipsWhy(sentence: "the chat was three times as fast as in the hour before")?.reason, .chat)
        XCTAssertNil(ClipsWhy(sentence: "they called it \"the bridge\""))
        XCTAssertNil(ClipsWhy(sentence: "the chat is not loaded yet, so viewers' clips and the sound decide"))
    }

    @MainActor
    func testTheWordsOfAPostComeApartAndTogetherAgain() {
        let parts = PublishModel.parts("He never saw it\n\nAlice: https://example.com/a #1\n\n#alice #gta6")
        XCTAssertEqual(parts.tags, ["1", "alice", "gta6"])
        XCTAssertEqual(PublishModel.joined("Text", ["a", "b"]), "Text\n\n#a #b")
        XCTAssertEqual(PublishModel.joined("", ["a"]), "#a")
        XCTAssertEqual(PublishModel.tag(" #GTA 6! "), "GTA6")
        XCTAssertNil(PublishModel.tag("# "))
    }
}
