import CoreGraphics
import Foundation

/// Where an event came from: the three fields the window server and the poster leave on a `CGEvent`.
///
/// Measured 2026-12-22 on macOS 27.2. A trackpad move, press and release: pid 0, state 1, mark 0. Eight clicks sent
/// with `postToPid`: `eventSourceUnixProcessID` was the poster's pid each time, also when the poster had written 0
/// into it. `eventSourceStateID` kept whatever the poster wrote, so a program can claim the hardware state. The pid is
/// the proof; the other two can only make an event look worse.
public struct InputOrigin: Equatable {
    public let sourcePID: Int64
    public let sourceState: Int64
    public let userData: Int64

    public init(sourcePID: Int64, sourceState: Int64, userData: Int64) {
        self.sourcePID = sourcePID
        self.sourceState = sourceState
        self.userData = userData
    }

    public init(_ event: CGEvent) {
        self.init(sourcePID: event.getIntegerValueField(.eventSourceUnixProcessID),
                  sourceState: event.getIntegerValueField(.eventSourceStateID),
                  userData: event.getIntegerValueField(.eventSourceUserData))
    }

    /// A device event has no poster and no private source, and carries no mark. ax-tool's own events carry one, so
    /// any mark at all means a program.
    public var isDevice: Bool {
        let shared = sourceState == Int64(CGEventSourceStateID.hidSystemState.rawValue)
            || sourceState == Int64(CGEventSourceStateID.combinedSessionState.rawValue)
        return sourcePID == 0 && shared && userData == 0
    }
}

public enum PhysicalInputVerdict: Equatable {
    /// A device made it, and the card was on screen long enough for a person to have aimed at it.
    case accepted
    /// A device made it before the person could have read the card: it was meant for what was there before.
    case early
    /// A program made it, or its origin cannot be read. `pid` is 0 when it is not known.
    case program(pid: Int64)
}

public enum PhysicalInput {
    /// How long the card must have been on screen before a click or a key counts.
    public static let minimumVisible: TimeInterval = 0.4

    /// `at` is the time the event was made, not the time it was read: on a loaded Mac a click from before the card
    /// arrives long after it. `visibleSince` is nil while the card is not on screen. Both are system uptime.
    public static func judge(_ origin: InputOrigin?, at time: TimeInterval, visibleSince: TimeInterval?,
                             minimumVisible: TimeInterval = PhysicalInput.minimumVisible) -> PhysicalInputVerdict {
        guard let origin, origin.isDevice else {
            return .program(pid: origin?.sourcePID ?? 0)
        }

        guard let visibleSince, time - visibleSince >= minimumVisible else {
            return .early
        }

        return .accepted
    }
}
