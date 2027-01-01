import GenesisKit
import SwiftUI

/// Who gets the look of an element: others of its kind in this edit, and the same kind in other clips. Each clip can take it back
/// with one step of its own.
public struct CopyLookPanel: View {
    public struct Row: Identifiable, Equatable, Sendable {
        public let id: String
        public let title: String
        /// At the right in small letters: when it is, whose clip it is, what it has of the kind.
        public let note: String?
        /// False for one that has nothing to take the look: it stands there in pale letters and cannot be ticked.
        public let takes: Bool

        public init(_ id: String, _ title: String, note: String? = nil, takes: Bool = true) { (self.id, self.title, self.note, self.takes) = (id, title, note, takes) }
    }

    let word: String
    let among: String
    let here: [Row]
    /// Nil: this editor knows no other clips. Empty: they are still being read, or there is none.
    let clips: [Row]?
    let copy: (_ here: Set<String>, _ clips: Set<String>) -> Void
    /// The panel opened: what the other clips have is read now, and the rows follow.
    let read: () -> Void
    @State private var chosen: Set<String>
    @State private var others: Set<String> = []

    /// `word` is the kind for a person, "text" or "hook", and `among` the kind of the others in this edit: beside a hook there
    /// are only texts. Others of its own kind are ticked from the start.
    public init(_ word: String, among: String? = nil, here: [Row], clips: [Row]? = nil, read: @escaping () -> Void = {}, copy: @escaping (_ here: Set<String>, _ clips: Set<String>) -> Void) {
        (self.word, self.among, self.here, self.clips, self.read, self.copy) = (word, among ?? word, here, clips, read, copy)
        _chosen = State(initialValue: Self.ticked(word, among: among, here: here))
    }

    nonisolated static func ticked(_ word: String, among: String?, here: [Row]) -> Set<String> {
        among == nil || among == word ? Set(here.filter(\.takes).map(\.id)) : []
    }

    public var body: some View {
        let _ = RenderProbe.hit("kit.copyLookPanel")
        VStack(alignment: .leading, spacing: 12) {
            Text("Copy its look").font(.system(size: 15, weight: .heavy, design: .rounded)).accessibilityAddTraits(.isHeader)
            Text(verbatim: "How it is drawn, how large it is and how it moves. Never its words, its place or its time.").font(.system(size: 12)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            if !here.isEmpty { CopyLookList(title: clips == nil ? "In this edit" : "In this clip", rows: here, chosen: $chosen) }
            if let clips, !clips.isEmpty { CopyLookList(title: "The \(word) in other clips", rows: clips, chosen: $others) }
            if here.isEmpty, clips?.isEmpty != false { Text(verbatim: "There is no other \(word).").font(.system(size: 12.5)) }
            Button { copy(chosen, others) } label: { Text(verbatim: Self.says(among, chosen.count, others.count)).frame(maxWidth: .infinity) }
                .buttonStyle(.borderedProminent).controlSize(.large).disabled(chosen.isEmpty && others.isEmpty)
                .keyboardShortcut(.defaultAction).accessibilityIdentifier("editing.look.copy")
        }
        .padding(16)
        .frame(width: 300)
        .onAppear(perform: read)
    }

    /// "Copy to 3 texts and 2 clips".
    nonisolated static func says(_ word: String, _ here: Int, _ clips: Int) -> String {
        let parts = [here == 0 ? nil : Plural.count(here, word), clips == 0 ? nil : Plural.count(clips, "clip")].compactMap { $0 }
        return parts.isEmpty ? "Choose who gets it" : "Copy to \(parts.joined(separator: " and "))"
    }
}

private struct CopyLookList: View {
    let title: String
    let rows: [CopyLookPanel.Row]
    @Binding var chosen: Set<String>

    var body: some View {
        let _ = RenderProbe.hit("kit.copyLookList")
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text(verbatim: title).font(.system(size: 12.5, weight: .bold))
                Spacer()
                let open = rows.filter(\.takes), isAll = !open.isEmpty && chosen.count == open.count
                Button(isAll ? "None" : "All \(open.count)") { chosen = isAll ? [] : Set(open.map(\.id)) }.buttonStyle(.genHoverPlain()).font(.system(size: 12, weight: .semibold)).disabled(open.isEmpty)
                    .instantTooltip(isAll ? "Takes the tick from each" : "Ticks each of them")
            }
            FittedScroll(maxHeight: 190) {
                VStack(spacing: 0) {
                    ForEach(rows) { row in
                        let isOn = chosen.contains(row.id)
                        HStack(spacing: 8) {
                            Image(systemName: isOn ? "checkmark.circle.fill" : "circle").font(.system(size: 14, weight: .semibold)).foregroundStyle(isOn ? AnyShapeStyle(.tint) : AnyShapeStyle(.tertiary))
                            Text(verbatim: row.title).font(.system(size: 12.5)).lineLimit(1).truncationMode(.tail).foregroundStyle(row.takes ? AnyShapeStyle(.primary) : AnyShapeStyle(.tertiary))
                            Spacer(minLength: 6)
                            if let note = row.note { Text(verbatim: note).font(.system(size: 11.5).monospacedDigit()).foregroundStyle(row.takes ? AnyShapeStyle(.secondary) : AnyShapeStyle(.tertiary)).lineLimit(1).fixedSize() }
                        }
                        .padding(.horizontal, 6).frame(height: 27)
                        .rowButton(cornerRadius: 6) { if isOn { chosen.remove(row.id) } else if row.takes { chosen.insert(row.id) } }
                        .disabled(!row.takes)
                        .accessibilityAddTraits(isOn ? .isSelected : [])
                    }
                }
            }
        }
    }
}

/// The key on a page that opens the panel.
public struct CopyLookKey: View {
    let word: String
    let count: Int
    let clips: Bool
    let panel: (_ close: @escaping () -> Void) -> CopyLookPanel
    @State private var isOpen = false

    /// `count`: how many others of its kind there are. `clips`: other clips can take it too, so one element alone has a use for it.
    public init(_ word: String, count: Int, clips: Bool = false, panel: @escaping (_ close: @escaping () -> Void) -> CopyLookPanel) {
        (self.word, self.count, self.clips, self.panel) = (word, count, clips, panel)
    }

    public var body: some View {
        let _ = RenderProbe.hit("kit.copyLookKey")
        Button {
            PerfMainBusy.measure("kit.copyLook.open")
            isOpen = true
        } label: { Label("Copy its look", systemImage: "paintbrush.fill") }.buttonStyle(EditorKeyStyle(height: 34, fills: true)).disabled(count == 0 && !clips)
            .instantTooltip(count == 0 && !clips ? "There is no other \(word)" : "Others get how it is drawn, its size and how it moves")
            .accessibilityIdentifier("editing.look.copyKey")
            .popover(isPresented: $isOpen, arrowEdge: .trailing) { panel { isOpen = false } }
    }
}
