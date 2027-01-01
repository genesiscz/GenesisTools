import AppKit
import SwiftUI

/// The parts of Snip, the scissors with eyes: two rings are two eyes. In a field of 104 by 130.
enum SnipDrawing {
    static let field = CGSize(width: 104, height: 130)
    static let pivot = CGPoint(x: 52, y: 74)
    static let farBlade = Path(sign: "M46,70 L58,70 L55,126 Q51,131 47,124 Z")
    static let nearBlade = Path(sign: "M46,70 L58,70 L57,124 Q53,131 49,126 Z")
    static let bridge = Path(sign: "M33,48 Q40,66 52,74 Q64,66 71,48 L82,52 Q74,76 58,84 L46,84 Q30,76 22,52 Z")
    static let eyes: [CGFloat] = [25, 79]
    static let steel = SkinColor(0xCFD5E0, 0x8F97A8)
    static let shine = SkinColor(0xF7F9FC, 0xB4BAC8)
    static let steelColor = steel.color
    static let shineColor = shine.color

    /// One of his faces. The numbers are the open angle of the blades and where he looks.
    enum Mood {
        case looks, works, sleeps, oops, follows

        var open: Double {
            switch self {
            case .looks: 10
            case .works: 17
            case .sleeps: 4
            case .oops: 34
            case .follows: 12
            }
        }

        var look: CGPoint {
            switch self {
            case .looks, .sleeps: .zero
            case .works: CGPoint(x: 0, y: 1)
            case .oops: CGPoint(x: 0, y: 0.9)
            case .follows: CGPoint(x: 1, y: -0.6)
            }
        }
    }
}

struct Snip: View {
    var size: CGFloat = 27
    var mood = SnipDrawing.Mood.looks
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        // The open blades reach over the field, so the canvas is larger than what the layout counts.
        let scale = size / SnipDrawing.field.width, margin = size * 0.5
        Canvas { context, _ in
            context.translateBy(x: margin, y: margin)
            context.scaleBy(x: scale, y: scale)
            blade(SnipDrawing.farBlade, mood.open, SnipDrawing.steelColor, context)
            blade(SnipDrawing.nearBlade, -mood.open, SnipDrawing.shineColor, context)
            context.fill(SnipDrawing.bridge, with: .color(skin(.snip)))
            for x in SnipDrawing.eyes { eye(x, context) }
            context.fill(.disc(52, 75, 5), with: .color(SignDrawing.ink))
        }
        .frame(width: size + margin * 2, height: size * 1.25 + margin * 2)
        .padding(-margin)
        .accessibilityHidden(true)
    }

    private func blade(_ path: Path, _ degrees: Double, _ color: Color, _ context: GraphicsContext) {
        var turned = context
        turned.translateBy(x: SnipDrawing.pivot.x, y: SnipDrawing.pivot.y)
        turned.rotate(by: .degrees(degrees))
        turned.translateBy(x: -SnipDrawing.pivot.x, y: -SnipDrawing.pivot.y)
        turned.fill(path, with: .color(color))
    }

    private func eye(_ x: CGFloat, _ context: GraphicsContext) {
        context.fill(.disc(x, 32, 25), with: .color(skin(.snip)))
        context.fill(.disc(x, 32, 16.5), with: .color(.white))
        if mood == .sleeps {
            context.stroke(Path(sign: "M\(x - 10),34 q10,8 20,0"), with: .color(SignDrawing.ink), style: StrokeStyle(lineWidth: 4.5, lineCap: .round))
            return
        }
        let look = mood.look
        context.fill(.disc(x + look.x * 7, 32 + look.y * 7, 8.2), with: .color(SignDrawing.ink))
        context.fill(.disc(x + look.x * 7 + 3, 32 + look.y * 7 - 3.4, 2.6), with: .color(.white))
    }
}
