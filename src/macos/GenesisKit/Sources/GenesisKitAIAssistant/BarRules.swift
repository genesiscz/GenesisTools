// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/Bar/BarRules.swift at 2027-01-02T03:57:04+01:00 at commit hash 2eeb1d458093db3b4aad15eebb51e6770034df35
//
//  BarRules.swift
//
//  Where the small bar stands on the screen, and how long it remembers.
//

import CoreGraphics
import Foundation

public nonisolated enum BarRules {
    /// A bar that is opened again this long after it closed still shows its last answer.
    public static let remembers: TimeInterval = 10 * 60
    public static let width: CGFloat = 680

    public static func keepsLast(closedAt: Date?, now: Date) -> Bool {
        closedAt.map { now.timeIntervalSince($0) <= remembers } ?? false
    }

    public struct Screen: Equatable {
        public var frame: CGRect
        public var visible: CGRect

        public init(frame: CGRect, visible: CGRect) { (self.frame, self.visible) = (frame, visible) }
    }

    /// The screen that holds the pointer, else the first one.
    public static func screen(under pointer: CGPoint, of screens: [Screen]) -> Screen? {
        screens.first { $0.frame.contains(pointer) } ?? screens.first
    }

    public static func tallest(on visible: CGRect) -> CGFloat { visible.height * 0.6 }

    /// The top stays in the upper third, and the bar grows downward.
    public static func frame(height: CGFloat, on visible: CGRect) -> CGRect {
        let width = min(width, visible.width - 32)
        let tall = min(height, tallest(on: visible))
        return CGRect(x: visible.midX - width / 2, y: visible.maxY - visible.height * 0.2 - tall,
                      width: width, height: tall)
    }
}
