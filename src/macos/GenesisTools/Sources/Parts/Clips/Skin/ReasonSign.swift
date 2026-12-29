import SwiftUI

/// The sign of a reason. The shape says who (circle: he is happy, star: he is shocked, drop: quiet, box: he says it, bubble:
/// the chat, rosette: viewers, hexagon: the game, pebble: sound) and the face on it says what. The drawings are the design's.
enum SignDrawing {
    static let shapes: [ClipsReason: Path] = [
        .laugh: .disc(50, 50, 36),
        .shout: .around(24) { $0 % 2 == 0 ? 42 : 31 },
        .quiet: Path(sign: "M50,12 Q78,46 78,62 C78,77.46 65.46,90 50,90 C34.54,90 22,77.46 22,62 Q22,46 50,12Z"),
        .said: Path(roundedRect: CGRect(x: 12, y: 22, width: 76, height: 56), cornerRadius: 20),
        .chat: Path(sign: "M20,22 H80 Q90,22 90,32 V60 Q90,70 80,70 H50 L34,86 V70 H20 Q10,70 10,60 V32 Q10,22 20,22Z"),
        .viewers: .around(60) { 37 + 3.2 * cos(Double($0) * 60 * .pi / 180) },
        .game: Path(sign: "M50,11 L84,30 V70 L50,89 L16,70 V30Z"),
        .sound: Path(sign: "M30,16 Q58,4 78,24 Q96,46 82,70 Q62,96 34,84 Q8,72 12,44 Q14,24 30,16Z"),
    ]

    /// A plain dot for a word that this window does not know: it has its sentence and says nothing by its shape.
    static let unknown = Path.disc(50, 50, 26)

    static let ink = Color(red: 0.067, green: 0.067, blue: 0.067)
    static let tongue = Color(red: 1, green: 0.435, blue: 0.435)

    /// The face or the mark, in the 100 wide field of the shape.
    static func face(_ reason: ClipsReason, _ context: inout GraphicsContext, _ skin: ClipsSkin) {
        let round = { (width: CGFloat) in StrokeStyle(lineWidth: width, lineCap: .round, lineJoin: .round) }
        switch reason {
        case .laugh:
            context.stroke(Path(sign: "M31,45 q6,-9 12,0 M57,45 q6,-9 12,0"), with: .color(ink), style: round(5))
            context.fill(Path(sign: "M31,55 H69 Q67,76 50,76 Q33,76 31,55Z"), with: .color(ink))
            context.fill(Path(sign: "M40,69 Q50,62 60,69 Q56,75 50,75 Q44,75 40,69Z"), with: .color(tongue))
        case .shout:
            context.stroke(Path(sign: "M31,36 L44,42 M69,36 L56,42"), with: .color(ink), style: round(5))
            context.fill(.disc(50, 60, 13, 14), with: .color(ink))
            context.fill(Path(sign: "M40,53 Q50,49 60,53 L59,56 H41Z"), with: .color(.white))
            context.fill(Path(sign: "M41,67 Q50,61 59,67 Q56,74 50,74 Q44,74 41,67Z"), with: .color(tongue))
        case .quiet:
            context.stroke(Path(sign: "M36,56 h8 M56,56 h8"), with: .color(ink), style: round(5.5))
            context.stroke(Path(sign: "M42,72 q8,-7 16,0"), with: .color(ink), style: round(5))
        case .said: text("klip", 34, baseline: 62, &context)
        case .chat: text("xd", 31, baseline: 57, &context)
        // Without a number the rosette says what viewers do: they cut.
        case .viewers: context.draw(Text(Image(systemName: "scissors")).font(.system(size: 38, weight: .black)).foregroundColor(ink), at: CGPoint(x: 50, y: 50))
        case .other: break
        case .game:
            context.fill(Path(sign: "M30,42 Q50,34 70,42 Q80,64 71,67 Q64,67 60,59 H40 Q36,67 29,67 Q20,64 30,42Z"), with: .color(ink))
            context.stroke(Path(sign: "M39,46 V54 M35,50 H43"), with: .color(skin(.game)), style: round(3.6))
            context.fill(.disc(61, 50, 3.4), with: .color(skin(.game)))
        case .sound:
            context.stroke(Path(sign: "M42,66 V34 L66,28 V60"), with: .color(ink), style: StrokeStyle(lineWidth: 6, lineJoin: .round))
            context.fill(.disc(36, 67, 8, 6.5), with: .color(ink))
            context.fill(.disc(60, 61, 8, 6.5), with: .color(ink))
        }
    }

    static func text(_ words: String, _ size: CGFloat, baseline: CGFloat, _ context: inout GraphicsContext) {
        // SF's line box stands so far above its baseline that the middle is 0.3555 of the size higher.
        context.draw(Text(verbatim: words).font(.system(size: size, weight: .black, design: .rounded)).foregroundColor(ink), at: CGPoint(x: 50, y: baseline - 0.3555 * size))
    }

    /// The same tilt each time a clip shows, 6 to 10 degrees to one side, made from its id.
    static func tilt(_ id: String, _ salt: Int = 0) -> Double {
        var hash: UInt64 = 14_695_981_039_346_656_037 &+ UInt64(salt) &* 7919
        for byte in id.utf8 { hash = (hash ^ UInt64(byte)) &* 1_099_511_628_211 }
        let size = 6 + Double(hash >> 8 % 5)
        return hash & 1 == 0 ? size : -size
    }
}

struct ReasonSign: View {
    /// Below this size a face is only dirt, so the shape stands alone.
    static let smallestFace: CGFloat = 26

    let reason: ClipsReason
    var size: CGFloat = 38
    var number: Int?
    var tilt = 0.0
    /// What it says to a pointer that rests on it and to VoiceOver; nil for a sign beside its own words.
    var says: String?

    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.reasonSign")
        let margin = size * 0.12
        let drawing = Canvas { context, _ in
            context.translateBy(x: margin, y: margin)
            context.scaleBy(x: size / 100, y: size / 100)
            let shape = SignDrawing.shapes[reason] ?? SignDrawing.unknown
            context.stroke(shape, with: .color(.white), style: StrokeStyle(lineWidth: 14.4, lineJoin: .round))
            context.fill(shape, with: .color(reason == .said ? .white : skin(reason)))
            guard size >= Self.smallestFace else { return }
            if let number {
                let words = number > 999 ? "\(number / 1000)k" : "\(number)"
                SignDrawing.text(words, words.count > 2 ? 30 : words.count == 2 ? 36 : 42, baseline: words.count == 1 ? 62 : 61, &context)
            } else {
                SignDrawing.face(reason, &context, skin)
            }
        }
        .frame(width: size + margin * 2, height: size + margin * 2)
        .shadow(color: .black.opacity(0.35), radius: 1, y: 1.5)
        .padding(-margin)
        .rotationEffect(.degrees(tilt))
        if let says {
            drawing.instantTooltip(says).accessibilityElement().accessibilityLabel(says).accessibilityAddTraits(.isImage)
        } else {
            drawing.accessibilityHidden(true)
        }
    }
}

/// The stamp of a kept clip, and the note of any other state in the same place.
struct StampSign: View {
    var words = "kept"
    /// Who did it, when it was not the person himself.
    var by: String?
    var size: CGFloat = 50
    var tilt = -9.0

    var body: some View {
        VStack(spacing: -1) {
            Text(verbatim: words).font(.system(size: size * 0.28, weight: .black, design: .rounded))
            if let by { Text(verbatim: "by \(by)").font(.system(size: 10, weight: .heavy, design: .rounded)) }
        }
        .foregroundStyle(SignDrawing.ink)
        .lineLimit(1)
        .fixedSize()
        .padding(.horizontal, size * 0.14)
        .frame(minWidth: size * 0.88, minHeight: size * 0.44)
        .background(RoundedRectangle(cornerRadius: size * 0.12, style: .continuous).fill(.white)
            .overlay(RoundedRectangle(cornerRadius: size * 0.12 + size * 0.024, style: .continuous).inset(by: -size * 0.024).stroke(SignDrawing.ink, lineWidth: size * 0.024)))
        .shadow(color: .black.opacity(0.35), radius: 1, y: 1.5)
        .rotationEffect(.degrees(tilt))
    }
}

/// The mark of a site where a clip goes.
struct SiteSign: View {
    let platform: String
    var size: CGFloat = 17

    static func name(_ platform: String) -> String {
        ["tiktok": "TikTok", "instagram": "Instagram", "youtube": "YouTube", "x": "X", "facebook": "Facebook"][platform] ?? platform.capitalized
    }

    private var ground: Color {
        switch platform {
        case "instagram": Color(red: 0.878, green: 0.251, blue: 0.498)
        case "youtube": Color(red: 0.941, green: 0.227, blue: 0.180)
        case "facebook": Color(red: 0.094, green: 0.467, blue: 0.949)
        default: Color(red: 0.067, green: 0.067, blue: 0.067)
        }
    }

    var body: some View {
        Canvas { context, _ in
            context.scaleBy(x: size / 100, y: size / 100)
            let line = { (width: CGFloat) in StrokeStyle(lineWidth: width, lineJoin: .round) }
            switch platform {
            case "tiktok":
                context.stroke(Path(sign: "M58,18 V62 C58,70.28 51.28,77 43,77 C34.72,77 28,70.28 28,62 C28,53.72 34.72,47 43,47"), with: .color(.white), style: line(10))
                context.stroke(Path(sign: "M58,18 Q60,36 78,38"), with: .color(.white), style: line(10))
            case "instagram":
                context.stroke(Path(roundedRect: CGRect(x: 22, y: 22, width: 56, height: 56), cornerRadius: 17), with: .color(.white), style: line(8))
                context.stroke(.disc(50, 50, 13), with: .color(.white), style: line(8))
                context.fill(.disc(66, 34, 5), with: .color(.white))
            case "youtube":
                let play = Path(sign: "M38,30 L72,50 L38,70Z")
                context.fill(play, with: .color(.white))
                context.stroke(play, with: .color(.white), style: line(5))
            case "x": context.stroke(Path(sign: "M27,26 L73,74 M73,26 L27,74"), with: .color(.white), style: line(11))
            case "facebook":
                context.stroke(Path(sign: "M68,24 Q50,22 50,40 V84"), with: .color(.white), style: line(12))
                context.stroke(Path(sign: "M36,50 H66"), with: .color(.white), style: line(11))
            default: break
            }
        }
        .frame(width: size, height: size)
        .background(ground, in: RoundedRectangle(cornerRadius: size * 0.28, style: .continuous))
        .accessibilityElement()
        .accessibilityLabel(Self.name(platform))
    }
}
