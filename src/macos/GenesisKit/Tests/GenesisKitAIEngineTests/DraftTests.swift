import Foundation
import GenesisKitAIBorder
@testable import GenesisKitAIEngine
import XCTest

final class DraftTests: XCTestCase {
    private let orchard = ICalendar.Owner(name: "Orchard", domain: "orchard")
    private let now = Date(timeIntervalSince1970: 1_798_200_000)  // 2026-12-25 12:00 UTC
    private var calendar: Calendar {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = .gmt
        return calendar
    }

    func testSignsAndLineBreaksComeThroughAMail() throws {
        let body = "First & second?\n50 % #1 + more = all\r\nbcc: nobody"
        let made = Draft(kind: .mail, to: "alice@example.com, bob@example.com", subject: "Re: a&b?c=d#e%20", body: body)
        guard case .link(let link)? = made.route(owner: orchard) else { return XCTFail("no link") }
        let text = link.absoluteString
        XCTAssertTrue(text.hasPrefix("mailto:alice@example.com,bob@example.com?subject="), text)
        XCTAssertEqual(text.filter { $0 == "&" }.count, 1)
        XCTAssertFalse(text.contains("#"))
        let fields = try XCTUnwrap(URLComponents(url: link, resolvingAgainstBaseURL: false)?.queryItems)
        XCTAssertEqual(fields.map(\.name), ["subject", "body"])
        XCTAssertEqual(fields.last?.value, "First & second?\r\n50 % #1 + more = all\r\nbcc: nobody")
    }

    func testAFieldOfAMailTakesPlainAddressesOnly() {
        for bad in ["alice@example.com\nbcc: x@evil.example", "alice@example.com?bcc=x@evil.example",
                    "alice@example.com&cc=x@evil.example", "Alice <alice@example.com>", "alice@example.com x@evil.example", "alice",
                    "alice@example.com%0Abcc:x@evil.example"] {
            let made = Draft(kind: .mail, to: bad)
            XCTAssertNil(made.recipients, bad)
            XCTAssertNotNil(made.problem, bad)
            XCTAssertNil(made.route(owner: orchard), bad)
        }
        XCTAssertEqual(Draft(kind: .mail, to: "a.b+c@example.co; d@example.com").recipients, ["a.b+c@example.co", "d@example.com"])
    }

    func testAnEventIsACalendarFileOfTheAppThatGaveItsName() throws {
        let event = Draft(kind: .event, subject: "Review; Meadow, Orchard", body: "one\ntwo\\three", start: now, minutes: 30,
                          place: String(repeating: "é", count: 80))
        guard case .calendar(let file)? = event.route(owner: orchard, now: now) else { return XCTFail() }
        XCTAssertTrue(file.contains("PRODID:-//Orchard//Draft//EN\r\n"), file)
        XCTAssertTrue(file.contains("@orchard\r\n"), file)
        XCTAssertTrue(file.contains("SUMMARY:Review\\; Meadow\\, Orchard\r\n"), file)
        XCTAssertTrue(file.contains("DTSTART:20261225T120000Z"), file)
        XCTAssertTrue(file.components(separatedBy: "\r\n").allSatisfy { $0.utf8.count <= 75 }, file)
        guard case .calendar(let named)? = event.route(owner: .init(name: "Meadow", domain: "meadow"), now: now)
        else { return XCTFail() }
        XCTAssertTrue(named.contains("PRODID:-//Meadow//Draft//EN"), named)
        XCTAssertTrue(named.contains("@meadow\r\n"), named)
    }

    func testAValueOfACalendarFileCannotAddAField() {
        let hostile = "x\r\nATTENDEE:mailto:x@evil.example\nURL:https://evil.example\rEND:VEVENT"
        let file = ICalendar.file([ICalendar.Event(uid: hostile, start: now, end: now, summary: hostile, place: hostile,
                                                   notes: hostile, alarm: true)],
                                  owner: .init(name: hostile, domain: hostile), product: hostile, now: now)
        let lines = file.replacingOccurrences(of: "\r\n ", with: "").components(separatedBy: "\r\n")
        XCTAssertFalse(lines.contains { $0.hasPrefix("ATTENDEE") || $0.hasPrefix("URL") }, file)
        XCTAssertEqual(lines.filter { $0 == "END:VEVENT" }.count, 1, file)
        XCTAssertFalse(file.replacingOccurrences(of: "\r\n", with: "").contains { $0 == "\n" || $0 == "\r" }, file)
    }

    func testRequestsForADraftAreReadAndQuestionsAreNot() {
        func kind(_ text: String) -> Draft.Kind? { DraftWords.read(text)?.kind }
        XCTAssertEqual(kind("Draft an email to alice@example.com about the Meadow demo"), .mail)
        XCTAssertEqual(kind("Remind me to call Alice tomorrow at 9"), .reminder)
        XCTAssertEqual(kind("Schedule a meeting with Bob on Monday at 10"), .event)
        for question in ["Did I write an email to Alice?", "What did I mail to Bob yesterday?", "Remind me what I did yesterday",
                         "Write a summary of my day", "Připomeň mi co jsem dělal", "Write a reply to the question of the form"] {
            XCTAssertNil(kind(question), question)
        }
        let said = DraftWords.read("Reply to Sam Okafor that I will send the photos on Monday")
        XCTAssertEqual(said?.body, "Hi Sam,\n\nI will send the photos on Monday.")
    }

    func testTheTimeIsCountedByCode() {
        func read(_ text: String) -> DateComponents? {
            DraftWords.time(in: text, now: now, calendar: calendar).map {
                calendar.dateComponents([.month, .day, .hour, .minute], from: $0.date)
            }
        }
        XCTAssertEqual(read("tomorrow at 9"), DateComponents(month: 12, day: 26, hour: 9, minute: 0))
        XCTAssertEqual(read("on Monday at 10:30"), DateComponents(month: 12, day: 28, hour: 10, minute: 30))
        XCTAssertEqual(read("at 3"), DateComponents(month: 12, day: 25, hour: 15, minute: 0))
        XCTAssertEqual(read("at 9"), DateComponents(month: 12, day: 26, hour: 9, minute: 0))
        XCTAssertNil(read("call Alice about 9 trees"))
    }

    func testOnlySentencesOfThePersonStayInAMail() {
        let found = "Ada Ferris: I would like to try it before Thursday. Can you send an invite? My deadline is Wednesday at noon."
        let raw = "Subject: Invite\nHi Ada,\nI will send the invite before Thursday. My deadline is Wednesday at noon.\n\nBest regards,\n[Your Name]"
        XCTAssertEqual(DraftWords.sentences(of: raw, beside: found), "I will send the invite before Thursday.")
    }
}
