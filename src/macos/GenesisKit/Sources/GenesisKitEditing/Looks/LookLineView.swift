import GenesisKit
import SwiftUI

/// A group of the page with the rows that its element adds.
struct LookGroupView: View {
    let group: LookGroup
    let hand: LookHand
    let opened: LookOpened

    var body: some View {
        let _ = RenderProbe.hit("kit.lookGroupView")
        let rows = group.own.map(hand.shelf.rows) ?? [], why = whyAll
        if let why {
            ToolSection(group.title) { InspectorNote(why).padding(.bottom, 2) }
        } else {
            ToolSection(group.title) {
                VStack(alignment: .leading, spacing: LookMeasure.gap) {
                    if group.own != .letters, group.own != .word { LookOwnRows(rows: rows) }
                    ForEach(group.lines) { line in
                        // Which word it is stands right over its colour.
                        if group.own == .word, line.about == "accent" { LookOwnRows(rows: rows) }
                        if line.form == .elementSize { LookOwnRows(rows: hand.shelf.rows(.size)) } else { LookLineView(line: line, hand: hand, opened: opened, own: line.about == "type" ? rows.filter(LookOwnRows.isBox) : []).equatable() }
                    }
                    if group.own == .letters { LookOwnRows(rows: rows.filter { !LookOwnRows.isBox($0) }) }
                }
            }
        }
    }

    /// One reason for the whole group stands there once, in place of controls that are all off.
    private var whyAll: String? {
        let reasons = Set(group.lines.map { hand.shelf.why($0.about) })
        return reasons.count == 1 ? reasons.first ?? nil : nil
    }
}

enum LookMeasure {
    /// Between two lines. They are 28 high, and a page has about twenty.
    static let gap: CGFloat = 3
}

/// One line: its name, its controls, and what stands behind its name.
struct LookLineView: View, @preconcurrency Equatable {
    let line: LookLine
    // lint-rules-ignore: `seen` holds everything that the hand shows for this line
    let hand: LookHand
    // lint-rules-ignore: an observed object that is the same for the life of the page
    let opened: LookOpened
    /// Numbers of the element that stand among the ones of the look.
    let own: [InspectorRow]
    private let seen: LookSeen
    @Environment(\.editorSkin) private var skin
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    init(line: LookLine, hand: LookHand, opened: LookOpened, own: [InspectorRow] = []) {
        (self.line, self.hand, self.opened, self.own) = (line, hand, opened, own)
        seen = hand.seen(line)
    }

    /// The rows of the element hold closures, so a line with them always draws.
    static func == (a: LookLineView, b: LookLineView) -> Bool { a.line == b.line && a.seen == b.seen && a.own.isEmpty && b.own.isEmpty }

    var body: some View {
        let _ = RenderProbe.hit("kit.lookLineView")
        let isOpen = !line.more.isEmpty && opened.lines.contains(line.id)
        VStack(alignment: .leading, spacing: LookMeasure.gap) {
            switch line.form {
            case .numbers(let columns): numbers(columns)
            case .flags: flags
            case .slider: slider
            case .elementSize: EmptyView()
            case .line:
                HStack(alignment: .top, spacing: 6) {
                    name(isOpen)
                    Spacer(minLength: 2)
                    ForEach(Array(line.parts.enumerated()), id: \.offset) { _, part in LookPartView(part: part, line: line, hand: hand) }
                }
            }
            if isOpen {
                VStack(alignment: .leading, spacing: LookMeasure.gap) { ForEach(line.more) { LookLineView(line: $0, hand: hand, opened: opened).equatable() } }
                    .padding(.leading, 11)
                    .overlay(alignment: .leading) { Capsule().fill(skin.colors.accent.opacity(0.55)).frame(width: 2) }
                    .padding(.bottom, 4)
                    .transition(.opacity)
            }
        }
    }

    private func name(_ isOpen: Bool) -> some View {
        LookName(line: line, hand: hand, isOpen: isOpen) {
            withAnimation(reduceMotion ? nil : .easeOut(duration: 0.16)) { opened.lines.formSymmetricDifference([line.id]) }
        }
    }

    private func numbers(_ columns: Int) -> some View {
        let paths = line.parts.compactMap { if case .value(let path) = $0 { path } else { nil } }
        let count = paths.count + own.count
        return Grid(horizontalSpacing: 6, verticalSpacing: LookMeasure.gap + 1) {
            ForEach(Array(stride(from: 0, to: count, by: columns)), id: \.self) { start in
                GridRow {
                    ForEach(start..<min(count, start + columns), id: \.self) { place in
                        if place < paths.count { LookNumberField(hand: hand, path: paths[place], isTitled: true).frame(maxWidth: .infinity) } else { LookOwnBox(row: own[place - paths.count]) }
                    }
                    ForEach(0..<max(0, start + columns - count), id: \.self) { _ in Color.clear.frame(maxWidth: .infinity, maxHeight: 0) }
                }
            }
        }
    }

    private var flags: some View {
        ForEach(line.parts.compactMap { if case .value(let path) = $0 { path } else { nil } }, id: \.self) { path in
            let why = hand.why(path)
            LookOff(why: why) {
                HStack {
                    LookWord(LookField[path]?.title ?? path)
                    Spacer(minLength: 6)
                    LookSwitch(title: LookField[path]?.says ?? path, isOn: hand.value(path)?.flag ?? false) { hand.set(path, to: .flag($0)) }
                }
            }
        }
    }

    @ViewBuilder private var slider: some View {
        if case .value(let path)? = line.parts.first, let field = hand.number(path) {
            HStack(spacing: 10) {
                name(false).frame(minWidth: 86, alignment: .leading)
                LookOff(why: hand.why(path)) { LookSlider(says: LookField[path]?.says ?? line.title, number: field.number, sign: field.unit.sign, step: field.step, id: "look.\(path)") }
            }
            .frame(minHeight: 29)
        }
    }
}

/// The name of a line. A dot says that a person changed it, and gives the value of the style back; a chevron opens the rest.
private struct LookName: View {
    let line: LookLine
    let hand: LookHand
    let isOpen: Bool
    let toggle: () -> Void
    @Environment(\.editorSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("kit.lookName")
        let changed = hand.changed(line)
        HStack(spacing: 5) {
            if line.more.isEmpty { words } else {
                Button(action: toggle) {
                    HStack(spacing: 4) {
                        words
                        Image(systemName: "chevron.right").font(.system(size: 8.5, weight: .bold)).foregroundStyle(skin.colors.dim).rotationEffect(.degrees(isOpen ? 90 : 0))
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.genHoverPlain())
                .instantTooltip(isOpen ? "Fewer values" : "Every value of it")
                .accessibilityLabel("\(line.title), every value")
                .accessibilityAddTraits(isOpen ? .isSelected : [])
            }
            if !changed.isEmpty {
                Button { hand.putBack(changed, name: line.title) } label: { Circle().fill(skin.colors.accent).frame(width: 6, height: 6).padding(5).contentShape(Rectangle()) }
                    .buttonStyle(.genHoverPlain())
                    .instantTooltip("Yours. Click for the value of \(hand.style?.title ?? "the style")")
                    .accessibilityLabel("Put \(line.title) back")
            }
        }
        .frame(minHeight: 28)
    }

    private var words: some View { Text(verbatim: line.title).font(.system(size: 12.5, weight: .medium)).foregroundStyle(skin.colors.dim).lineLimit(1).fixedSize() }
}

/// A control that is off says why, under the pointer and to VoiceOver.
struct LookOff<Content: View>: View {
    let why: String?
    @ViewBuilder let content: Content

    var body: some View {
        let _ = RenderProbe.hit("kit.lookOff")
        if let why {
            // lint-rules-ignore: a page has about twenty lines, and it is no list of rows
            content.disabled(true).allowsHitTesting(false).overlay { Color.clear.contentShape(Rectangle()) }.instantTooltip(why).accessibilityHint(why)
        } else { content }
    }
}

/// The number of a field in its box.
struct LookNumberField: View {
    let hand: LookHand
    let path: String
    var isTitled = false

    var body: some View {
        let _ = RenderProbe.hit("kit.lookNumberField")
        if let field = hand.number(path) {
            let says = LookField[path]?.says ?? path, why = hand.why(path)
            LookOff(why: why) { LookNumber(title: isTitled ? LookField[path]?.title ?? "" : "", says: says, number: field.number, sign: isTitled ? field.unit.sign : LookField.arrows[path] ?? field.unit.sign, step: field.step, id: "look.\(path)") }
                .lookTip(why == nil ? says : nil)
        }
    }
}

extension LookHand {
    /// A second colour that is seen beside the first one.
    func second(of path: String) -> String { value("\(path).color")?.text?.uppercased() == "#FF4A36" ? "#FFE81A" : "#FF4A36" }

    /// The values and the parts of a line that differ from the style that the look came from, as far as they can be changed.
    func changed(_ line: LookLine) -> [String] {
        guard let style = style?.look else { return [] }
        let paths = line.fields(look).filter { look[$0] != style[$0] } + line.parts(of: look, unlike: style)
        return paths.filter { refusal($0) == nil }
    }

    func putBack(_ paths: [String], name: String) {
        guard let style = style?.look else { return }
        let next = paths.reduce(shelf.look ?? look) { look, path in
            // A list that got longer or shorter goes back to the number of the style; what stays in it keeps its values.
            if look[path]?.list != nil || style[path]?.list != nil {
                let mine = look[path]?.list ?? [], theirs = style[path]?.list ?? []
                return look.setting(path, to: style[path] == nil ? nil : .list(Array(mine.prefix(theirs.count)) + theirs.dropFirst(mine.count)))
            }
            // A part that only one of the two has comes or goes as a whole.
            let part = path.split(separator: ".").dropLast().joined(separator: ".")
            return !part.isEmpty && (style[part] == nil) != (look[part] == nil) ? look.setting(part, to: style[part]) : look.setting(path, to: style[path])
        }
        let path = paths.count == 1 ? paths[0] : ""
        shelf.change(LookChange(path: path, value: path.isEmpty ? nil : next[path], look: next, name: "Put \(name) back", isHeld: false))
    }
}

/// The rows of the element itself in the form of the page: numbers in boxes, sliders and choices as lines.
struct LookOwnRows: View {
    let rows: [InspectorRow]

    var body: some View {
        let _ = RenderProbe.hit("kit.lookOwnRows")
        ForEach(Array(pieces.enumerated()), id: \.offset) { _, piece in
            if Self.isBox(piece[0]) {
                HStack(spacing: 6) { ForEach(piece) { LookOwnBox(row: $0) } }
            } else { single(piece[0]) }
        }
    }

    /// Numbers that are typed stand beside each other, at most three.
    private var pieces: [[InspectorRow]] {
        rows.reduce(into: []) { pieces, row in
            if Self.isBox(row), let last = pieces.last, last.count < 3, Self.isBox(last[0]) { pieces[pieces.count - 1].append(row) } else { pieces.append([row]) }
        }
    }

    static func isBox(_ row: InspectorRow) -> Bool { if case .number(let number) = row.control { number.isTyped } else { false } }

    @ViewBuilder private func single(_ row: InspectorRow) -> some View {
        switch row.control {
        case .number(let number):
            HStack(spacing: 10) {
                LookWord(row.title).frame(minWidth: 86, alignment: .leading)
                LookSlider(says: row.spoken ?? row.title, number: number, sign: Self.sign(number), step: number.step, id: row.id)
            }
            .frame(minHeight: 29).disabled(row.isOff).lookTip(row.help)
        case .choice(let choice):
            HStack(spacing: 6) {
                LookWord(row.title)
                Spacer(minLength: 4)
                if choice.options.count <= 4, choice.options.reduce(0, { $0 + $1.title.count }) <= 30 {
                    GenSegmentedTabs(row.spoken ?? row.title, items: choice.options.map { .init($0.id, $0.title) }, selection: Binding(get: { choice.value ?? "" }, set: choice.pick), minSegmentWidth: 34, identifier: row.id).fixedSize()
                } else { LookMenu(title: row.spoken ?? row.title, options: choice.options.map { .init(id: $0.id, title: $0.title) }, chosen: choice.value, pick: choice.pick) }
            }
            .frame(minHeight: 29).disabled(row.isOff).lookTip(row.help)
        case .text(let value, let move, let settle): LookWords(row: row, value: value, move: move, settle: settle)
        default: InspectorRows([row])
        }
    }

    /// The sign behind a number: "%" of "50 %".
    static func sign(_ number: InspectorRow.Number) -> String {
        let words = number.words(number.value)
        guard let end = words.lastIndex(where: \.isNumber) else { return "" }
        return words[words.index(after: end)...].trimmingCharacters(in: .whitespaces)
    }
}

/// Words of the element: its name at the left, and what is typed over as many lines as it needs. Return keeps it, and a pause
/// of the hands does too.
private struct LookWords: View {
    let row: InspectorRow
    let value: String
    let move: (String) -> Void
    let settle: (String) -> Void
    @State private var words = TypedWords()
    @State private var choosesAll = false
    @FocusState private var types: Bool
    @Environment(\.editorSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("kit.lookWords")
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            if !row.title.isEmpty { LookWord(row.title).frame(minWidth: 74, alignment: .leading) }
            TextField(row.title, text: Binding(get: { words.text }, set: { words.typed($0) }), prompt: Text("Write here"), axis: .vertical)
                .labelsHidden().textFieldStyle(.plain).lineLimit(1...6)
                .font(.system(size: 13.5, weight: .semibold, design: .rounded)).foregroundStyle(skin.colors.text)
                .focused($types)
                .endsTyping(atAClickElsewhereWhile: types, selectsAll: choosesAll, write)
                // Return and Esc give the keys back to the window, so that Space plays again.
                .onSubmit { types = false }
                .onExitCommand { types = false }
                .accessibilityLabel(row.spoken ?? row.title)
                .accessibilityIdentifier(row.id)
        }
        .padding(.horizontal, 12).padding(.vertical, 10)
        .background(skin.colors.well, in: RoundedRectangle(cornerRadius: 11, style: .continuous))
        .overlay { if types { RoundedRectangle(cornerRadius: 11, style: .continuous).strokeBorder(skin.colors.accent, lineWidth: 1.5) } }
        .contentShape(Rectangle())
        .onTapGesture { types = true }
        .lookTip(row.help)
        .padding(.vertical, 2)
        .onChange(of: value, initial: true) { words.arrived(value, isTyping: types) }
        .onChange(of: words.text) { if types { move(words.text) } }
        .onChange(of: types) { _, types in
            guard !types else { return }
            choosesAll = false
            write()
        }
        .task(id: row.wantsKeys != nil) {
            guard let took = row.wantsKeys else { return }
            // The field stands in its window only after this pass.
            await Task.yield()
            choosesAll = true
            types = true
            took()
        }
        .task(id: words.text) {
            guard types else { return }
            try? await Task.sleep(for: .milliseconds(1500))
            if !Task.isCancelled { write() }
        }
    }

    private func write() { if let kept = words.rested() { settle(kept) } }
}

/// A number of the element in its box.
struct LookOwnBox: View {
    let row: InspectorRow

    var body: some View {
        let _ = RenderProbe.hit("kit.lookOwnBox")
        if case .number(let number) = row.control {
            LookNumber(title: row.title, says: row.spoken ?? row.title, number: number, sign: LookOwnRows.sign(number), step: number.step, id: row.id).frame(maxWidth: .infinity).disabled(row.isOff).lookTip(row.help)
        }
    }
}

struct LookWord: View {
    let text: String
    @Environment(\.editorSkin) private var skin
    init(_ text: String) { self.text = text }
    var body: some View { Text(verbatim: text).font(.system(size: 12.5, weight: .medium)).foregroundStyle(skin.colors.dim).lineLimit(1) }
}

extension View {
    /// A tooltip when there is something to say.
    @ViewBuilder func lookTip(_ words: String?) -> some View { if let words { instantTooltip(words) } else { self } }
}

private struct LookNarrowKey: EnvironmentKey { static let defaultValue = false }

extension EnvironmentValues {
    /// The page of a small window: fewer colours beside each other, and a menu in place of a row of keys.
    var lookIsNarrow: Bool {
        get { self[LookNarrowKey.self] }
        set { self[LookNarrowKey.self] = newValue }
    }
}

/// A name in its own letters, in the largest of a few sizes that fits: a font of a file does not shrink by itself.
struct LookFittedName: View {
    let text: String
    let font: (CGFloat) -> Font
    let sizes: [CGFloat]
    /// A name that fits in no size stands in so many lines.
    var lines = 1

    var body: some View {
        ViewThatFits(in: .horizontal) {
            ForEach(sizes, id: \.self) { Text(verbatim: text).font(font($0)).lineLimit(1).fixedSize() }
            Text(verbatim: text).font(font(lines > 1 ? 10.5 : sizes.last ?? 8)).lineLimit(lines).lineSpacing(-1.5).minimumScaleFactor(lines > 1 ? 0.7 : 1)
        }
    }
}
