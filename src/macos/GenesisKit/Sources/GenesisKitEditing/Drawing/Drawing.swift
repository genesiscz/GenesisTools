import CoreGraphics
import Foundation

/// A drawing over a movie, as src/utils/recording-editor/drawing.ts writes it: that file says what each field means and
/// refuses a wrong one. Times are those of the source movie. Places are shares from the top left.
public struct Drawing: Decodable, Equatable, Sendable {
    public static let version = 1
    public let marks: [Mark]

    public struct WrongVersion: LocalizedError {
        public let version: Int

        public var errorDescription: String? { "The drawing is of version \(version), and this app draws version \(Drawing.version)." }
    }

    public init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: Key.self)
        let version = try fields.decode(Int.self, forKey: .version)
        guard version == Self.version else { throw WrongVersion(version: version) }
        marks = try fields.decode([Mark].self, forKey: .marks)
    }

    private enum Key: String, CodingKey { case version, marks }

    public enum Mark: Decodable, Equatable, Sendable {
        case curve(Curve), gauge(Gauge), outline(Outline), events(Events), text(Words), panel(Panel), countdown(Countdown)

        private enum Key: String, CodingKey { case kind }
        private enum Kind: String, Decodable { case curve, gauge, outline, events, text, panel, countdown }

        public init(from decoder: any Decoder) throws {
            self = switch try decoder.container(keyedBy: Key.self).decode(Kind.self, forKey: .kind) {
            case .curve: .curve(try Curve(from: decoder))
            case .gauge: .gauge(try Gauge(from: decoder))
            case .outline: .outline(try Outline(from: decoder))
            case .events: .events(try Events(from: decoder))
            case .text: .text(try Words(from: decoder))
            case .panel: .panel(try Panel(from: decoder))
            case .countdown: .countdown(try Countdown(from: decoder))
            }
        }
    }

    public struct Span: Decodable, Equatable, Sendable {
        let fromUs, toUs: Int64

        func share(of us: Int64) -> CGFloat { CGFloat(us - fromUs) / CGFloat(toUs - fromUs) }
    }

    public struct Said: Decodable, Equatable, Sendable {
        let fromUs, toUs: Int64
        let text: String
    }

    public struct Curve: Decodable, Equatable, Sendable {
        enum As: String, Decodable { case line, bars }
        let `as`: As
        let atUs: [Int64]
        let values: [Double?]
        let low, high: Double
        let shows: Span
        let usual: Double?
        let box: Box
        let color: Ink
        let line: Double?
    }

    public struct Gauge: Decodable, Equatable, Sendable {
        enum As: String, Decodable { case arc, bar }
        let `as`: As
        let atUs: [Int64]
        let values: [Double?]
        let low, high: Double
        let usual: Double?
        let box: Box
        let color: Ink
        let line: Double?
    }

    public struct Outline: Decodable, Equatable, Sendable {
        enum As: String, Decodable { case line, closed, points, corners }
        let `as`: As
        let atUs: [Int64]
        let points: [[[Double]]?]
        let label: [Said]?
        let color: Ink
        let line: Double?
    }

    public struct Events: Decodable, Equatable, Sendable {
        struct Event: Decodable, Equatable { let fromUs, toUs: Int64; let label: String }
        let spans: [Event]
        let shows: Span
        let box: Box
        let color: Ink
        let line: Double?
    }

    public struct Words: Decodable, Equatable, Sendable {
        enum Weight: String, Decodable { case regular, semibold, bold }
        enum Align: String, Decodable { case left, center, right }
        let spans: [Said]
        let size: Double
        let weight: Weight
        let digits: Bool
        let align: Align
        let box: Box
        let color: Ink
    }

    public struct Panel: Decodable, Equatable, Sendable {
        let box: Box
        let corner: Double
        let edge: Ink?
        let color: Ink
        let line: Double?
    }

    public struct Countdown: Decodable, Equatable, Sendable {
        let text: String
        let box: Box
        let color: Ink
        let line: Double?
    }

    /// [x, y, width, height]
    struct Box: Decodable, Equatable, Sendable {
        let x, y, width, height: Double

        init(from decoder: any Decoder) throws {
            var fields = try decoder.unkeyedContainer()
            x = try fields.decode(Double.self)
            y = try fields.decode(Double.self)
            width = try fields.decode(Double.self)
            height = try fields.decode(Double.self)
        }

        func rect(in size: CGSize) -> CGRect {
            CGRect(x: x * size.width, y: y * size.height, width: width * size.width, height: height * size.height)
        }
    }

    /// "#rrggbb" or "#rrggbbaa"
    struct Ink: Decodable, Equatable, Sendable {
        let red, green, blue, alpha: CGFloat

        init(from decoder: any Decoder) throws {
            let field = try decoder.singleValueContainer()
            let text = try field.decode(String.self)
            guard text.hasPrefix("#"), [7, 9].contains(text.count), let code = UInt32(text.dropFirst(), radix: 16) else {
                throw DecodingError.dataCorruptedError(in: field, debugDescription: "not a color: \(text)")
            }
            let whole = text.count == 9 ? code : code << 8 | 0xFF
            func part(_ shift: UInt32) -> CGFloat { CGFloat(whole >> shift & 0xFF) / 255 }
            (red, green, blue, alpha) = (part(24), part(16), part(8), part(0))
        }

        func cgColor(_ share: CGFloat = 1) -> CGColor { CGColor(srgbRed: red, green: green, blue: blue, alpha: alpha * share) }
    }
}

extension Array where Element == Int64 {
    /// The last one at or before a moment. Nil before the first one, and after the last one has had its time.
    func index(at us: Int64) -> Int? {
        var low = 0, high = count
        while low < high {
            let middle = (low + high) / 2
            if self[middle] <= us { low = middle + 1 } else { high = middle }
        }
        guard low > 0 else { return nil }
        let step = count > 1 ? (self[count - 1] - self[0]) / Int64(count - 1) : 0
        return low == count && us - self[count - 1] > 2 * Swift.max(step, 1) ? nil : low - 1
    }
}
