import Foundation

/// Decides from loudness alone whether somebody may be speaking, so silence costs no recognition. The floor follows the
/// room: down at once, up slowly. It opens only for sound that lasts (a door slam does not), and it stays open through
/// the short gaps between words.
public struct WakeSoundGate: Sendable {
    public struct Config: Sendable {
        public init() {}
        /// The least RMS (full scale 1) that counts, however quiet the room is.
        public var minimumLevel: Double = 0.006
        /// How far above the room's floor sound opens the gate, and how far it must stay to hold it.
        public var openRatio: Double = 3
        public var holdRatio: Double = 1.8
        public var openAfterSeconds: Double = 0.15
        public var closeAfterSeconds: Double = 1.2
    }

    public private(set) var isOpen = false
    public private(set) var floor: Double?
    private let config: Config
    private var loud: Double = 0
    private var quiet: Double = 0

    public init(config: Config = Config()) {
        self.config = config
    }

    public enum Change: Equatable, Sendable {
        case none, opened, closed
    }

    /// One buffer's RMS and length.
    public mutating func process(rms: Double, seconds: Double) -> Change {
        guard seconds > 0, rms.isFinite else { return .none }
        // A first buffer in the middle of speech must not set a floor that nothing can pass.
        var floor = self.floor ?? min(rms, 0.2)
        let ratio = isOpen ? config.holdRatio : config.openRatio
        let above = rms > max(config.minimumLevel, floor * ratio)
        // Rising: 4 s of time constant while closed, 20 s while open, so steady noise ends an open gate after a while.
        let constant = rms < floor ? 0.3 : (isOpen ? 20 : 4)
        floor += (rms - floor) * min(1, seconds / constant)
        self.floor = floor
        if !isOpen {
            loud = above ? loud + seconds : 0
            if loud >= config.openAfterSeconds - 1e-9 {
                isOpen = true
                quiet = 0
                return .opened
            }
            return .none
        }
        quiet = above ? 0 : quiet + seconds
        if quiet >= config.closeAfterSeconds - 1e-9 {
            isOpen = false
            loud = 0
            return .closed
        }
        return .none
    }
}
