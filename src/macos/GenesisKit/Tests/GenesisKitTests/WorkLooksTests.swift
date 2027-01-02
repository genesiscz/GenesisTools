import AppKit
import Foundation
import GenesisKitBase
import SwiftUI
import XCTest
@testable import GenesisKit

/// The native Work screen's label looks, time verdicts, date words and web settings are mirrors of the web's rules.
/// The web's own functions write the tables under src/work/ui/lib/__fixtures__/ (make.ts, checked by
/// foundation.test.ts); each case of each table must give the same answer here.
final class WorkLooksTests: XCTestCase {
    private static var fixtures: URL {
        URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent() // src/macos/GenesisKit
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent() // the checkout
            .appendingPathComponent("src/work/ui/lib/__fixtures__")
    }

    private func table<T: Decodable>(_ name: String, as type: T.Type) throws -> T {
        let data = try Data(contentsOf: Self.fixtures.appendingPathComponent(name))
        return try JSONDecoder().decode(T.self, from: data)
    }

    private func calendar(_ zone: String) throws -> Calendar {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try XCTUnwrap(TimeZone(identifier: zone))
        return calendar
    }

    private func instant(_ iso: String) throws -> Date {
        let reader = ISO8601DateFormatter()
        reader.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return try XCTUnwrap(reader.date(from: iso), iso)
    }

    /// Every mismatch in one failure, the first ones in full, so a drift reads as one list and not 600 failures.
    private func assertNoMismatch(_ mismatches: [String], of total: Int, _ what: String,
                                  file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertGreaterThan(total, 0, "the \(what) table holds no case", file: file, line: line)
        XCTAssert(mismatches.isEmpty, "\(mismatches.count) of \(total) \(what) differ from the web:\n"
            + mismatches.prefix(12).joined(separator: "\n"), file: file, line: line)
    }

    // MARK: Labels

    private struct LabelTable: Decodable {
        let colors: [String]
        let icons: [String]
        let cases: [Case]

        struct Case: Decodable {
            let name: String
            let doc: GenesisToolsJSON
            let projects: [String]
            let fill: String
            let looks: [Look]
        }

        struct Look: Decodable {
            let kind: String
            let value: String
            let color: String
            let icon: String
            let fill: String
            let words: String
            let letters: String
        }
    }

    func testEveryLabelLookOfTheWebIsTheSameHere() throws {
        let table = try table("label-looks.json", as: LabelTable.self)
        var mismatches: [String] = []
        var total = 0
        for entry in table.cases {
            let raw = try JSONEncoder().encode(entry.doc)
            let doc = WorkLabelsDoc(jsonData: raw)
            let fill = try XCTUnwrap(WorkLabelFill(rawValue: entry.fill))
            let world = WorkLabelWorld(doc: doc, projects: entry.projects, fill: fill)
            for expected in entry.looks {
                total += 1
                let kind = try XCTUnwrap(WorkLabelKind(rawValue: expected.kind))
                let look = world.look(kind, expected.value)
                let got = "\(look.color) \(look.icon) \(look.fill.rawValue) | \(WorkLabelWords.words(kind, expected.value))"
                    + " | \(WorkLabelWords.letters(expected.value))"
                let want = "\(expected.color) \(expected.icon) \(expected.fill) | \(expected.words) | \(expected.letters)"
                if got != want {
                    mismatches.append("\(entry.name): \(expected.kind) \"\(expected.value)\": web \(want), here \(got)")
                }
            }
        }
        assertNoMismatch(mismatches, of: total, "label looks")
    }

    func testEveryColourAndIconOfTheWebHasANativeEntry() throws {
        let table = try table("label-looks.json", as: LabelTable.self)
        XCTAssertEqual(Set(WorkLabelPalette.colorIds), Set(table.colors), "the colour ids differ from the web's")
        for id in table.colors {
            XCTAssertNotNil(WorkLabelPalette.color(id), "no native colour for \(id)")
        }
        let glyphs = table.icons.filter { !WorkLabelPalette.marks.contains($0) }
        XCTAssertEqual(Set(WorkLabelPalette.symbols.keys), Set(glyphs), "the icon ids differ from the web's")
        XCTAssertEqual(WorkLabelPalette.marks, Set(table.icons).subtracting(glyphs), "the marks differ from the web's")
        for id in glyphs {
            let symbol = try XCTUnwrap(WorkLabelPalette.symbol(id), "no SF Symbol for \(id)")
            XCTAssertNotNil(NSImage(systemSymbolName: symbol, accessibilityDescription: nil),
                            "\(id) names \(symbol), which this system does not have")
        }
    }

    @MainActor
    func testALabelKeepsItsCapsuleItsWordsAndAFillThatAddsNoWidth() throws {
        let world = WorkLabelWorld(doc: .empty, projects: ["atlas-web"], fill: .soft)
        func width(_ chip: WorkLabelChip) -> CGFloat {
            let renderer = ImageRenderer(content: chip)
            renderer.scale = 2
            return renderer.nsImage?.size.width ?? 0
        }
        let soft = width(WorkLabelChip(kind: .type, value: "bug", world: world))
        let plain = width(WorkLabelChip(kind: .type, value: "bug",
                                        world: WorkLabelWorld(doc: .empty, projects: [], fill: .plain)))
        let compact = width(WorkLabelChip(kind: .type, value: "bug", world: world, compact: true))
        let project = width(WorkLabelChip(kind: .project, value: "atlas-web", world: world))
        XCTAssertGreaterThan(soft, 20, "the chip of Bug draws nothing")
        XCTAssertEqual(soft - plain, 12, accuracy: 0.5, "a plain label drops only the capsule's 6 pt insets")
        XCTAssertLessThan(compact, plain, "a compact label draws its mark without its words")
        XCTAssertGreaterThan(project, soft, "a project label draws its own words")
    }

    // MARK: Times

    private struct TimeTable: Decodable {
        let timeZone: String
        let cases: [Case]

        struct Case: Decodable {
            let kind: String
            let at: String
            let state: String
            let now: String
            let options: Options
            let stateDays: [String: Int]?
            let status: String
            let tone: String?
            let words: String?
            let cell: String
            let row: String
            let rowMark: String?
            let tip: String
        }
    }

    private struct Options: Decodable {
        let text: String
        let tones: Bool
        let soonDays: Int
        let staleDays: Int

        var native: WorkTimeOptions {
            WorkTimeOptions(text: text, tones: tones, soonDays: soonDays, staleDays: staleDays)
        }
    }

    func testEveryTimeVerdictOfTheWebIsTheSameHere() throws {
        let table = try table("time-verdicts.json", as: TimeTable.self)
        let calendar = try calendar(table.timeZone)
        var mismatches: [String] = []
        for entry in table.cases {
            let now = try instant(entry.now)
            let days = entry.stateDays ?? WorkTimeRules.stateStaleDays
            let cell = WorkTimeLook(kind: entry.kind, at: entry.at, state: entry.state, options: entry.options.native,
                                    room: .cell, stateDays: days, now: now, calendar: calendar)
            let row = WorkTimeLook(kind: entry.kind, at: entry.at, state: entry.state, options: entry.options.native,
                                   room: .row, stateDays: days, now: now, calendar: calendar)
            let want = [entry.status, entry.tone ?? "-", entry.words ?? "-", entry.cell, entry.row,
                        entry.rowMark ?? "-", entry.tip]
            let got = [cell.verdict.status, cell.verdict.tone ?? "-", cell.verdict.words ?? "-", cell.text, row.text,
                       row.mark ?? "-", cell.tip]
            if got != want {
                mismatches.append("\(entry.kind) \(entry.at) \(entry.state) at \(entry.now) \(entry.options.text): "
                    + "web \(want), here \(got)")
            }
            if cell.mark != nil {
                mismatches.append("\(entry.kind) \(entry.at): a cell drew the row's words \(cell.mark ?? "")")
            }
        }
        assertNoMismatch(mismatches, of: table.cases.count, "time verdicts")
    }

    func testEveryTonedTimeHasAGlyphAndWordsBesideItsColour() throws {
        let table = try table("time-verdicts.json", as: TimeTable.self)
        let calendar = try calendar(table.timeZone)
        var toned = 0
        for entry in table.cases where entry.tone != nil && entry.status != "done" {
            toned += 1
            let now = try instant(entry.now)
            let look = WorkTimeLook(kind: entry.kind, at: entry.at, state: entry.state, options: entry.options.native,
                                    room: .row, stateDays: entry.stateDays ?? WorkTimeRules.stateStaleDays,
                                    now: now, calendar: calendar)
            XCTAssertNotNil(look.glyph, "\(entry.kind) \(entry.at) is \(entry.status) in colour alone")
            XCTAssertTrue(look.spoken.contains(entry.words ?? "?"), "VoiceOver misses \"\(entry.words ?? "")\"")
        }
        XCTAssertGreaterThan(toned, 10)
    }

    // MARK: Date words

    private struct DateTable: Decodable {
        let timeZone: String
        let cases: [Case]

        struct Case: Decodable {
            let at: String
            let now: String
            let style: String
            let text: String
        }
    }

    func testEveryDateWordOfTheWebIsTheSameHere() throws {
        let table = try table("date-words.json", as: DateTable.self)
        let calendar = try calendar(table.timeZone)
        var mismatches: [String] = []
        for entry in table.cases {
            let now = try instant(entry.now)
            let moment = WorkMoment(entry.at, calendar: calendar)?.date
            let got: String?
            switch entry.style {
            case "day", "dayTime", "relative":
                got = WorkDateWords.text(entry.at, style: entry.style, now: now, calendar: calendar)
            case "cellDay": got = WorkDateWords.cellDay(entry.at, now: now, calendar: calendar)
            case "cellAge": got = WorkDateWords.cellAge(entry.at, now: now, calendar: calendar)
            case "shortDay": got = moment.map { WorkDateWords.shortDay($0, now: now, calendar: calendar) }
            case "clock": got = moment.map { WorkDateWords.clock($0, calendar: calendar) }
            case "heading": got = moment.map { WorkDateWords.dayHeading($0, now: now, calendar: calendar) }
            case "history:dayTime", "history:time", "history:time:alone", "history:relative":
                let parts = entry.style.split(separator: ":").map(String.init)
                let setting = try XCTUnwrap(WorkHistoryTime(rawValue: parts[1]))
                got = moment.map {
                    WorkDateWords.historyTime($0, setting: setting, underHeading: parts.count == 2, now: now,
                                              calendar: calendar)
                }
            default:
                got = "a style this test does not know"
            }
            if got != entry.text {
                mismatches.append("\(entry.style) \(entry.at) at \(entry.now): web \"\(entry.text)\", here \"\(got ?? "nil")\"")
            }
        }
        assertNoMismatch(mismatches, of: table.cases.count, "date words")
    }

    // MARK: Settings

    private struct SettingsTable: Decodable {
        let cases: [Case]

        struct Case: Decodable {
            let name: String
            let doc: GenesisToolsJSON
            let project: String?
            let time: Options
            let labelFill: String
            let severityColors: String
            let historyTime: String
            let stateDays: [String: Int]
        }
    }

    func testTheWebSettingsReadAsTheWebReadsThem() throws {
        let table = try table("web-settings.json", as: SettingsTable.self)
        var mismatches: [String] = []
        for entry in table.cases {
            let raw = try JSONEncoder().encode(entry.doc)
            let settings = WorkWebSettings(jsonData: raw, project: entry.project)
            let time = settings.time
            let got = "\(time.text) \(time.tones) \(time.soonDays) \(time.staleDays) \(settings.labelFill.rawValue) "
                + "\(settings.severityColors.rawValue) \(settings.historyTime.rawValue) \(settings.stateDays.sorted { $0.key < $1.key })"
            let want = "\(entry.time.text) \(entry.time.tones) \(entry.time.soonDays) \(entry.time.staleDays) "
                + "\(entry.labelFill) \(entry.severityColors) \(entry.historyTime) \(entry.stateDays.sorted { $0.key < $1.key })"
            if got != want { mismatches.append("\(entry.name): web \(want), here \(got)") }
        }
        assertNoMismatch(mismatches, of: table.cases.count, "settings")
        XCTAssertEqual(WorkWebSettings(jsonData: nil), .defaults)
        XCTAssertEqual(WorkWebSettings.defaults.time, .web)
    }
}
