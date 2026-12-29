import AppKit
import GenesisKitEditing
import SwiftUI

/// The ground of one part of the room, a little apart from the colour of the room.
struct RoomGround: View {
    @Environment(\.colorScheme) private var face

    var body: some View { RoundedRectangle(cornerRadius: 20, style: .continuous).fill(face == .dark ? Color.black.opacity(0.22) : Color.white.opacity(0.42)) }
}

/// A part of the room at the right: its name, what it says at the end of the line, and its controls.
struct RoomBox<Side: View, Content: View>: View {
    let title: String
    @ViewBuilder let side: Side
    @ViewBuilder let content: Content
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.roomBox")
        VStack(alignment: .leading, spacing: Content.self == EmptyView.self ? 0 : 8) {
            HStack(spacing: 8) {
                Text(verbatim: title).font(ClipsFont.name(14.5)).foregroundStyle(skin(.text)).lineLimit(1).accessibilityAddTraits(.isHeader)
                Spacer(minLength: 4)
                side
            }
            .frame(minHeight: 28)
            content
        }
        .padding(.horizontal, 13).padding(.top, 6).padding(.bottom, Content.self == EmptyView.self ? 6 : 10)
        .background(RoomGround())
        .accessibilityElement(children: .contain)
    }
}

/// The words that say who plays and who clipped it: how they look, what they say, and when they stand there.
struct NoteBox: View {
    let model: CompilationModel
    let entry: ClipsCompilation.Entry
    let isWide: Bool
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.noteBox")
        let note = entry.shows.note
        RoomBox(title: "Its note") {
            if note.byHand { ResetKey(model: model, entry: entry.id, what: .note) } else if note.style != ClipsCompilation.Note.none {
                if entry.note != nil { IconButton(systemName: "arrow.uturn.backward", tooltip: "Take the note of the whole video again") { model.change(.note(entry.id, nil)) }.foregroundStyle(skin(.second)) }
                ChoiceBar(name: "When the note comes", choices: [.init(ClipsCompilation.Note.End.start, "At the start"), .init(.end, "At the end")], chosen: note.at) { model.change(.note(entry.id, .init(at: $0))) }
            }
        } content: {
            if note.byHand {
                Text("You changed it in the editor, so it stays as you left it.").font(ClipsFont.read(13)).foregroundStyle(skin(.second)).fixedSize(horizontal: false, vertical: true)
            } else {
                styles(note)
                if note.style != ClipsCompilation.Note.none { words(note) }
            }
        }
    }

    @ViewBuilder private func styles(_ note: ClipsCompilation.Entry.ShownNote) -> some View {
        if model.noteStyles.isEmpty { MissingStyles() } else {
            ScrollView(.horizontal) {
                HStack(alignment: .top, spacing: isWide ? 10 : 9) {
                    // lint-rules-ignore: short list (the styles for notes)
                    ForEach(model.noteStyles) { style in tile(style.title, isOn: note.style == style.id) { NoteStamp(style: style.id).scaleEffect(1.5) } act: { model.change(.note(entry.id, .init(style: style.id))) } }
                    tile("None", isOn: note.style == ClipsCompilation.Note.none) { Image(systemName: "xmark").font(.system(size: 14, weight: .bold)).foregroundStyle(.white.opacity(0.6)) } act: { model.change(.note(entry.id, .init(style: ClipsCompilation.Note.none))) }
                }
                .padding(6)
            }
            .scrollIndicators(.never)
            .padding(-6)
        }
    }

    private func tile(_ title: String, isOn: Bool, @ViewBuilder picture: () -> some View, act: @escaping () -> Void) -> some View {
        Button(action: act) {
            VStack(spacing: 7) {
                picture().frame(width: isWide ? 84 : 65, height: 38).background(Color(white: 0.09), in: RoundedRectangle(cornerRadius: 13, style: .continuous)).environment(\.colorScheme, .dark)
                    .overlay { if isOn { RoundedRectangle(cornerRadius: 17, style: .continuous).inset(by: -4).strokeBorder(skin(.text), lineWidth: 3) } }
                Text(verbatim: title).font(.system(size: 12, weight: isOn ? .bold : .semibold, design: .rounded)).foregroundStyle(isOn ? skin(.text) : skin(.second)).lineLimit(1)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(CardPress())
        .accessibilityLabel(title == "None" ? "No note" : "Note: \(title)")
        .accessibilityAddTraits(isOn ? .isSelected : [])
    }

    private func words(_ note: ClipsCompilation.Entry.ShownNote) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(0..<max(2, note.lines.count), id: \.self) { row in
                TemplateRow(name: row == 0 ? "Name" : row == 1 ? "Under it" : "Line \(row + 1)", template: note.lines.indices.contains(row) ? note.lines[row] : "", fields: model.fields) { line in
                    var lines = note.lines + Array(repeating: "", count: max(0, row + 1 - note.lines.count))
                    lines[row] = line
                    while lines.last?.isEmpty == true { lines.removeLast() }
                    model.change(.note(entry.id, .init(lines: lines)))
                }
                .id("\(entry.id) \(row)")
            }
            // What it says stands under the clip on the board, so only a note that says nothing is explained here.
            if note.filled.isEmpty { Text("The clip knows none of this, so it gets no note.").font(ClipsFont.read(12.5)).foregroundStyle(skin(.second)).fixedSize(horizontal: false, vertical: true) }
            NumberBoxes([
                NumberBoxes.seconds("Comes after", note.delaySec, in: 0...60, step: 0.1) { model.change(.note(entry.id, .init(delaySec: $0))) },
                NumberBoxes.seconds("Stays", note.holdSec, in: 0.5...60, step: 0.1) { model.change(.note(entry.id, .init(holdSec: $0))) },
            ])
        }
    }
}

/// Numbers that can be typed over, in the boxes of the editor's tool pages, so that the whole window writes a number one way.
struct NumberBoxes: View {
    let rows: [InspectorRow]
    @Environment(\.clipsSkin) private var skin

    init(_ rows: [InspectorRow]) { self.rows = rows }

    var body: some View {
        let _ = RenderProbe.hit("clips.numberBoxes")
        HStack(spacing: 6) {
            // lint-rules-ignore: short list (one or two numbers)
            ForEach(rows) { ToolNumbers([$0], columns: 1).background(skin(.roomKey).opacity(0.7), in: RoundedRectangle(cornerRadius: 9, style: .continuous)) }
        }
        .environment(\.editorSkin, .clips)
    }

    /// "0.6 s", with a point on every Mac.
    static func seconds(_ name: String, _ value: Double, in range: ClosedRange<Double>, step: Double, set: @escaping (Double) -> Void) -> InspectorRow { row(name, value, "s", in: range, step: step, set: set) }

    static func row(_ name: String, _ value: Double, _ unit: String, in range: ClosedRange<Double>, step: Double, set: @escaping (Double) -> Void) -> InspectorRow {
        let words = { (value: Double) in value.formatted(.number.precision(.fractionLength(0...1)).grouping(.never).locale(Locale(identifier: "en_US"))) + " " + unit }
        return InspectorRow(name, name, .number(.init(value, in: range, step: step, words: words, move: set)))
    }
}

/// One line of the note: words that he types and names that the clip fills in.
struct TemplateRow: View {
    let name: String
    let template: String
    let fields: [ClipsCompilations.Field]
    let set: (String) -> Void
    @Environment(\.clipsSkin) private var skin
    @State private var isTyping = false

    var body: some View {
        let _ = RenderProbe.hit("clips.templateRow")
        HStack(spacing: 8) {
            Text(verbatim: name).font(ClipsFont.label(12.5)).foregroundStyle(skin(.second)).lineLimit(1).frame(width: 58, alignment: .leading)
            TokenField(name: name, template: template, fields: fields, isTyping: $isTyping, set: set).frame(height: 22)
            // lint-rules-ignore: short list (a note has four lines at most)
            MenuButton(style: .genHoverPlain(), items: { fields.map { field in .action(field.title) { set([template, "{\(field.id)}"].filter { !$0.isEmpty }.joined(separator: " ")) } } }) {
                Image(systemName: "plus").font(.system(size: 11, weight: .bold)).foregroundStyle(skin(.second)).frame(width: 20, height: 22)
            }
            .instantTooltip("Something that each clip fills in by itself").accessibilityLabel("Add a name to \(name)")
        }
        .padding(.leading, 12).padding(.trailing, 6).frame(height: 32)
        .background(skin(.roomKey).opacity(0.7), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(skin(.text), lineWidth: isTyping ? 2.5 : 0))
    }
}
