import AppKit
import GenesisKit
import SwiftUI

/// Where the colours to click come from: the style as it was made, the clip, and a few that always read well.
enum LookColors {
    static let usual = ["#FFFFFF", "#FFE81A", "#FF4A36", "#5CE1FF", "#4FD394", "#FF86BB", "#111114"]

    static func inStyle(_ look: LookValue) -> [String] {
        func walk(_ value: LookValue) -> [String] {
            switch value {
            case .text(let text): isColor(text) ? [text.uppercased()] : []
            case .list(let items): items.flatMap(walk)
            case .group(let fields): fields.sorted { $0.key < $1.key }.flatMap { walk($0.value) }
            default: []
            }
        }
        return unique(walk(look))
    }

    /// The few beside a value. The one that it has is always there, and none changes its place when another is clicked.
    static func beside(_ value: String?, own: String?, style: [String], clip: [String], most: Int) -> [String] {
        // Two blacks beside each other are one choice.
        var list = unique([own].compactMap { $0 } + style + clip + usual).reduce(into: [String]()) { list, color in
            if list.count < most, !list.contains(where: { distance($0, color) < 0.12 }) { list.append(color) }
        }
        if let value = value?.uppercased(), !list.contains(value), !list.isEmpty { list[list.count - 1] = value }
        return list
    }

    /// From 0 to 1, over the three parts of the colour.
    private static func distance(_ a: String, _ b: String) -> Double {
        let parts = { (hex: String) -> [Double] in let value = UInt32(hex.dropFirst(), radix: 16) ?? 0; return [16, 8, 0].map { Double(value >> $0 & 0xFF) / 255 } }
        return sqrt(zip(parts(a), parts(b)).reduce(0) { $0 + ($1.0 - $1.1) * ($1.0 - $1.1) } / 3)
    }

    static func unique(_ colors: [String]) -> [String] {
        var seen: Set<String> = []
        return colors.map { $0.uppercased() }.filter { seen.insert($0).inserted }
    }

    static func isColor(_ text: String) -> Bool { HexColor.number(text) != nil }

    /// "ffe", "#ffe81a" and "FFE81A" as "#FFE81A"; nil for anything else.
    static func read(_ typed: String) -> String? {
        var hex = typed.trimmingCharacters(in: .whitespaces).uppercased()
        if hex.hasPrefix("#") { hex.removeFirst() }
        if hex.count == 3 { hex = hex.map { "\($0)\($0)" }.joined() }
        return isColor("#\(hex)") ? "#\(hex)" : nil
    }
}

/// One colour as a small square; nil: the colour of the letters counts.
struct LookSwatch: View {
    let color: String?
    var isOn = false
    var size: CGFloat = 24
    @Environment(\.editorSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("kit.lookSwatch")
        let shape = RoundedRectangle(cornerRadius: size * 0.3, style: .continuous)
        ZStack {
            if let color { shape.fill(HexColor.color(color)) } else {
                shape.fill(skin.colors.well)
                Path { line in
                    line.move(to: CGPoint(x: size * 0.22, y: size * 0.78))
                    line.addLine(to: CGPoint(x: size * 0.78, y: size * 0.22))
                }
                .stroke(skin.colors.dim, lineWidth: 1.5)
            }
        }
        .frame(width: size, height: size)
        .overlay(shape.strokeBorder(skin.colors.text.opacity(0.16)))
        .overlay { if isOn { RoundedRectangle(cornerRadius: size * 0.3 + 3, style: .continuous).strokeBorder(skin.colors.text, lineWidth: 2).padding(-3.5) } }
        .contentShape(Rectangle())
    }
}

/// The colours of the rainbow: the way to every other colour.
private struct LookRainbow: View {
    var size: CGFloat = 24

    var body: some View {
        RoundedRectangle(cornerRadius: size * 0.3, style: .continuous)
            .fill(AngularGradient(colors: [.red, .orange, .yellow, .green, .cyan, .blue, .purple, .pink, .red], center: .center))
            .frame(width: size, height: size)
            .contentShape(Rectangle())
    }
}

/// A row of colours to click, and at its end the card with every other one.
struct LookColorRow: View {
    let hand: LookHand
    let path: String
    @Environment(\.lookIsNarrow) private var isNarrow

    var body: some View {
        let _ = RenderProbe.hit("kit.lookColorRow")
        let most = isNarrow ? 3 : 4, value = hand.look[path]?.text, isOptional = LookField[path]?.isOptional ?? false, says = LookField[path]?.says ?? "Colour"
        HStack(spacing: 5) {
            if isOptional {
                Button { hand.set(String(path.dropLast(".color".count)), to: nil) } label: { LookSwatch(color: nil, isOn: value == nil) }
                    .buttonStyle(.genHoverPlain()).instantTooltip("As the letters").accessibilityLabel("As the letters").accessibilityAddTraits(value == nil ? .isSelected : [])
            }
            ForEach(hand.colors(beside: path, most: isOptional ? most - 1 : most), id: \.self) { color in
                Button { hand.set(path, to: .text(color)) } label: { LookSwatch(color: color, isOn: value?.uppercased() == color) }
                    .buttonStyle(.genHoverPlain()).instantTooltip(color).accessibilityLabel("\(says) \(color)").accessibilityAddTraits(value?.uppercased() == color ? .isSelected : [])
            }
            LookColorKey(hand: hand, path: path) { LookRainbow() }
        }
        .frame(height: 28)
    }
}

/// A key that opens the card of a colour.
struct LookColorKey<Label: View>: View {
    let hand: LookHand
    let path: String
    @ViewBuilder let label: Label
    @State private var isOpen = false

    var body: some View {
        let _ = RenderProbe.hit("kit.lookColorKey")
        let says = LookField[path]?.says ?? "Colour"
        Button {
            PerfMainBusy.measure("kit.lookColor.open")
            isOpen.toggle()
        } label: { label }
            .buttonStyle(.genHoverPlain())
            .popover(isPresented: $isOpen, arrowEdge: .bottom) { LookColorCard(hand: hand, path: path) }
            .instantTooltip(says)
            .accessibilityLabel(says)
            .accessibilityValue(hand.value(path)?.text ?? "")
    }
}

extension LookColorKey where Label == LookSwatch {
    /// The colour itself is the key.
    init(hand: LookHand, path: String) { self.init(hand: hand, path: path) { LookSwatch(color: hand.look[path]?.text) } }
}

extension LookHand {
    func colors(beside path: String, most: Int) -> [String] {
        let style = style?.look
        return LookColors.beside(look[path]?.text, own: style?[path]?.text, style: style.map(LookColors.inStyle) ?? [], clip: shelf.colors, most: most)
    }
}

/// Every way to a colour: the ones of the style and of the clip, its number, one from the picture, and the system's panel.
struct LookColorCard: View {
    let hand: LookHand
    let path: String
    @State private var typed = ""
    @State private var pause = LookPause()
    @FocusState private var types: Bool

    var body: some View {
        let _ = RenderProbe.hit("kit.lookColorCard")
        let value = hand.look[path]?.text, style = LookColors.inStyle(hand.style?.look ?? hand.look)
        VStack(alignment: .leading, spacing: 11) {
            if LookField[path]?.isOptional == true {
                Button {
                    pause.drop()
                    hand.set(path.hasSuffix(".to") ? path : String(path.dropLast(".color".count)), to: nil)
                } label: {
                    HStack(spacing: 8) { LookSwatch(color: nil, isOn: value == nil, size: 20); Text(path.hasSuffix(".to") ? "No second colour" : "As the letters").font(.system(size: 12.5)) }
                }
                .buttonStyle(.genHoverPlain())
            }
            group("In this style", style, value)
            group("In this clip", LookColors.unique(hand.shelf.colors), value)
            group("Always good", LookColors.usual, value)
            HStack(spacing: 8) {
                TextField("Number", text: $typed, prompt: Text(verbatim: "#FFE81A"))
                    .textFieldStyle(.roundedBorder).labelsHidden().font(.system(size: 12.5).monospaced()).focused($types).frame(width: 92)
                    .onSubmit(write)
                    .onChange(of: value, initial: true) { if !types { typed = value ?? "" } }
                    .accessibilityLabel("Number of the colour")
                IconButton(systemName: "eyedropper", tooltip: "Take a colour from the picture", action: sample)
                Spacer(minLength: 0)
                Button("Every colour…") { LookColorPanel.shared.open(value) { move($0) } }.buttonStyle(.link).font(.system(size: 12.5))
            }
        }
        .padding(14)
        .frame(width: 252)
        .onDisappear { pause.now() }
    }

    @ViewBuilder private func group(_ title: String, _ colors: [String], _ value: String?) -> some View {
        if !colors.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                Text(verbatim: title).font(.system(size: 11.5, weight: .medium)).foregroundStyle(.secondary)
                HStack(spacing: 7) {
                    ForEach(colors.prefix(8), id: \.self) { color in
                        Button { choose(color) } label: { LookSwatch(color: color, isOn: color == value?.uppercased(), size: 20) }
                            .buttonStyle(.genHoverPlain()).instantTooltip(color).accessibilityLabel(color)
                    }
                }
            }
        }
    }

    private func write() {
        guard let color = LookColors.read(typed) else { return typed = hand.look[path]?.text ?? "" }
        typed = color
        choose(color)
    }

    /// A colour chosen at once. The step of the panel that still waits is older, so it must not come after it.
    private func choose(_ color: String) {
        pause.drop()
        hand.set(path, to: .text(color))
    }

    private func move(_ color: String) {
        hand.set(path, to: .text(color), isHeld: true)
        pause.after { hand.set(path, to: .text(color)) }
    }

    private func sample() {
        NSColorSampler().show { picked in
            guard let picked, let hex = HexColor.hex(Color(nsColor: picked)) else { return }
            Task { @MainActor in choose(hex) }
        }
    }
}

/// The colour panel of the system. It opens only when a person asks for it, and it writes to the colour that asked last.
@MainActor
final class LookColorPanel: NSObject {
    static let shared = LookColorPanel()
    private var changed: ((String) -> Void)?

    func open(_ color: String?, changed: @escaping (String) -> Void) {
        let panel = NSColorPanel.shared
        self.changed = nil
        panel.showsAlpha = false
        panel.isContinuous = true
        if let color { panel.color = NSColor(HexColor.color(color)) }
        panel.setTarget(self)
        panel.setAction(#selector(pick(_:)))
        self.changed = changed
        panel.orderFront(nil)
    }

    @objc private func pick(_ panel: NSColorPanel) { if let hex = HexColor.hex(Color(nsColor: panel.color)) { changed?(hex) } }
}
