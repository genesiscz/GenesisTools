import CoreImage
import SwiftUI
import XCTest
@testable import GenesisKitEditing
@testable import GenesisToolsRecorder

/// A text with a look: the layout is the one that text-layout.ts works out, every letter has its room, a word lights up
/// when it is said, and an edit from before looks were data loads as the TypeScript side loads it.
final class RecorderTextLookTests: XCTestCase {
    private struct Fixture: Decodable {
        struct Case: Decodable {
            var look: String
            var text: String
            var px: Double
            var wrapPx: Double
            var accent: Int?
            var lines: [[String]]
            var letterPx: Double
            var box: [Double]
        }

        var looks: [String: TextLook]
        var cases: [Case]
    }

    private struct OldStyles: Decodable {
        struct Case: Decodable {
            struct Style: Decodable {
                var kind: String
                var color: String
            }

            var old: Style
            var look: String?
            var color: String?
        }

        var cases: [Case]
    }

    private static let folder: URL = {
        var up = URL(fileURLWithPath: #filePath)
        while up.lastPathComponent != "src" { up.deleteLastPathComponent() }
        return up.appendingPathComponent("utils/recording-editor")
    }()

    private func fixture<Value: Decodable>(_ name: String, _ type: Value.Type) throws -> Value {
        try JSONDecoder().decode(type, from: Data(contentsOf: Self.folder.appendingPathComponent("__fixtures__/\(name).json")))
    }

    /// An emoji has to cover a mouth that is near, and a line of words has to leave room for the picture.
    func testATextOfOnlyEmojiMayBeAsLargeAsABackdrop() {
        var note = EditProject.TextNote(id: "t1", startUs: 0, endUs: 1, text: "🤐")
        XCTAssertEqual(note.sizeMax, 0.4)
        note.size = 0.3
        note.say("Shh 🤐")
        XCTAssertEqual(note.size, 0.15)
        XCTAssertTrue(["❤️ 👨‍👩‍👧", "🇨🇿", "1️⃣"].allSatisfy(TextSize.isSticker))
        XCTAssertFalse(["100", "", "©", "Hi"].contains(where: TextSize.isSticker))
    }

    func testTheLayoutIsTheOneThatTypeScriptWorksOut() throws {
        let fixture = try fixture("text-layout", Fixture.self)
        XCTAssertGreaterThan(fixture.cases.count, 40)
        for item in fixture.cases {
            let look = try XCTUnwrap(fixture.looks[item.look])
            let layout = TextCardLayout(text: item.text, look: look, px: item.px, wrapPx: item.wrapPx, accent: item.accent)
            let lines = layout.lines.indices.map { at in layout.words.filter { $0.line == at }.map(\.text) }
            let name = "\(item.look): \(item.text)"
            XCTAssertEqual(lines, item.lines, name)
            // The Mac's own font is measured, not read from the table.
            let near = look.type.font == "system" ? item.px * 0.12 : 0.05
            XCTAssertEqual(layout.px, item.letterPx, accuracy: near, name)
            for (mine, theirs) in zip([layout.box.left, layout.box.top, layout.box.right, layout.box.bottom], item.box) {
                XCTAssertEqual(mine, theirs, accuracy: near, name)
            }
        }
    }

    func testEveryFontIsFoundAndDrawsCzechLetters() throws {
        let fixture = try fixture("text-layout", Fixture.self)
        for (id, look) in fixture.looks where look.type.font != "system" {
            let font = TextFonts.shared.font(look.type)
            XCTAssertEqual(font.family, look.type.font, id)
            let drawn = TextFonts.shared.drawn(font, px: 50, slant: 0)
            for letter in "ěščřžýáíéúůňďťľĺŕôäĚŠČŘŽÝÁÍÉÚŮŇĎŤĽĹŔÔÄ".utf16 {
                var character = letter
                var glyph: CGGlyph = 0
                XCTAssertTrue(CTFontGetGlyphsForCharacters(drawn, &character, &glyph, 1), "\(look.type.font) has no \(letter)")
            }
        }
    }

    /// A view as a png, drawn by a hosting view that is in no window.
    @MainActor private static func png(_ view: some View, size: CGSize, to url: URL) throws {
        let host = NSHostingView(rootView: view.frame(width: size.width, height: size.height))
        host.frame = CGRect(origin: .zero, size: size)
        host.layoutSubtreeIfNeeded()
        RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.2))
        let bitmap = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: host.bounds))
        host.cacheDisplay(in: host.bounds, to: bitmap)
        try XCTUnwrap(bitmap.representation(using: .png, properties: [:])).write(to: url)
    }

    /// A font that he added (the engine's own table, here a bundled file under another name) is set and drawn with its own
    /// letters, also when it was added after the first layout. TEXT_SHOTS names a folder for a picture of it.
    func testAnOwnFontIsSetAndDrawnWithItsOwnLetters() throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("own-fonts-\(UUID().uuidString)")
        defer { try? FileManager.default.trashItem(at: folder, resultingItemURL: nil) }
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let bundled = try XCTUnwrap(FontTables.bundledFolder())
        let fonts = TextFonts(tables: FontTables(bundled: bundled, own: folder))
        var look = TextLook()
        look.type.font = "own-alice-hand"
        let inter = TextCardLayout(text: "Hello there", look: look, px: 100, wrapPx: 4000, fonts: fonts).box

        var table = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: bundled.appendingPathComponent("fonts.json"))) as? [String: Any])
        var row = try XCTUnwrap((table["fonts"] as? [[String: Any]])?.first { $0["family"] as? String == "paytone-one" })
        try FileManager.default.copyItem(at: bundled.appendingPathComponent(try XCTUnwrap(row["file"] as? String)), to: folder.appendingPathComponent("hand.ttf"))
        (row["family"], row["title"], row["file"]) = ("own-alice-hand", "Alice Hand", "hand.ttf")
        table["fonts"] = [row]
        try JSONSerialization.data(withJSONObject: table).write(to: folder.appendingPathComponent("fonts.json"))

        let own = TextCardLayout(text: "Hello there", look: look, px: 100, wrapPx: 4000, fonts: fonts).box
        var paytone = look
        paytone.type.font = "paytone-one"
        let same = TextCardLayout(text: "Hello there", look: paytone, px: 100, wrapPx: 4000, fonts: fonts).box
        XCTAssertEqual(own.right - own.left, same.right - same.left, accuracy: 0.01)
        XCTAssertNotEqual(own.right - own.left, inter.right - inter.left, accuracy: 1)

        let font = fonts.font(look.type)
        XCTAssertEqual(font.family, "own-alice-hand")
        var character: UniChar = 72
        var glyph: CGGlyph = 0
        let drawn = fonts.drawn(font, px: 100, slant: 0)
        XCTAssertTrue(CTFontGetGlyphsForCharacters(drawn, &character, &glyph, 1))
        XCTAssertEqual(CTFontGetAdvancesForGlyphs(drawn, .horizontal, &glyph, nil, 1), fonts.width(of: "H", in: font, px: 100), accuracy: 0.6)

        if let shots = ProcessInfo.processInfo.environment["TEXT_SHOTS"] {
            let card = TextCard(layout: TextCardLayout(text: "Příliš žluťoučký kůň", look: look, px: 90, wrapPx: 900, fonts: fonts), look: look)
            let picture = try XCTUnwrap(card.picture(.rest(words: 3), ink: TextCardInk(fonts: fonts)))
            let ground = CIImage(color: CIColor(red: 0.16, green: 0.2, blue: 0.32)).cropped(to: picture.extent.insetBy(dx: -40, dy: -40))
            try CIContext().writePNGRepresentation(of: picture.composited(over: ground), to: URL(fileURLWithPath: shots).appendingPathComponent("own-font-text.png"), format: .RGBA8, colorSpace: CGColorSpaceCreateDeviceRGB())
            try MainActor.assumeIsolated {
                let door = LookFontDoor(LookLibrary(.caption) { _, _ in .group([:]) }, sentence: \.localizedDescription)
                let sheet = LookAddFontSheet(door: door, file: folder.appendingPathComponent("hand.ttf"), licence: "I bought it") {}
                for (scheme, name) in [(ColorScheme.dark, "font-add"), (.light, "font-add-light")] {
                    try Self.png(sheet.background(Color(nsColor: .windowBackgroundColor)).environment(\.colorScheme, scheme), size: CGSize(width: 360, height: 350),
                                         to: URL(fileURLWithPath: shots).appendingPathComponent("\(name).png"))
                }
                let list = LookFontList(chosen: "kanit", isOptional: false, add: {}) { _ in }
                try Self.png(list.background(Color(nsColor: .windowBackgroundColor)), size: CGSize(width: 264, height: 380), to: URL(fileURLWithPath: shots).appendingPathComponent("font-list.png"))
            }
        }
    }

    /// The letters that are drawn stay inside the room that the layout gives: an accent on a capital is never cut off.
    func testTheInkStaysInsideTheRoom() throws {
        let fixture = try fixture("text-layout", Fixture.self)
        let ink = TextCardInk()
        for (id, var look) in fixture.looks {
            look.shadow = nil
            look.glow = nil
            look.stay = nil
            look.card.turn = 0
            look.accent = nil
            look.said = nil
            let layout = TextCardLayout(text: "ĎÁBELSKÝ žluťoučký kůň", look: look, px: 90, wrapPx: 760)
            let card = TextCard(layout: layout, look: look)
            let picture = try XCTUnwrap(card.picture(.rest(words: layout.words.count), ink: ink), id)
            // A leaning letter hangs over its own width, and a hand-made box has rough edges.
            let tail = look.box?.shape == .bubble || look.box?.shape == .marker || look.box?.shape == .paper ? 0.5 : 0.16
            let room = CGRect(x: layout.box.left, y: -layout.box.bottom, width: layout.box.right - layout.box.left,
                              height: layout.box.bottom - layout.box.top).insetBy(dx: -layout.px * tail, dy: -layout.px * tail)
            XCTAssertTrue(room.contains(picture.extent), "\(id): \(picture.extent) in \(room)")
        }
    }

    func testAWordLightsUpWhenItIsSaid() {
        var look = TextLook()
        look.said = TextLook.Said(fill: TextLook.Paint(color: "#FF0000"), size: 1.2)
        let motion = { (us: Int64) in
            TextCardMotion(look: look, px: 90, moment: TextCardMoment(fromUs: 0, toUs: 2_000_000,
                                                                     words: [(100_000, 500_000), (500_000, 900_000)],
                                                                     atSourceUs: us, speed: 1), shouts: false)
        }
        XCTAssertNil(motion(50_000).saidWord)
        XCTAssertEqual(motion(100_000).saidWord, 0)
        XCTAssertGreaterThan(motion(180_000).lit(0), 0.99, "it is fully lit after 80 ms")
        XCTAssertEqual(motion(499_000).lit(1), 0)
        XCTAssertEqual(motion(500_000).saidWord, 1)
        XCTAssertEqual(motion(700_000).lit(0), 0)
        XCTAssertNil(motion(1_300_000).saidWord, "the light goes when he is quiet")
    }

    /// A part that plays at half speed: the words come later, and their motion takes its own time.
    /// "JEN KLIDNÁPROJÍŽĎKA": the lit word grew over the one beside it.
    func testAWordThatGrowsKeepsTheAirBesideItAndStaysOnItsLine() throws {
        let looks = try fixture("text-layout", Fixture.self).looks.filter { ($0.value.said?.size ?? 1) > 1 }
        XCTAssertGreaterThan(looks.count, 1)
        for (name, look) in looks {
            let layout = TextCardLayout(text: "Jen klidná projížďka městem", look: look, px: 67, wrapPx: 972)
            let card = TextCard(layout: layout, look: look)
            var most = 1.0
            // Slow words, and words so fast that three of them are on their way at once.
            let paces = [400, 40]
            for (pace, ms) in paces.flatMap({ pace in stride(from: 0, through: pace * 4 + 500, by: 10).map { (pace, $0) } }) {
                let words = layout.words.indices.map {
                    TextCardMoment.Word(sinceUs: Int64(ms - $0 * pace) * 1000, lengthUs: Int64(pace) * 1000)
                }
                let moment = TextCardMoment(sinceUs: Int64(ms) * 1000, leftUs: 1 << 40, words: words)
                for at in layout.words.indices {
                    let own = card.ends(of: at, at: moment)
                    let word = layout.words[at]
                    let line = layout.lines[word.line]
                    most = max(most, (own.right - own.left) / word.width)
                    XCTAssertGreaterThanOrEqual(own.left, line.left - 0.01, "\(name): \(word.text) at \(ms) ms")
                    XCTAssertLessThanOrEqual(own.right, line.left + line.width + 0.01, "\(name): \(word.text) at \(ms) ms")
                    guard at > 0, layout.words[at - 1].line == word.line else { continue }
                    let before = layout.words[at - 1]
                    let gap = own.left - card.ends(of: at - 1, at: moment).right
                    XCTAssertEqual(gap, word.x - before.x - before.width, accuracy: 0.01, "\(name): \(before.text) \(word.text) at \(ms) ms")
                }
            }
            XCTAssertEqual(most, look.said?.size ?? 1, accuracy: 0.02, "\(name) grows")
        }
    }

    func testTheTimesFollowTheSpeedOfThePart() {
        let slow = TextCardMoment(fromUs: 0, toUs: 1_000_000, words: [(200_000, 400_000)], atSourceUs: 250_000, speed: 0.5)
        XCTAssertEqual(slow.words[0].sinceUs, 100_000)
        XCTAssertEqual(slow.leftUs, 1_500_000)
    }

    func testATrackMovesTheCentreEvenly() {
        var note = EditProject.TextNote(id: "t1", startUs: 0, endUs: 4_000_000, text: "hej")
        note.track = [EditProject.TextKey(atUs: 1_000_000, x: 0.2, y: 0.4), EditProject.TextKey(atUs: 2_000_000, x: 0.6, y: 0.8)]
        XCTAssertEqual(MotionKeys.placed(note, atSourceUs: 0).x, 0.2)
        XCTAssertEqual(MotionKeys.placed(note, atSourceUs: 1_500_000).x, 0.4, accuracy: 1e-9)
        XCTAssertEqual(MotionKeys.placed(note, atSourceUs: 1_500_000).y, 0.6, accuracy: 1e-9)
        XCTAssertEqual(MotionKeys.placed(note, atSourceUs: 3_000_000).y, 0.8)
    }

    func testALongLineOfATranscriptBecomesCards() {
        var look = TextLook()
        look.card = TextLook.Card(words: 3, letters: 18)
        let line = CaptionTrack.Line(fromUs: 0, toUs: 7_000_000, text: "to je fakt dobrý. no a pak jdeme",
                                     wordStartsUs: (0..<8).map { $0 * 800_000 })
        let cards = CaptionCards.cards(line, look: look)
        XCTAssertEqual(cards.map(\.text), ["to je fakt", "dobrý.", "no a pak", "jdeme"])
        XCTAssertEqual(cards[1].fromUs, 2_400_000)
        XCTAssertEqual(cards[1].toUs, 3_200_000)
        XCTAssertEqual(cards.last?.toUs, 7_000_000)
    }

    func testAnEditFromBeforeLooksWereDataLoadsAsTheTypeScriptSideLoadsIt() throws {
        for item in try fixture("old-captions-style", OldStyles.self).cases {
            let project = EditProject.whole(video: "/x/clip.mp4", durationUs: 1_000_000, width: 1920, height: 1080, cursor: nil, recording: nil)
            var root = try XCTUnwrap(JSONSerialization.jsonObject(with: project.encoded()) as? [String: Any])
            root["captionsStyle"] = ["kind": item.old.kind, "color": item.old.color]
            let loaded = try EditProject.decode(JSONSerialization.data(withJSONObject: root))
            XCTAssertEqual(loaded.captionsLook, item.look)
            let look = item.look.flatMap { loaded.looks?[$0] }
            XCTAssertEqual(look?.said?.fill?.color, item.color)
            // The old karaoke keeps its own drawing (EditRenderer), so it looks the same to the pixel.
            if let look { XCTAssertTrue(look.isOldKaraoke) }
            XCTAssertEqual(loaded.captionsStyle.map(\.color), item.color)
        }
        // A "karaoke" that the file already has keeps its own colour.
        let project = EditProject.whole(video: "/x/clip.mp4", durationUs: 1_000_000, width: 1920, height: 1080, cursor: nil, recording: nil)
        var root = try XCTUnwrap(JSONSerialization.jsonObject(with: project.encoded()) as? [String: Any])
        let own = try JSONSerialization.jsonObject(with: JSONEncoder().encode(TextLook.karaoke(color: "#00FF00")))
        root["looks"] = [TextLook.karaokeID: own]
        root["captionsStyle"] = ["kind": "karaoke", "color": "#FF9F0A"]
        let kept = try EditProject.decode(JSONSerialization.data(withJSONObject: root))
        XCTAssertEqual(kept.captionsLook, TextLook.karaokeID)
        XCTAssertEqual(kept.looks?[TextLook.karaokeID]?.said?.fill?.color, "#00FF00")
        // The look that TypeScript writes for the same edit is the same one.
        let library = try XCTUnwrap(try fixture("text-layout", Fixture.self).looks["karaoke"])
        XCTAssertTrue(library.isOldKaraoke)
    }
}
