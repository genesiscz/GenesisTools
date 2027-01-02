// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/RecallKit/Tests/AnswerKitTests/AnswerShapeTests.swift at 2027-01-02T02:26:41+01:00 at commit hash 0eaa98749ee6f69eaee15f3711364e171d9a076f
import XCTest
@testable import GenesisKitAIEngine

final class AnswerShapeTests: XCTestCase {
    func testAQuestionForANameOrACodeIsKnown() {
        for question in ["What's the name of our gas supplier?", "Jak se jmenuje Matějův zubař?", "What is the new plan called?"] {
            XCTAssertEqual(AnswerShape(question), .name, question)
        }
        for question in ["What was the tracking number for the parcels", "booking code of the train tickets", "velomarkt phone number?"] {
            XCTAssertEqual(AnswerShape(question), .code, question)
        }
        for question in ["Who called me yesterday?", "How many people get the newsletter?", "What is the number of testers?", "When is the retro?"] {
            XCTAssertNil(AnswerShape(question), question)
        }
    }

    func testASentenceWithoutTheNameAnswersNothing() {
        let supplier = "What's the name of our gas supplier?", lease = "Heating is paid directly to the gas supplier.\nSupplier: Goldberg"
        func holds(_ text: String) -> Bool { AnswerShape.name.isIn(text, question: supplier, material: lease) }
        XCTAssertFalse(holds("Heating is paid directly to the gas supplier [1]."))
        XCTAssertFalse(holds("The gas supplier was mentioned on Tuesday 17 November 2026 at 20:43 [1]."))
        XCTAssertTrue(holds("Your gas supplier is Goldberg [1]."))
        XCTAssertTrue(holds("Goldberg is your gas supplier [1]."))
        XCTAssertTrue(holds("The branch is feat/plans [1]."))
        XCTAssertTrue(holds("I did not find the name of the gas supplier."))
    }

    func testAnHourIsNoTrackingNumber() {
        let parcels = "What was the tracking number for the parcels"
        func holds(_ text: String) -> Bool { AnswerShape.code.isIn(text, question: parcels, material: "") }
        XCTAssertFalse(holds("You have them Wednesday by 11:00 [1]. 500 postcards and 20 posters [1]."))
        XCTAssertTrue(holds("The booking code is JZ-PQ73XM [1]."))
        XCTAssertTrue(holds("The number is +43 732 555 0148 [1]."))
        XCTAssertTrue(holds("I did not find the tracking number [1]."))
    }
}
