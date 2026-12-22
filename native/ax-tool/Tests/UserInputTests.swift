import CoreGraphics
import XCTest
@testable import SnapshotSupport

final class UserInputTests: XCTestCase {
    private let target: pid_t = 100
    private let other: pid_t = 200

    private func scene(front: pid_t, foreground: Bool = false) -> TakeoverScene {
        TakeoverScene(targetPID: target, targetWindowID: 7, frontmostPID: front, foregroundPosted: foreground)
    }

    private func key(_ time: TimeInterval, code: Int64 = 0, isRepeat: Bool = false, to pid: pid_t = 0) -> UserInputEvent {
        UserInputEvent(kind: .key(code: code, isRepeat: isRepeat), time: time, targetPID: pid)
    }

    private func move(_ time: TimeInterval, x: CGFloat, synthetic: Bool = false) -> UserInputEvent {
        UserInputEvent(kind: .move, time: time, location: CGPoint(x: x, y: 0), synthetic: synthetic)
    }

    func testTheMarkSurvivesOnTheEventAndAnUnmarkedEventIsTheUsers() throws {
        let event = try XCTUnwrap(CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown,
                                          mouseCursorPosition: CGPoint(x: 5, y: 6), mouseButton: .left))
        XCTAssertFalse(event.isSynthetic)
        XCTAssertEqual(UserInputEvent(type: .leftMouseDown, event: event, time: 1)?.synthetic, false)
        event.markSynthetic()
        XCTAssertEqual(UserInputEvent(type: .leftMouseDown, event: event, time: 1)?.synthetic, true)
        XCTAssertEqual(event.copy()?.isSynthetic, true, "a drag releases with a copy of its last event")
    }

    func testAModifierCountsWhenItGoesDownNotWhenItComesUp() throws {
        let event = try XCTUnwrap(CGEvent(keyboardEventSource: nil, virtualKey: 56, keyDown: true))
        event.flags = .maskShift
        XCTAssertEqual(UserInputEvent(type: .flagsChanged, event: event, time: 1)?.kind, .modifier(pressed: true))
        event.flags = []
        XCTAssertEqual(UserInputEvent(type: .flagsChanged, event: event, time: 1)?.kind, .modifier(pressed: false))
        var clock = UserInputClock(now: 0, idle: 10)
        XCTAssertEqual(clock.observe(UserInputEvent(kind: .modifier(pressed: false), time: 1), counts: { true }), .ignored)
        XCTAssertEqual(clock.observe(UserInputEvent(kind: .modifier(pressed: true), time: 1), counts: { true }), .input)
    }

    func testTheScopeKeepsItsDefaultForAnUnknownValue() {
        XCTAssertEqual(TakeoverScope(environment: [:]), .target)
        XCTAssertEqual(TakeoverScope(environment: ["GENESIS_CONTROL_TAKEOVER": "of"]), .target)
        XCTAssertEqual(TakeoverScope(environment: ["GENESIS_CONTROL_TAKEOVER": " Any "]), .any)
        XCTAssertEqual(TakeoverScope(environment: ["GENESIS_CONTROL_TAKEOVER": "off"]), .off)
    }

    func testTypingInAnotherAppDoesNotPauseBackgroundWork() {
        XCTAssertFalse(scene(front: other).counts(key(1, to: other), scope: .target))
        XCTAssertTrue(scene(front: other).counts(key(1, to: other), scope: .any))
        XCTAssertFalse(scene(front: target).counts(key(1, to: target), scope: .off))
    }

    func testInputCountsInFrontOnTheWindowAndAfterAForegroundEvent() {
        XCTAssertTrue(scene(front: target).counts(key(1), scope: .target))
        XCTAssertTrue(scene(front: other).counts(key(1, to: target), scope: .target), "a panel can hold the keyboard")
        let onWindow = UserInputEvent(kind: .buttonDown, time: 1, targetPID: other, windowID: 7)
        let elsewhere = UserInputEvent(kind: .buttonDown, time: 1, targetPID: other, windowID: 8)
        XCTAssertTrue(scene(front: other).counts(onWindow, scope: .target))
        XCTAssertFalse(scene(front: other).counts(elsewhere, scope: .target))
        XCTAssertTrue(scene(front: other, foreground: true).counts(elsewhere, scope: .target))
    }

    func testAnEventWithoutAWindowDoesNotMatchASessionThatObservedNone() {
        let scene = TakeoverScene(targetPID: target, targetWindowID: nil, frontmostPID: other, foregroundPosted: false)
        XCTAssertFalse(scene.counts(UserInputEvent(kind: .scroll, time: 1), scope: .target))
    }

    func testThreeMovementsInAQuarterSecondAreClearMovement() {
        var clock = UserInputClock(now: 0, idle: 10)
        XCTAssertEqual(clock.observe(move(1.00, x: 0), counts: { true }), .ignored)
        XCTAssertEqual(clock.observe(move(1.05, x: 5), counts: { true }), .ignored)
        XCTAssertEqual(clock.observe(move(1.10, x: 10), counts: { true }), .input)
        XCTAssertEqual(clock.lastInput, 1.10)
    }

    func testJitterAndSlowDriftAreNotMovement() {
        var clock = UserInputClock(now: 0, idle: 10)
        for (index, x) in [0, 1, 0, 1, 0, 1].enumerated() {
            XCTAssertEqual(clock.observe(move(1 + Double(index) * 0.01, x: CGFloat(x)), counts: { true }), .ignored)
        }
        for index in 0..<6 {
            XCTAssertEqual(clock.observe(move(5 + Double(index) * 0.2, x: CGFloat(index * 50)), counts: { true }), .ignored)
        }
        XCTAssertNil(clock.pending)
    }

    func testOurOwnEventsNeverCountAndNeverAskWhichAppIsInFront() {
        var clock = UserInputClock(now: 0, idle: 10)
        for index in 0..<50 {
            let verdict = clock.observe(move(1 + Double(index) * 0.01, x: CGFloat(index * 10), synthetic: true), counts: {
                XCTFail("asked for a synthetic event")
                return true
            })
            XCTAssertEqual(verdict, .ignored)
        }
        XCTAssertNil(clock.pending)
        // They do not lend their count to the user's single jitter either.
        XCTAssertEqual(clock.observe(move(1.5, x: 900), counts: { true }), .ignored)
    }

    func testEscTwiceStopsInEveryScopeAndForGood() {
        var clock = UserInputClock(now: 0, idle: 10)
        XCTAssertEqual(clock.observe(key(1.0, code: 53), counts: { false }), .ignored)
        XCTAssertEqual(clock.observe(key(1.5, code: 53), counts: { false }), .stop)
        clock.settle(at: 9)
        XCTAssertEqual(clock.pending, .stop)
    }

    func testEscTwiceNeedsTwoPressesCloseTogetherWithNothingBetween() {
        var clock = UserInputClock(now: 0, idle: 10)
        _ = clock.observe(key(1.0, code: 53), counts: { false })
        XCTAssertEqual(clock.observe(key(1.6, code: 53), counts: { false }), .ignored, "too slow")
        XCTAssertEqual(clock.observe(key(1.7, code: 53, isRepeat: true), counts: { false }), .ignored, "a held key")
        _ = clock.observe(key(1.8, code: 4), counts: { false })
        XCTAssertEqual(clock.observe(key(1.9, code: 53), counts: { false }), .ignored, "another key between")
        XCTAssertEqual(clock.observe(UserInputEvent(kind: .key(code: 53, isRepeat: false), time: 2.0, synthetic: true),
                                     counts: { false }), .ignored, "ours")
        XCTAssertFalse(clock.stopped)
    }

    func testInputAfterTheObservationIsPendingUntilTheNextOne() {
        var clock = UserInputClock(now: 0, idle: 10)
        _ = clock.observe(key(2), counts: { true })
        XCTAssertEqual(clock.pending, .input)
        clock.settle(at: 1.5)
        XCTAssertEqual(clock.pending, .input, "an observation that started before the key does not show it")
        clock.settle(at: 2.5)
        XCTAssertNil(clock.pending)
    }

    func testAHeldButtonStaysPendingUntilItsReleaseWhereverThatIs() {
        var clock = UserInputClock(now: 0, idle: 10)
        _ = clock.observe(UserInputEvent(kind: .buttonDown, time: 1), counts: { true })
        clock.settle(at: 2)
        XCTAssertEqual(clock.pending, .input)
        XCTAssertEqual(clock.observe(UserInputEvent(kind: .buttonUp, time: 3), counts: { false }), .input)
        clock.settle(at: 4)
        XCTAssertNil(clock.pending)
        XCTAssertEqual(clock.observe(UserInputEvent(kind: .buttonUp, time: 5), counts: { false }), .ignored)
    }

    func testAQuietWaitSleepsToTheEndOfTheQuietTimeAndNoLongerThanItsLimit() throws {
        XCTAssertNil(quietWait(quiet: 0.3, idle: 0.3, held: false, remaining: 1))
        XCTAssertEqual(try XCTUnwrap(quietWait(quiet: 0.3, idle: 0.1, held: false, remaining: 1)), 0.2, accuracy: 0.001)
        XCTAssertEqual(try XCTUnwrap(quietWait(quiet: 0.3, idle: 0.1, held: false, remaining: 0.05)), 0.05, accuracy: 0.001)
        XCTAssertNil(quietWait(quiet: 0.3, idle: 0.1, held: false, remaining: 0))
        XCTAssertNotNil(quietWait(quiet: 0.3, idle: 9, held: true, remaining: 1), "a held button is never quiet")
        XCTAssertNil(quietWait(quiet: 0.3, idle: 9, held: true, remaining: 0))
    }
}
