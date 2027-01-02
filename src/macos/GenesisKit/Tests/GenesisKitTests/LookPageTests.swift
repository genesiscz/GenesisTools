import SwiftUI
import XCTest
@testable import GenesisKitEditing
import GenesisKitBase

/// The page of a text look: a control for each value that the engine knows, one change for each move, and pictures of it.
@MainActor
final class LookPageTests: XCTestCase {
    func testAPictureThatFailedIsAskedForAgain() async throws {
        struct Refused: Error {}
        var asked = 0
        let row: LookValue = ["id": "mine", "title": "Mine", "owner": "own", "revision": 1, "look": [:]]
        let library = LookLibrary(.text) { method, _ in
            guard method == "styles.pictures" else { return ["styles": [row]] }
            asked += 1
            throw Refused()
        }
        library.retryAfter = .milliseconds(10)
        await library.load()
        let mine = try XCTUnwrap(library.styles?.first)
        XCTAssertNil(library.picture(of: mine))
        try await Task.sleep(for: .milliseconds(150))
        XCTAssertNil(library.picture(of: mine))
        try await Task.sleep(for: .milliseconds(150))
        XCTAssertEqual(asked, 2)
    }

    private struct Field: Decodable {
        let path: String, kind: String
        let least: Double?, most: Double?, options: [String]?, optional: Bool?
    }

    private static let fixtures: URL = {
        var up = URL(fileURLWithPath: #filePath)
        while up.path.count > 1, up.lastPathComponent != "src" { up.deleteLastPathComponent() }
        return up.appendingPathComponent("utils/recording-editor/__fixtures__")
    }()

    private func engineFields() throws -> [Field] {
        try JSONDecoder().decode([Field].self, from: Data(contentsOf: Self.fixtures.appendingPathComponent("text-look-fields.json")))
    }

    /// The looks of the library, as the engine fills them in.
    private static func library() throws -> [String: LookValue] {
        struct Cases: Decodable { let looks: [String: LookValue] }
        return try JSONDecoder().decode(Cases.self, from: Data(contentsOf: fixtures.appendingPathComponent("text-layout.json"))).looks
    }

    /// A shelf as an editor has one, with invented words.
    @Observable final class Shelf: StyleShelf {
        let use: LookUse
        var styles: [LookStyle]?
        var look: LookValue?
        var scope: String? = "all"
        var changes: [LookChange] = []
        var saved: [String] = []
        var copied: [String] = []
        var off: [String: String] = [:]
        var colors: [String] { ["#E8B04A", "#2F6B4F"] }
        var pictures: [String: CGImage] = [:]
        func picture(of style: LookStyle) -> CGImage? { pictures[style.id] }

        init(_ use: LookUse, styles: [LookStyle], chosen: String?) {
            self.use = use
            self.styles = styles
            if let style = styles.first(where: { $0.id == chosen }) { choose(style) }
        }

        func change(_ change: LookChange) {
            changes.append(change)
            look = change.look
        }

        func choose(_ style: LookStyle) { look = style.look.setting("from.style", to: .text(style.id)).setting("from.revision", to: .number(Double(style.revision))) }
        func save(as title: String, over: LookStyle?) { saved.append(title) }
        func copy(_ style: LookStyle, as title: String) { copied.append(title) }
        func rename(_ style: LookStyle, as title: String) { saved.append(title) }
        func restore(_ style: LookStyle, revision: Int) {}
        func forget(_ style: LookStyle) { styles?.removeAll { $0.id == style.id } }
        func why(_ path: String) -> String? { off[path] }
        var scopes: [LookScope] { use == .caption ? [LookScope("all", "All 12 lines"), LookScope("line", "This line"), LookScope("word", "This word", why: "Choose a word first")] : [] }

        func rows(_ place: LookPlace) -> [InspectorRow] {
            func number(_ id: String, _ title: String, _ value: Double, _ range: ClosedRange<Double>, _ sign: String, times: Double = 1) -> InspectorRow {
                var number = InspectorRow.Number(value, in: range, step: 1 / times, words: { "\(Int(($0 * times).rounded())) \(sign)" }, move: { _ in })
                (number.isTyped, number.shownTimes) = (true, times)
                return InspectorRow(id, title, .number(number))
            }
            switch place {
            case .letters: return use == .caption ? [] : [number("wide", "Wide", 0.74, 0.1...1, "%", times: 100)]
            case .time: return use == .caption ? [] : [number("from", "From", 12, 0...60, "s"), number("lasts", "Lasts", 4, 0...30, "s")]
            case .place: return [number("x", "X", 0.5, 0...1, "%", times: 100), number("y", "Y", 0.74, 0...1, "%", times: 100)]
            default: return []
            }
        }
    }

    private func shelf(_ use: LookUse, _ chosen: String) throws -> Shelf {
        let looks = try Self.library(), notes = ["bar-plate", "strip", "plain-line"], first = ["yellow-punch", "outline", "clear", "comic", "red-block", "neon", "white-strip", "candy", "bar-plate"]
        let place = { (id: String) in first.firstIndex(of: id) ?? first.count }
        let ids = looks.keys.filter { !$0.hasPrefix("case-") && notes.contains($0) == (use == .note) }.sorted { (place($0), $0) < (place($1), $1) }
        return Shelf(use, styles: ids.map { LookStyle(id: $0, title: looks[$0]?["title"]?.text ?? $0, look: looks[$0] ?? [:]) }, chosen: chosen)
    }

    /// A look that has every part.
    private func full() -> LookValue {
        let parts = LookStart.all.keys.filter { !$0.contains("#") }.sorted()
        let filled = parts.reduce(LookValue.group([:])) { look, part in look.setting(part, to: LookStart.value(part)) }
        return ["outline.0", "outline.1", "outline.2", "rows.0", "rows.1", "speakers.0", "speakers.1"].reduce(filled) { look, part in
            look.setting(part, to: LookStart.value(LookField.key(part)))
        }.setting("rows.0.box", to: LookStart.value("rows.#.box")).setting("rows.0.fill", to: LookStart.value("rows.#.fill"))
    }

    func testACopyOfAStyleTakesTheValuesThatWereChangedByHand() throws {
        let shelf = try shelf(.text, "yellow-punch"), style = try XCTUnwrap(shelf.chosenStyle)
        shelf.take(copyOf: style, as: "As it is")
        XCTAssertEqual(shelf.copied, ["As it is"])
        shelf.look = shelf.look?.setting("fill.color", to: .text("#12AB34"))
        shelf.take(copyOf: style, as: "With my green")
        XCTAssertEqual(shelf.saved, ["With my green"])
        XCTAssertEqual(shelf.copied, ["As it is"])
    }

    func testACopiedLookTicksOnlyTheRowsThatCanTakeIt() {
        let rows = [CopyLookPanel.Row("a", "One"), CopyLookPanel.Row("b", "Two", takes: false)]
        XCTAssertEqual(CopyLookPanel.ticked("text", among: nil, here: rows), ["a"])
        XCTAssertEqual(CopyLookPanel.ticked("hook", among: "text", here: rows), [])
    }

    func testAColourIsSixHexDigitsAndNoSign() {
        XCTAssertFalse(LookColors.isColor("#+12345"))
        XCTAssertNil(LookColors.read("+12345"))
        XCTAssertTrue(LookColors.isColor("#FFe81a"))
    }

    func testAClickedColourIsNotTakenOverByTheStepBeforeIt() async throws {
        let hand = ColorHand()
        var settled: [String] = []
        hand.stepped("#111111") { settled.append($0) }
        hand.clicked("#222222") { settled.append($0) }
        try await Task.sleep(for: .milliseconds(900))
        XCTAssertEqual(settled, ["#222222"])
    }

    func testAClickElsewhereKeepsTheTypedNumberForTheElementThatHadIt() async throws {
        var kept: [Double] = []
        let number = InspectorRow.Number(2, in: 0...10, step: 0.5, words: { String(format: "%g s", $0) }, move: { kept.append($0) })
        let host = NSHostingView(rootView: InspectorNumberField("From", number).frame(width: 200, height: 40, alignment: .leading))
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 200, height: 40), styleMask: [.borderless], backing: .buffered, defer: false)
        window.contentView = host
        host.layoutSubtreeIfNeeded()
        func field(in view: NSView) -> NSTextField? { view as? NSTextField ?? view.subviews.lazy.compactMap(field).first }
        XCTAssertTrue(window.makeFirstResponder(try XCTUnwrap(field(in: host))))
        try await Task.sleep(for: .milliseconds(200))
        let editor = try XCTUnwrap(window.firstResponder as? NSTextView)
        XCTAssertEqual(editor.selectedRange().length, 3, "the whole value is chosen")
        editor.insertText("5", replacementRange: editor.selectedRange())
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertEqual(kept, [], "nothing is written while a person types")
        let click = try XCTUnwrap(NSEvent.mouseEvent(with: .leftMouseDown, location: NSPoint(x: 180, y: 20), modifierFlags: [], timestamp: 0,
                                                     windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1))
        NSApplication.shared.sendEvent(click)
        XCTAssertEqual(kept, [5], "written before the click counts")
        try await Task.sleep(for: .milliseconds(200))
        XCTAssertEqual(kept, [5], "and only one time")
    }

    func testAFieldThatNobodyTypedInKeepsItsExactNumber() {
        let number = InspectorRow.Number(1.44, in: 0...10, step: 0.01, words: { String(format: "%.1f s", $0) }, move: { _ in })
        XCTAssertNil(InspectorNumberField.kept("1.4 s", given: "1.4 s", of: number))
        XCTAssertEqual(InspectorNumberField.kept("1.6", given: "1.4 s", of: number), 1.6)
    }

    func testANumberThatIsTypedHasNoSlider() {
        func sliders(isTyped: Bool) -> Int {
            var number = InspectorRow.Number(1, in: 0...10, step: 1, words: { "\(Int($0))" }, move: { _ in })
            number.isTyped = isTyped
            var seen = 0
            SliderAudit.saw = { _, _ in seen += 1 }
            defer { SliderAudit.saw = nil }
            let view = NSHostingView(rootView: InspectorRows([InspectorRow("n", "Number", .number(number))]).frame(width: 300, height: 100))
            view.frame = CGRect(x: 0, y: 0, width: 300, height: 100)
            view.layoutSubtreeIfNeeded()
            return seen
        }
        XCTAssertGreaterThan(sliders(isTyped: false), 0)
        XCTAssertEqual(sliders(isTyped: true), 0)
    }

    func testAShiftClickCountsFromWhatIsPickedNow() {
        XCTAssertEqual(WordChips.anchor(of: 1...4, after: (1...4, 4)), 4)
        XCTAssertNil(WordChips.anchor(of: nil, after: (4...4, 4)))
        XCTAssertEqual(WordChips.anchor(of: 2...3, after: (4...4, 4)), 2)
        XCTAssertEqual(WordChips.anchor(of: 2...3, after: (nil, nil)), 2)
    }

    func testAResizeCursorIsPoppedWhenTheControlIsTurnedOffUnderThePointer() {
        var hold = EditorCursorHold()
        XCTAssertNil(hold.pointer(inside: true, enabled: false))
        XCTAssertEqual(hold.pointer(inside: true, enabled: true), .push)
        XCTAssertEqual(hold.pointer(inside: false, enabled: false), .pop)
        XCTAssertNil(hold.pointer(inside: false, enabled: true))
    }

    func testAPrimaryKeyKeepsTheColourThatTheCallerNames() throws {
        func drawn(_ look: KitLook, tint: Color?) throws -> [Int] {
            let surface = look.surface(.primary, scheme: .dark, tint: tint)
            let image = try XCTUnwrap(ImageRenderer(content: Rectangle().fill(surface.fill).frame(width: 4, height: 4)).cgImage)
            let pixel = try XCTUnwrap(NSBitmapImageRep(cgImage: image).colorAt(x: 2, y: 2)?.usingColorSpace(.sRGB))
            return [pixel.redComponent, pixel.greenComponent, pixel.blueComponent].map { Int(($0 * 255).rounded()) }
        }
        let red = Color(.sRGB, red: 0.75, green: 0.18, blue: 0.22)
        for look in [KitLook.keys, .paper] {
            let tinted = try drawn(look, tint: red)
            XCTAssertGreaterThan(tinted[0], tinted[1] + 80, "\(look.rawValue): the fill is not the red that was named")
            XCTAssertEqual(look.surface(.primary, scheme: .dark, tint: red).label, .white, look.rawValue)
            XCTAssertNotEqual(try drawn(look, tint: nil), tinted)
        }
        XCTAssertEqual(KitSurface.letters(on: .yellow), .black)
    }

    func testEveryValueOfTheLookHasAControl() throws {
        let known = Set(try engineFields().map(\.path)).subtracting(LookField.named.keys), look = full()
        for use in LookUse.allCases { for hasSize in [false, true] {
            let shown = Set(use.groups(look, hasSize: hasSize).flatMap(\.lines).flatMap { $0.fields(look) }.map(LookField.key))
            let left = Set(known.filter { path in use.leftOut.keys.contains { path == $0 || path.hasPrefix("\($0).") } })
            XCTAssertEqual(known.subtracting(shown).subtracting(left).sorted(), [], "\(use.rawValue): a value without a control. Give it one in LookGroups.swift, or a reason in leftOut")
            XCTAssertEqual(shown.intersection(left).sorted(), [], "\(use.rawValue): a value that is left out has a control")
        } }
    }

    private final class Widths { var of: [Int: CGFloat] = [:] }

    /// A line that is wider than the page pushes the whole page out of its window.
    func testEveryLineFitsTheSmallestPage() throws {
        let changed = full().setting("from.style", to: "candy").setting("come.by", to: "letter").setting("box.come.how", to: "none")
        for use in LookUse.allCases {
            let shelf = try shelf(use, use == .note ? "strip" : "candy")
            shelf.look = changed.setting("from.style", to: .text(use == .note ? "strip" : "candy"))
            let hand = LookHand(shelf: shelf), opened = LookOpened(empty), lines = use.groups(changed, hasSize: true).flatMap(\.lines)
            for (isNarrow, page) in [(true, 284.0), (false, 350.0)] {
                let widths = Widths(), rows = lines.map { ($0, page) } + lines.flatMap(\.more).map { ($0, page - 11) }
                let view = VStack(alignment: .leading) {
                    ForEach(Array(rows.enumerated()), id: \.offset) { place, row in
                        LookLineView(line: row.0, hand: hand, opened: opened)
                            .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { widths.of[place] = $0 }
                            .frame(width: row.1, alignment: .leading)
                    }
                }
                let window = window(view.environment(\.lookIsNarrow, isNarrow), NSSize(width: page + 60, height: 3000))
                defer { window.orderOut(nil) }
                XCTAssertEqual(widths.of.count, rows.count, "every line was laid out")
                for (place, width) in widths.of.sorted(by: { $0.key < $1.key }) where width > rows[place].1 + 0.5 {
                    XCTFail("\(use.rawValue): \(rows[place].0.title) is \(Int(width)) wide on a page of \(Int(rows[place].1))")
                }
            }
        }
    }

    func testTheTableOfTheAppIsTheOneOfTheEngine() throws {
        let engine = try engineFields()
        XCTAssertEqual(Set(LookField.all.map(\.path)).subtracting(engine.map(\.path)).sorted(), [])
        for field in engine where LookField.named[field.path] == nil {
            let mine = try XCTUnwrap(LookField[field.path], "\(field.path) is not in LookField.all")
            // The paint of one line or one word can be missing as a whole, and then its first colour is what is missing.
            XCTAssertEqual(mine.isOptional, field.optional ?? field.path.hasSuffix(".fill.color"), field.path)
            switch mine.kind {
            case .number(let range, _, _, _):
                XCTAssertEqual(field.kind, "number", field.path)
                XCTAssertEqual([range.lowerBound, range.upperBound], [field.least, field.most], field.path)
            case .choice(let options): XCTAssertEqual(options.map(\.id), field.options, field.path)
            case .flag: XCTAssertEqual(field.kind, "flag", field.path)
            case .color: XCTAssertEqual(field.kind, "color", field.path)
            case .font: XCTAssertEqual(field.kind, "text", field.path)
            }
        }
    }

    func testAPartStartsWithValuesThatTheEngineTakes() throws {
        let engine = Dictionary(uniqueKeysWithValues: try engineFields().map { ($0.path, $0) })
        func check(_ value: LookValue, _ path: String) {
            switch value {
            case .group(let fields): for (name, child) in fields { check(child, "\(path).\(name)") }
            case .number(let number):
                guard let field = engine[path] else { return XCTFail("\(path) is no field") }
                XCTAssertGreaterThanOrEqual(number, field.least ?? 0, path)
                XCTAssertLessThanOrEqual(number, field.most ?? 0, path)
            case .text(let text): if let options = engine[path]?.options { XCTAssertTrue(options.contains(text), path) } else { XCTAssertNotNil(engine[path], path) }
            case .flag: XCTAssertEqual(engine[path]?.kind, "flag", path)
            default: break
            }
        }
        for (path, value) in LookStart.all { check(value, path) }
    }

    func testTakingOutWhatIsNotThereChangesNothing() {
        let look: LookValue = ["size": 0.1, "glow": .none, "outline": [["width": 0.1]]]
        for path in ["size.value", "glow.color", "outline.0.width.more", "box.edge"] {
            XCTAssertEqual(look.setting(path, to: nil), look, path)
        }
    }

    func testAValueGoesToItsPlaceAndANewPartIsWhole() throws {
        let look = try XCTUnwrap(try Self.library()["bar-plate"])
        XCTAssertEqual(look["rows.1.size"]?.number, 0.6)
        XCTAssertEqual(look.setting("box.bar.width", to: 0.3)["box.bar.width"]?.number, 0.3)
        XCTAssertNil(look.setting("box", to: nil)["box.bar.width"])
        let glowing = look.setting("glow.size", to: 0.5)
        XCTAssertEqual(glowing["glow.size"]?.number, 0.5)
        XCTAssertNotNil(glowing["glow.color"], "a new glow has its colour at once")
        XCTAssertEqual(look.setting("outline.0.width", to: 0.2)["outline.0.color"]?.text, "#000000")
        XCTAssertEqual(look.setting("said.box.padX", to: 0.2)["said.size"]?.number, 1)
        let shelf = Shelf(.text, styles: [LookStyle(id: "none", title: "None", look: [:])], chosen: "none")
        LookHand(shelf: shelf).set("box.bar.side", to: "top")
        XCTAssertEqual(shelf.look?["box.opacity"]?.number, 0, "a bar alone brings no box that is seen")
        XCTAssertEqual(try LookValue(look), look, "it goes through JSON and comes back")
    }

    private func line(_ about: String, _ title: String, _ shelf: Shelf) throws -> LookLine {
        func all(_ lines: [LookLine]) -> [LookLine] { lines.flatMap { [$0] + all($0.more) } }
        return try XCTUnwrap(all(shelf.use.groups(try XCTUnwrap(shelf.look)).flatMap(\.lines)).first { $0.about == about && $0.title == title })
    }

    func testAPartThatWasTakenAwayIsMarkedAndComesBack() throws {
        let box: LookValue = try XCTUnwrap(LookStart.value("box")).setting("edge", to: LookStart.value("box.edge"))
        let outline = try XCTUnwrap(LookStart.value("outline.#"))
        let style = LookStyle(id: "edged", title: "Edged", look: ["box": box, "outline": [outline, outline.setting("width", to: 0.3)]])
        let shelf = Shelf(.text, styles: [style], chosen: "edged")

        LookHand(shelf: shelf).set("box.edge", to: nil)
        var hand = LookHand(shelf: shelf)
        let edge = try line("box.edge", "Edge", shelf)
        XCTAssertFalse(hand.changed(edge).isEmpty, "a switched off edge is a change of the line")
        XCTAssertFalse(hand.changed(try line("box", "Box", shelf)).isEmpty, "and of the box that holds it")
        hand.putBack(hand.changed(edge), name: "Edge")
        XCTAssertEqual(shelf.look?["box.edge"], style.look["box.edge"])

        LookHand(shelf: shelf).set("outline", to: [outline.setting("color", to: "#112233")])
        hand = LookHand(shelf: shelf)
        let first = try line("outline", "Outline", shelf)
        XCTAssertTrue(hand.changed(first).contains("outline"), "a line fewer than the style has")
        hand.putBack(hand.changed(first), name: "Outline")
        XCTAssertEqual(shelf.look?["outline"], style.look["outline"])
    }

    func testARefusedValueIsNotWritten() throws {
        let shelf = try shelf(.caption, "yellow-punch")
        shelf.off = ["fill.to": "This clip has one colour", "speakers.0": "He is the only one"]
        let hand = LookHand(shelf: shelf)
        hand.set("fill.to", to: "#FF4A36")
        hand.set("speakers.0", to: "#FF4A36")
        hand.set("fill", values: ["to": "#FF4A36"])
        XCTAssertEqual(shelf.changes, [])
        hand.set("fill.color", to: "#FF4A36")
        XCTAssertEqual(shelf.changes.count, 1, "the first colour stays free")
    }

    func testAMoveIsOneStepAtItsEnd() throws {
        let shelf = try shelf(.note, "bar-plate"), hand = LookHand(shelf: shelf)
        let width = try XCTUnwrap(hand.number("box.bar.width"))
        XCTAssertEqual(width.number.words(0.15), "15")
        width.number.move(0.2)
        width.number.settle?(0.25)
        XCTAssertEqual(shelf.changes.map(\.isHeld), [true, false])
        XCTAssertEqual(shelf.changes.last?.look["box.bar.width"]?.number, 0.25)
        XCTAssertEqual(shelf.changes.last?.name, "Thickness of the bar")
        XCTAssertTrue(shelf.isChanged)
    }

    func testAValueThatDoesNothingSaysWhy() throws {
        let shelf = try shelf(.note, "bar-plate"), hand = LookHand(shelf: shelf)
        XCTAssertEqual(hand.why("type.weight"), "Montserrat comes in one weight, 900")
        XCTAssertNil(hand.why("type.italic"), "Montserrat has upright and leaning letters")
        XCTAssertEqual(hand.why("come.spring"), "Only a pop springs")
        XCTAssertNil(hand.why("box.radius"))
        shelf.look = shelf.look?.setting("box.come", to: LookStart.value("box.come")).setting("box.leave", to: LookStart.value("box.leave"))
        XCTAssertNil(LookHand(shelf: shelf).why("box.come.ms"))
        shelf.look = shelf.look?.setting("box.come.how", to: "none").setting("box.leave.how", to: "none")
        let atOnce = LookHand(shelf: shelf)
        XCTAssertEqual(["box.come.ms", "box.come.barMs", "box.leave.ms"].map(atOnce.why), ["It is there at once", "It is there at once", "It is gone at once"])
        XCTAssertNil(atOnce.why("box.come.leadMs"), "the letters still wait for it")
        shelf.look = shelf.look?.setting("box.come", to: nil)
        XCTAssertNil(LookHand(shelf: shelf).why("box.leave.ms"), "without a way in, it says how early the letters go")
        shelf.off = ["said": "Nobody says this text"]
        XCTAssertEqual(hand.why("said.fill.color"), "Nobody says this text")
    }

    func testTheLibraryAnswersTheShelf() async throws {
        let look = try XCTUnwrap(try Self.library()["strip"])
        var asked: [String] = [], params: [LookValue] = [], revision = 1.0
        let library = LookLibrary(.note) { method, sent in
            asked.append(method)
            params.append(sent)
            let mine: LookValue = ["id": "my-strip", "title": "My strip", "owner": "own", "revision": .number(revision), "basedOn": ["id": "strip", "revision": 1], "look": look]
            if method == "styles.save" { revision += 1 }
            return method == "styles.list" ? ["styles": [["id": "strip", "title": "Name strip", "owner": "built-in", "revision": 1, "basedOn": .none, "look": look], mine]]
                : method == "styles.pictures" ? ["pictures": [:]] : ["style": mine]
        }
        await library.load()
        let strip = try XCTUnwrap(library.styles?.first), copy = strip.copyForAnEdit
        XCTAssertEqual(copy["from.style"]?.text, "strip")
        XCTAssertNil(library.picture(of: strip))
        XCTAssertNil(library.picture(of: strip))
        let saved = await library.save(copy.setting("type.size", to: 1.2), as: "My strip")
        XCTAssertEqual(saved?.id, "my-strip")
        let sent = try XCTUnwrap(params[1])
        XCTAssertEqual([sent["basedOn"]?.text, sent["look.from.style"]?.text, sent["uses.0"]?.text], ["strip", nil, "note"])
        XCTAssertEqual(library.styles?.last?.earlier, [1], "the list is new after a save")
        try await Task.sleep(for: .milliseconds(120))
        XCTAssertEqual(asked, ["styles.list", "styles.save", "styles.list", "styles.pictures"], "a page asks for its pictures once")
    }

    func testAFailureStaysUntilTheNextThingThatAPersonDoes() async throws {
        struct Refused: Error { let method: String }
        var refused: Set<String> = ["styles.forget"], asked: [String] = []
        let row: LookValue = ["id": "mine", "title": "Mine", "owner": "own", "revision": 1, "look": [:]]
        let library = LookLibrary(.text) { method, _ in
            asked.append(method)
            if refused.contains(method) { throw Refused(method: method) }
            return method == "styles.pictures" ? ["pictures": [:]] : ["styles": [row]]
        }
        await library.load()
        let mine = try XCTUnwrap(library.styles?.first)
        await library.forget(mine)
        XCTAssertEqual((library.problem as? Refused)?.method, "styles.forget")
        XCTAssertEqual(asked, ["styles.list", "styles.forget"], "nothing changed, so nothing is read again")
        XCTAssertNil(library.picture(of: mine))
        try await Task.sleep(for: .milliseconds(150))
        XCTAssertEqual(asked.last, "styles.pictures")
        XCTAssertEqual((library.problem as? Refused)?.method, "styles.forget", "a picture does not take the failure away")

        refused = ["styles.pictures"]
        await library.load()
        library.seen([mine], word: "hurá")
        try await Task.sleep(for: .milliseconds(150))
        XCTAssertEqual(asked.last, "styles.pictures")
        XCTAssertNil(library.problem, "nobody asked for a picture, so nothing failed for him")
    }

    func testTheTilesThatAreSeenTakeHisWord() async throws {
        let look = try XCTUnwrap(try Self.library()["candy"]), png = FileManager.default.temporaryDirectory.appendingPathComponent("tile-\(UUID().uuidString).png")
        let bitmap = try XCTUnwrap(NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 4, pixelsHigh: 2, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                                                    colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0))
        try XCTUnwrap(bitmap.representation(using: .png, properties: [:])).write(to: png)
        defer { try? FileManager.default.removeItem(at: png) }
        var asked: [[String]] = []
        let rows = (1...3).map { LookValue.group(["id": .text("s\($0)"), "title": "S", "owner": "built-in", "revision": 1, "look": look]) }
        let library = LookLibrary(.caption) { method, params in
            guard method == "styles.pictures" else { return ["styles": .list(rows)] }
            let ids = params["ids"]?.list?.compactMap(\.text) ?? []
            asked.append([params["word"]?.text ?? "fixed"] + ids)
            return ["pictures": .group(Dictionary(uniqueKeysWithValues: ids.map { ($0, .text(png.path)) }))]
        }
        await library.load()
        let styles = try XCTUnwrap(library.styles)
        styles.forEach { _ = library.picture(of: $0) }
        library.seen(Array(styles.prefix(2)), word: "hurá")
        library.seen(Array(styles.prefix(2)), word: "hurá")
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertEqual(asked, [["fixed", "s1", "s2", "s3"], ["hurá", "s1", "s2"]], "the fixed word first, then one call for what is seen")
        XCTAssertFalse(try XCTUnwrap(library.picture(of: styles[0])) === XCTUnwrap(library.picture(of: styles[0], word: "")))
        XCTAssertNotNil(library.picture(of: styles[2]), "a style that nobody saw keeps the fixed word")
    }

    /// A save that lands while a picture is drawn gives the style another revision; the old picture is not its picture.
    func testAPictureOfAnOlderRevisionIsNotKeptForTheNewOne() async throws {
        let look = try XCTUnwrap(try Self.library()["candy"]), png = FileManager.default.temporaryDirectory.appendingPathComponent("tile-\(UUID().uuidString).png")
        let bitmap = try XCTUnwrap(NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 4, pixelsHigh: 2, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                                                    colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0))
        try XCTUnwrap(bitmap.representation(using: .png, properties: [:])).write(to: png)
        defer { try? FileManager.default.removeItem(at: png) }
        var revision = 1.0
        let library = LookLibrary(.text) { method, _ in
            guard method == "styles.pictures" else {
                return ["styles": [["id": "mine", "title": "Mine", "owner": "own", "revision": .number(revision), "look": look]]]
            }
            try await Task.sleep(for: .milliseconds(150))
            return ["pictures": ["mine": .text(png.path)]]
        }
        await library.load()
        XCTAssertNil(library.picture(of: try XCTUnwrap(library.styles?.first)))
        try await Task.sleep(for: .milliseconds(80))
        revision = 2
        await library.load()
        let newer = try XCTUnwrap(library.styles?.first)
        try await Task.sleep(for: .milliseconds(160))
        XCTAssertNil(library.picture(of: newer), "drawn from revision 1")
    }

    func testAnAddedFontDrawsTheStylePicturesAgain() async throws {
        var drawn = 0
        let look: LookValue = ["type": ["font": "own-hand"]]
        let library = LookLibrary(.text) { method, _ in
            if method == "styles.pictures" {
                drawn += 1
                return ["pictures": [:]]
            }
            if method == "styles.list" { return ["styles": [["id": "mine", "title": "Mine", "owner": "own", "revision": 1, "look": look]]] }
            return ["warnings": []]
        }
        await library.load()
        XCTAssertNil(library.picture(of: try XCTUnwrap(library.styles?.first)))
        try await Task.sleep(for: .milliseconds(150))
        _ = await library.addFont(path: "hand.ttf", licence: "mine", title: "")
        try await Task.sleep(for: .milliseconds(150))
        XCTAssertEqual(drawn, 2, "the same revision, with other letters")
    }

    func testThePicturesOfOldWordsAndOfGoneStylesAreLetGo() async throws {
        let look = try XCTUnwrap(try Self.library()["candy"]), png = FileManager.default.temporaryDirectory.appendingPathComponent("tile-\(UUID().uuidString).png")
        let bitmap = try XCTUnwrap(NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 4, pixelsHigh: 2, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                                                    colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0))
        try XCTUnwrap(bitmap.representation(using: .png, properties: [:])).write(to: png)
        defer { try? FileManager.default.removeItem(at: png) }
        var revision = 1.0
        let library = LookLibrary(.caption) { method, params in
            guard method == "styles.pictures" else { return ["styles": .list([.group(["id": "s1", "title": "S", "owner": "own", "revision": .number(revision), "look": look])])] }
            return ["pictures": .group(Dictionary(uniqueKeysWithValues: (params["ids"]?.list?.compactMap(\.text) ?? []).map { ($0, .text(png.path)) }))]
        }
        await library.load()
        let styles = try XCTUnwrap(library.styles)
        for index in 0..<LookLibrary.mostWords + 3 {
            library.seen(styles, word: "word\(index)")
            try await Task.sleep(for: .milliseconds(120))
        }
        XCTAssertEqual(library.pictureCount, LookLibrary.mostWords, "one style, and no more words than the library keeps")
        revision = 2
        await library.load()
        XCTAssertEqual(library.pictureCount, 0, "the style was saved over")
    }

    func testTheArrowsReachTheRowOfTheWholeText() {
        let ids = LookFontList.ids(["kanit", "system"], isOptional: true, isFinding: false)
        XCTAssertEqual(ids.first, LookFontList.inherited)
        XCTAssertEqual(LookFontList.step(from: "kanit", by: -1, in: ids), LookFontList.inherited)
        XCTAssertEqual(LookFontList.step(from: LookFontList.inherited, by: -1, in: ids), LookFontList.inherited)
        XCTAssertEqual(LookFontList.ids(["kanit"], isOptional: true, isFinding: true), ["kanit"])
    }

    func testTheStrongWordIsShortAndComesBack() {
        XCTAssertEqual(StrongWord.of(["Alice vaří polévku", "hurá, hurá, hurá", "Zítra bude pršet"]), "hurá")
        XCTAssertEqual(StrongWord.of(["tady je alice", "Pozor!", "to je m*eno 12345"]), "Pozor")
        XCTAssertEqual(StrongWord.of(["jo", "nejneobhospodařovávatelnějšími"]), nil)
        XCTAssertEqual(StrongWord.of(["hello 世界你好"]), "hello", "letters without capitals are not shouted")
    }

    func testAStickerIsAtLeastOneEmoji() {
        XCTAssertTrue(TextSize.isSticker("🤐 🔥"))
        XCTAssertFalse(TextSize.isSticker(" \n"))
        XCTAssertFalse(TextSize.isSticker(""))
        XCTAssertEqual(TextSize.most("  ", behindPerson: false), 0.15)
    }

    func testTheColoursKeepTheirPlaces() {
        let row = LookColors.beside("#123456", own: "#FFE81A", style: ["#FFE81A", "#000000"], clip: ["#E8B04A"], most: 4)
        XCTAssertEqual(row, ["#FFE81A", "#000000", "#E8B04A", "#123456"])
        XCTAssertEqual(LookColors.beside("#FFE81A", own: "#FFE81A", style: ["#000000", "#08080A"], clip: [], most: 3), ["#FFE81A", "#000000", "#FFFFFF"], "two blacks are one choice")
        XCTAssertEqual(LookColors.read("ffe"), "#FFFFEE")
        XCTAssertNil(LookColors.read("sun"))
    }

    func testTheFontsAreTheOnesOfTheRenderer() {
        XCTAssertEqual(LookFonts.shared.list.filter { !$0.isOwn }.count, 23, "22 families and the Mac's own")
        XCTAssertEqual(LookFonts.shared.list.last?.id, "system")
        XCTAssertEqual(LookFonts.shared["system"]?.weights, [600], "the weight that the renderer draws it in")
        XCTAssertEqual(LookNumber.read("1:05.2"), 65.2)
        XCTAssertEqual(LookNumber.read("12,5 %"), 12.5)
    }

    private func window(_ view: some View, _ size: NSSize) -> NSWindow {
        _ = NSApplication.shared
        // Shown, as SwiftUI needs for a press, but invisible and under every window; never key.
        let window = NSWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.alphaValue = 0
        window.level = NSWindow.Level(rawValue: -1000)
        window.contentView = NSHostingView(rootView: view.frame(width: size.width, height: size.height).environment(\.editorSkin, .cutout).kitLook(.keys))
        window.orderFrontRegardless()
        pump(0.3)
        return window
    }

    private func pump(_ seconds: Double) { RunLoop.main.run(until: Date().addingTimeInterval(seconds)) }

    private func press(_ characters: String, _ code: UInt16, shift: Bool = false, times: Int = 1, in window: NSWindow) throws {
        for type in Array(repeating: NSEvent.EventType.keyDown, count: times) + [.keyUp] {
            window.sendEvent(try XCTUnwrap(NSEvent.keyEvent(with: type, location: .zero, modifierFlags: shift ? .shift : [], timestamp: ProcessInfo.processInfo.systemUptime,
                                                            windowNumber: window.windowNumber, context: nil, characters: characters, charactersIgnoringModifiers: characters,
                                                            isARepeat: false, keyCode: code)))
            pump(0.05)
        }
        pump(0.1)
    }

    private func fields(_ view: NSView?) -> [NSTextField] {
        guard let view else { return [] }
        return ((view as? NSTextField).map { $0.isEditable ? [$0] : [] } ?? []) + view.subviews.flatMap(fields)
    }

    private struct OneNumber: View {
        let shelf: Shelf
        var body: some View { LookNumberField(hand: LookHand(shelf: shelf), path: "box.bar.width", isTitled: true) }
    }

    func testTheKeyboardChangesANumber() throws {
        let shelf = try shelf(.note, "bar-plate"), window = window(OneNumber(shelf: shelf), NSSize(width: 170, height: 40))
        defer { window.orderOut(nil) }
        let field = try XCTUnwrap(fields(window.contentView).first)
        XCTAssertTrue(window.makeFirstResponder(field))
        pump(0.2)
        try press("\u{F700}", 126, times: 3, in: window)
        XCTAssertEqual(shelf.look?["box.bar.width"]?.number ?? 0, 0.18, accuracy: 0.0001)
        XCTAssertEqual(shelf.changes.map(\.isHeld), [true, true, true, false], "three presses under one finger are one step")
        try press("\u{F700}", 126, shift: true, in: window)
        XCTAssertEqual(shelf.look?["box.bar.width"]?.number ?? 0, 0.28, accuracy: 0.0001)
        field.currentEditor()?.selectAll(nil)
        try press("9", 25, in: window)
        try press("\r", 36, in: window)
        XCTAssertEqual(shelf.look?["box.bar.width"]?.number ?? 0, 0.09, accuracy: 0.0001)
        XCTAssertEqual(shelf.changes.last?.isHeld, false)
    }

    func testADragOnANumberIsOneStep() throws {
        let shelf = try shelf(.note, "bar-plate"), window = window(OneNumber(shelf: shelf), NSSize(width: 170, height: 40))
        defer { window.orderOut(nil) }
        func mouse(_ type: NSEvent.EventType, _ x: CGFloat) throws {
            window.sendEvent(try XCTUnwrap(NSEvent.mouseEvent(with: type, location: CGPoint(x: x, y: 20), modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                                                              windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1)))
            pump(0.05)
        }
        try mouse(.leftMouseDown, 30)
        for x in stride(from: CGFloat(36), through: 60, by: 6) { try mouse(.leftMouseDragged, x) }
        try mouse(.leftMouseUp, 60)
        pump(0.1)
        XCTAssertEqual(shelf.look?["box.bar.width"]?.number ?? 0, 0.25, accuracy: 0.0001)
        XCTAssertEqual(shelf.changes.filter { !$0.isHeld }.count, 1)
        XCTAssertEqual(shelf.changes.last?.isHeld, false)
    }

    /// How long the page needs for one step of a hand, with every value open. It prints, and it is no gate.
    func testTheCostOfAStep() throws {
        guard ProcessInfo.processInfo.environment["LOOK_SHOTS"] != nil else { throw XCTSkip("only beside the pictures") }
        let shelf = try shelf(.caption, "yellow-punch"), window = window(LookPage(shelf), NSSize(width: 382, height: 900))
        defer { window.orderOut(nil) }
        let hand = LookHand(shelf: shelf)
        var times: [Double] = []
        for step in 0..<60 {
            let start = CACurrentMediaTime()
            hand.set("type.size", to: .number(1 + Double(step) / 100), isHeld: true)
            window.contentView?.layoutSubtreeIfNeeded()
            window.displayIfNeeded()
            times.append((CACurrentMediaTime() - start) * 1000)
            pump(0.005)
        }
        let sorted = times.sorted()
        print(String(format: "look step p50 %.1f ms p95 %.1f ms (debug build)", sorted[30], sorted[57]))
    }

    /// Pictures of the pages for a person, alone and in the whole window: LOOK_SHOTS names the folder. LOOK_PICTURES is a json
    /// of style ids with the pictures that the app drew of them.
    func testPictures() throws {
        let asked = ProcessInfo.processInfo.environment
        guard let folder = asked["LOOK_SHOTS"].map({ URL(fileURLWithPath: $0) }) else { throw XCTSkip("LOOK_SHOTS names the folder of the pictures") }
        let drawn = try asked["LOOK_PICTURES"].map { try JSONDecoder().decode([String: String].self, from: Data(contentsOf: URL(fileURLWithPath: $0))) } ?? [:]
        for (use, chosen, name) in [(LookUse.caption, "yellow-punch", "captions"), (.text, "karaoke", "text"), (.note, "bar-plate", "notes")] {
            let shelf = try shelf(use, chosen)
            shelf.pictures = drawn.compactMapValues { NSImage(contentsOfFile: $0)?.cgImage(forProposedRect: nil, context: nil, hints: nil) }
            for scheme in [ColorScheme.dark, .light] {
                try shot(LookPage(shelf, opened: LookOpened(empty)), CGSize(width: 382, height: 1500), scheme, folder, "\(name)-page")
                let all = LookOpened(empty)
                all.lines = Set(use.groups(try XCTUnwrap(shelf.look)).flatMap(\.lines).map(\.id))
                try shot(LookPage(shelf, opened: all), CGSize(width: 382, height: 2300), scheme, folder, "\(name)-every-value")
                for size in [CGSize(width: 1500, height: 940), CGSize(width: 1100, height: 720)] {
                    try shot(shell(shelf, use), size, scheme, folder, "\(name)-\(Int(size.width))")
                }
            }
        }
        let shelf = try shelf(.note, "bar-plate"), hand = LookHand(shelf: shelf)
        try shot(LookColorCard(hand: hand, path: "rows.1.fill.color"), CGSize(width: 252, height: 330), .dark, folder, "colour-card")
        try shot(LookFontList(chosen: "kanit", isOptional: true) { _ in }, CGSize(width: 264, height: 380), .dark, folder, "font-list")
    }

    private var empty: UserDefaults { let name = "look.\(UUID().uuidString)"; return UserDefaults(suiteName: name) ?? .standard }

    private func shot(_ view: some View, _ size: CGSize, _ scheme: ColorScheme, _ folder: URL, _ name: String) throws {
        let whole = view.background(EditorSkin.cutout.colors.window).environment(\.editorSkin, .cutout).environment(\.colorScheme, scheme).kitLook(.keys)
        try HostedShot.write(whole, size: size, to: folder.appendingPathComponent("\(name)\(scheme == .dark ? "" : "-light").png"))
    }

    /// The window of an editor with nothing real but the page.
    private func shell(_ shelf: Shelf, _ use: LookUse) -> some View {
        let tools = ToolNames.table.map { name in EditorTool(name.id) { _ in name.id == use.tool ? AnyView(LookPage(shelf, opened: LookOpened(self.empty))) : AnyView(EmptyView()) } }
        return ToolShell(ToolTable([tools]), open: use.tool, context: context, shape: 9.0 / 16, timelineHeight: { $0 * 0.33 }) { _ in Color.clear } stage: {
            RoundedRectangle(cornerRadius: 18).fill(Color(white: 0.3))
        } start: { EmptyView() } keys: { Color.clear } timeline: { _ in Color.clear }
    }

    private final class Clock: TimelineClock { var outUs: Int64 = 0 }
    private var context: ToolContext { ToolContext(editPath: "/tmp/alice/edit.json", clock: Clock(), choose: { _ in }, open: { _ in }) }
}
