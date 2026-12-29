import SwiftUI

/// Two words in a caption style, drawn from its values: the colours, the box, the edge and the turn. The letters are the
/// nearest ones of the Mac. It stands there until the service has drawn the real picture, which waits for a quiet hour.
struct WrittenStyle: View {
    let style: ClipsCaptions.Style
    let words: [String]

    private func value(_ id: String) -> ClipsValue? { style.values[id] ?? nil }
    private func color(_ id: String) -> Color? { value(id)?.text.map(HexColor.color) }

    private static let faces: [String: (name: String?, width: Font.Width, weight: Font.Weight)] = [
        "anton": ("Impact", .condensed, .regular), "bebas-neue": (nil, .compressed, .heavy), "oswald": (nil, .condensed, .bold), "barlow-condensed": (nil, .compressed, .bold), "bangers": ("Chalkboard SE", .standard, .bold),
        "caveat-brush": ("Bradley Hand", .standard, .bold), "press-start-2p": ("Menlo", .standard, .bold), "vt323": ("Menlo", .standard, .regular), "courier-prime": ("Courier New", .standard, .bold),
        "dm-serif-display": ("Georgia", .standard, .regular), "playfair-display": ("Georgia", .standard, .bold), "shrikhand": ("Cooper Black", .standard, .regular), "bungee": (nil, .expanded, .black), "russo-one": (nil, .expanded, .heavy),
        "exo-2": (nil, .expanded, .bold), "kanit": (nil, .standard, .black), "montserrat": (nil, .expanded, .heavy),
    ]

    var body: some View {
        let _ = RenderProbe.hit("clips.writtenStyle")
        let isUpper = value("capitals")?.text == "all", shown = words.map { isUpper ? $0.uppercased() : $0 }
        let box = value("box")?.text ?? "none", edge = min(3, (value("edge")?.number ?? 0) * 26), shape = value("box-shape")?.text
        let rounding: CGFloat = shape == "square" || shape == "paper" || shape == "marker" ? 2 : shape == "pill" ? 20 : 8
        HStack(spacing: box == "word" ? 4 : 6) {
            ForEach(Array(shown.enumerated()), id: \.offset) { index, word in
                let isSaid = index == shown.count - 1
                letters(word, (isSaid ? color("said-color") ?? color("accent-color") : nil) ?? color("color") ?? .white, edge: edge)
                    .padding(.horizontal, box == "word" ? 5 : 0)
                    .background { if box == "word" { RoundedRectangle(cornerRadius: rounding, style: .continuous).fill(color("box-color") ?? .black) } }
            }
        }
        .padding(.horizontal, box == "text" || box == "line" ? 10 : 0)
        .padding(.vertical, box == "text" || box == "line" ? 3 : 0)
        .background { if box == "text" || box == "line" { RoundedRectangle(cornerRadius: rounding, style: .continuous).fill(color("box-color") ?? .black) } }
        .rotationEffect(.degrees(value("turn")?.number ?? 0))
        .lineLimit(1)
        .minimumScaleFactor(0.5)
        .padding(.horizontal, 10)
    }

    /// Long words in wide letters are smaller, so that both words always stand inside their tile.
    private var size: CGFloat {
        let face = Self.faces[value("font")?.text ?? ""], letters = CGFloat(words.joined(separator: " ").count)
        let wide: CGFloat = face?.width == .expanded ? 0.86 : face?.width == .compressed ? 0.44 : face?.width == .condensed ? 0.52 : face?.name == nil ? 0.62 : 0.6
        return min(23, 138 / max(1, letters * wide * (value("capitals")?.text == "all" ? 1.14 : 1)))
    }

    private var font: Font {
        let face = Self.faces[value("font")?.text ?? ""]
        return face?.name.map { .custom($0, size: size) } ?? .system(size: size, weight: face?.weight ?? .heavy, design: ["nunito", "paytone-one", "rubik"].contains(value("font")?.text ?? "") ? .rounded : .default)
    }

    private func letters(_ word: String, _ color: Color, edge: Double) -> some View {
        let text = Text(verbatim: word).font(font).fontWidth(Self.faces[value("font")?.text ?? ""]?.width ?? .standard).tracking(-0.3)
        let line = self.color("edge-color") ?? .black
        return ZStack {
            // SwiftUI strokes no letters, so the edge is the word eight times around itself.
            if edge > 0.4 { ForEach(0..<8, id: \.self) { step in text.foregroundStyle(line).offset(x: edge * cos(Double(step) * .pi / 4), y: edge * sin(Double(step) * .pi / 4)) } }
            text.foregroundStyle(color)
        }
        .shadow(color: .black.opacity((value("shadow")?.number ?? 0) * 0.6), radius: 1.5, y: 1.5)
        .fixedSize()
    }
}
