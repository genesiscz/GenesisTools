import SwiftUI

/// The tag field of the Work screen, the web's `TagPicker`: the chosen tags as chips and one search box. Without typing
/// it lists the saved tags with their counts (every tag while none is saved); typing finds saved and ad hoc tags alike,
/// and a word that is no tag yet offers "Create". A tag that matches one in the registry, in any case, takes the
/// registry's spelling, so "Perf" and "perf" stay one tag. Up and Down move the highlight, Return adds it, Esc clears
/// the word or closes.
public struct WorkTagPicker: View {
    let tags: [String]
    let options: @MainActor (String) async throws -> [WorkTagValue]
    let change: ([String]) -> Void
    var close: () -> Void = {}

    public init(tags: [String], options: @escaping @MainActor (String) async throws -> [WorkTagValue],
                change: @escaping ([String]) -> Void, close: @escaping () -> Void = {}) {
        self.tags = tags
        self.options = options
        self.change = change
        self.close = close
    }

    @State private var typed = ""
    @State private var found: [WorkTagValue] = []
    /// The query `found` answers; Return waits for the answer to the word in the field.
    @State private var foundFor: String?
    @State private var failure: String?
    @State private var loading = false
    @State private var active = 0
    @State private var attempt = 0
    @FocusState private var focused: Bool

    /// The web's: 20 rows, and a search 150 ms after the typing pauses.
    static let shown = 20
    static let searchDelay: Duration = .milliseconds(150)

    enum Choice: Equatable, Identifiable {
        case tag(WorkTagValue)
        case create(String)

        var id: String {
            switch self {
            case let .tag(tag): return "tag:" + tag.id
            case let .create(name): return "create:" + name.lowercased()
            }
        }
    }

    private var word: String { typed.trimmingCharacters(in: .whitespaces) }

    /// The rows for `query`: never a chosen tag; without a query only the saved ones, or every tag while none is saved.
    static func choices(_ found: [WorkTagValue], chosen: [String], query: String) -> [Choice] {
        let noneSaved = found.allSatisfy { !$0.saved }
        let open = found.filter { tag in !chosen.contains { WorkTagValue.same($0, tag.name) } }
            .filter { !query.isEmpty || $0.saved || noneSaved }
        // Saved first, each part in the registry's order.
        let rows = (open.filter(\.saved) + open.filter { !$0.saved }).prefix(shown)
        let known = rows.contains { WorkTagValue.same($0.name, query) } || chosen.contains { WorkTagValue.same($0, query) }
        let create = !query.isEmpty && !known && !query.contains(",") ? [Choice.create(query)] : []
        return rows.map(Choice.tag) + create
    }

    /// Whether the rows on screen answer the word in the field.
    static func answers(_ foundFor: String?, word: String) -> Bool { foundFor == word }

    public var body: some View {
        let choices = Self.choices(found, chosen: tags, query: word)
        let current = min(active, max(choices.count - 1, 0))
        VStack(alignment: .leading, spacing: 8) {
            if !tags.isEmpty {
                WrapLayout(spacing: 6, lineSpacing: 6) {
                    ForEach(tags, id: \.self) { WorkTagChip(name: $0) { remove($0) } }
                }
            }
            TextField("Find or create a tag", text: $typed)
                .textFieldStyle(.roundedBorder)
                .focused($focused)
                .onSubmit {
                    // Read at the key press: the field can hold the closure of an older body.
                    guard Self.answers(foundFor, word: word) else { return }
                    let now = Self.choices(found, chosen: tags, query: word)
                    let chosen = min(active, max(now.count - 1, 0))
                    pick(now.indices.contains(chosen) ? now[chosen] : nil)
                }
                .onKeyPress(.upArrow, phases: [.down, .repeat]) { _ in step(-1, count: choices.count, from: current) }
                .onKeyPress(.downArrow, phases: [.down, .repeat]) { _ in step(1, count: choices.count, from: current) }
                .onKeyPress(.escape) {
                    if typed.isEmpty { close() } else { typed = "" }
                    return .handled
                }
                .accessibilityLabel("Find or create a tag")
                .accessibilityIdentifier("work.tags.find")
            if choices.isEmpty {
                Text(emptyText).font(.system(size: 11)).foregroundStyle(.secondary)
            } else {
                ScrollViewReader { proxy in
                    FittedScroll(maxHeight: 260) {
                        // At most 21 rows: a plain stack measures its whole height, so the area fits every row.
                        VStack(alignment: .leading, spacing: 1) {
                            ForEach(Array(choices.enumerated()), id: \.element.id) { index, choice in
                                row(choice, highlighted: index == current).id(choice.id)
                            }
                        }
                    }
                    .onChange(of: current) { _, index in
                        if choices.indices.contains(index) { proxy.scrollTo(choices[index].id) }
                    }
                }
            }
            if let failure {
                FailureInline(.unexpected(failure, outcome: "Could not read the tags", action: "Read the tags", area: "work"),
                              form: .compact, identifier: "work.tags.failure") { attempt += 1 }
            }
        }
        .padding(12)
        .frame(width: 300)
        .onAppear { focused = true }
        .onChange(of: typed) { active = 0 }
        .task(id: "\(attempt):\(word)") { await load() }
        .accessibilityIdentifier("work.tags.picker")
    }

    private var emptyText: String {
        if loading { return "Reading the tags…" }
        return word.isEmpty ? "No tag is saved yet. Type to create one." : "No tag matches."
    }

    private func row(_ choice: Choice, highlighted: Bool) -> some View {
        HStack(spacing: 8) {
            switch choice {
            case let .tag(tag):
                Image(systemName: tag.saved ? "tag.fill" : "tag").foregroundStyle(.secondary).frame(width: 14)
                    .accessibilityHidden(true)
                Text(verbatim: tag.name).lineLimit(1)
                Spacer(minLength: 6)
                Text(Self.counts(tag)).font(.system(size: 11).monospacedDigit()).foregroundStyle(.secondary)
            case let .create(name):
                Image(systemName: "plus").foregroundStyle(.secondary).frame(width: 14).accessibilityHidden(true)
                Text("Create “\(name)”").lineLimit(1)
                Spacer(minLength: 6)
            }
        }
        .font(.system(size: 12))
        .padding(.horizontal, 6).frame(minHeight: 24)
        .background(highlighted ? Color.accentColor.opacity(0.16) : Color.clear, in: RoundedRectangle(cornerRadius: 5))
        .contentShape(Rectangle())
        .rowButton { pick(choice) }
        .accessibilityLabel(Self.label(choice))
        .accessibilityAddTraits(highlighted ? .isSelected : [])
        .accessibilityIdentifier("work.tags.option.\(choice.id)")
    }

    static func counts(_ tag: WorkTagValue) -> String {
        tag.open == tag.usages ? Plural.count(tag.usages, "item") : "\(Plural.count(tag.usages, "item")), \(tag.open) open"
    }

    static func label(_ choice: Choice) -> String {
        switch choice {
        case let .tag(tag): return "\(tag.name), \(tag.saved ? "saved, " : "")\(counts(tag))"
        case let .create(name): return "Create the tag \(name)"
        }
    }

    private func step(_ delta: Int, count: Int, from current: Int) -> KeyPress.Result {
        guard count > 0 else { return .ignored }
        active = (current + delta + count) % count
        return .handled
    }

    private func pick(_ choice: Choice?) {
        switch choice {
        case let .tag(tag): add(tag.name)
        case let .create(name): add(name)
        case nil: if !word.isEmpty { add(word) }
        }
    }

    private func add(_ name: String) {
        let spelled = found.first { WorkTagValue.same($0.name, name) }?.name ?? name.trimmingCharacters(in: .whitespaces)
        if !spelled.isEmpty, !tags.contains(where: { WorkTagValue.same($0, spelled) }) { change(tags + [spelled]) }
        typed = ""
        active = 0
    }

    private func remove(_ name: String) { change(tags.filter { $0 != name }) }

    private func load() async {
        let query = word
        failure = nil
        loading = true
        defer { loading = false }
        do {
            if !query.isEmpty { try await Task.sleep(for: Self.searchDelay) }
            let rows = try await options(query)
            guard !Task.isCancelled else { return }
            found = rows
            foundFor = query
        } catch {
            guard !Task.isCancelled else { return }
            failure = error.localizedDescription
        }
    }
}

/// One tag as a chip; with `remove` it carries its own remove button.
struct WorkTagChip: View {
    let name: String
    var remove: ((String) -> Void)?

    var body: some View {
        HStack(spacing: 3) {
            Text(verbatim: name).lineLimit(1)
            if let remove {
                // lint-rules-ignore: short list (the tags of one item, a few chips)
                Button { remove(name) } label: { Image(systemName: "xmark").font(.system(size: 8, weight: .bold)) }
                    .buttonStyle(.genHoverPlain())
                    .frame(width: 14, height: 14)
                    .instantTooltip("Remove the tag \(name)")
                    .accessibilityLabel("Remove the tag \(name)")
                    .accessibilityIdentifier("work.tags.remove.\(name)")
            }
        }
        .font(.system(size: 11))
        .padding(.leading, 7).padding(.trailing, remove == nil ? 7 : 3)
        .frame(height: 20)
        .background(Capsule().fill(KitPalette.dim.opacity(0.14)))
        .overlay(Capsule().strokeBorder(KitPalette.dim.opacity(0.3)))
        .accessibilityElement(children: .contain)
    }
}

/// The tags a tag control shows while its edits are written. Every edit sends the whole list, so the writes run one
/// after another and the next edit is built on `shown`, not on the item that was read before them.
@MainActor
final class WorkTagWrites: ObservableObject {
    /// The list the control shows until the item is read again; nil shows the item's own tags.
    @Published private(set) var shown: [String]?
    /// The last list the store took since the item was read, and when.
    private var stored: [String]?
    private var storedAt: Date?
    private var newest = 0
    private var inFlight = 0
    private(set) var last: Task<Void, Never>?
    /// A read the list did not follow came in; the list goes back to the item's own tags when the lag ends.
    private var skippedRead = false
    private(set) var settling: Task<Void, Never>?
    /// `readLag`, shorter in a test.
    var lag = WorkTagWrites.readLag

    /// Shows `next` at once and writes it after the edit before it. A refused newest edit goes back to what the store has.
    func save(_ next: [String], write: @escaping @MainActor ([String]) async -> Bool) {
        newest += 1
        inFlight += 1
        shown = next
        // A read seen before this edit says nothing about it.
        settling?.cancel()
        skippedRead = false
        let turn = newest
        let before = last
        last = Task {
            await before?.value
            let ok = await write(next)
            inFlight -= 1
            if ok {
                stored = next
                storedAt = Date()
            } else if turn == newest {
                shown = stored
            }
            if inFlight == 0, skippedRead { settle(after: lag) }
        }
    }

    /// How long after a taken write a read without that list counts as an older copy of the item (a cached one).
    static let readLag: TimeInterval = 10

    /// The item's tags were read again (`own`, without the state's tags). While a write runs, the edit on screen stays,
    /// and shortly after it a read that lacks the taken list can be older than the write. Such a read is not lost: the
    /// list goes back to the item's own tags, the newest read, when the lag ends.
    func itemRead(_ own: [String]? = nil, now: Date = Date()) {
        guard inFlight == 0 else {
            if let own, let shown, Set(own) != Set(shown) { skippedRead = true }
            return
        }
        if let own, let stored, let storedAt, Set(own) != Set(stored) {
            let left = lag - now.timeIntervalSince(storedAt)
            if left > 0 {
                settle(after: left)
                return
            }
        }
        followItem()
    }

    private func settle(after seconds: TimeInterval) {
        settling?.cancel()
        settling = Task { [weak self] in
            try? await Task.sleep(for: .seconds(seconds))
            guard !Task.isCancelled, let self, self.inFlight == 0 else { return }
            self.followItem()
        }
    }

    private func followItem() {
        settling?.cancel()
        skippedRead = false
        shown = nil
        stored = nil
        storedAt = nil
    }
}

/// The tags of an item or a new item: the chips, and a button that opens the picker in a popover, as the web's
/// `TagField` does. Each change is one `change` call; the chips show it until `tags` follows.
public struct WorkTagField: View {
    let tags: [String]
    /// Tags only the store writes (the one a state gives): shown, never offered for removal, always kept.
    let derived: [String]
    let options: @MainActor (String) async throws -> [WorkTagValue]
    /// Writes the tags and says whether the store took them.
    let change: @MainActor ([String]) async -> Bool
    var disabled: Bool
    /// The key that opens the tags menu, shown on the button.
    var keyCap: String?
    /// The model's list for an existing item, shared with its tags menu; nil for a new item.
    private var shared: WorkTagWrites?
    @StateObject private var own = WorkTagWrites()

    public init(tags: [String], derived: [String] = [], disabled: Bool = false, keyCap: String? = nil,
                options: @escaping @MainActor (String) async throws -> [WorkTagValue],
                change: @escaping @MainActor ([String]) async -> Bool) {
        self.tags = tags
        self.derived = derived
        self.disabled = disabled
        self.keyCap = keyCap
        self.options = options
        self.change = change
    }

    /// The tags a state gives (`STATE_TAGS` in src/utils/work/model/vocab.ts).
    public static let stateTags: Set<String> = ["awaits-owner"]

    /// The field that builds its edits on `writes`, so it and the tags menu never drop each other's tag.
    func sharing(_ writes: WorkTagWrites) -> Self {
        var field = self
        field.shared = writes
        return field
    }

    public var body: some View {
        Chips(field: self, writes: shared ?? own)
    }

    private struct Chips: View {
        let field: WorkTagField
        @ObservedObject var writes: WorkTagWrites
        @State private var picking = false

        private var read: [String] { field.tags.filter { !field.derived.contains($0) } }

        var body: some View {
            let own = writes.shown ?? read
            let derived = field.derived, disabled = field.disabled, keyCap = field.keyCap, options = field.options
            return WrapLayout(spacing: 6, lineSpacing: 6) {
                ForEach(derived, id: \.self) { WorkTagChip(name: $0).instantTooltip("The store sets this tag from the state") }
                ForEach(own, id: \.self) { tag in
                    WorkTagChip(name: tag, remove: disabled ? nil : { name in save(own.filter { $0 != name }) })
                }
                Button { picking = true } label: {
                    HStack(spacing: 5) {
                        Label(own.isEmpty && derived.isEmpty ? "Add tags" : "Edit", systemImage: "tag")
                        if let keyCap { WorkKeyCap(keyCap) }
                    }
                    .font(.system(size: 11)).padding(.horizontal, 6).frame(minHeight: 20)
                }
                .buttonStyle(.genHoverPlain())
                .disabled(disabled)
                .instantTooltip("Choose tags from the registry or create one")
                .accessibilityIdentifier("work.tags.edit")
                .popover(isPresented: $picking, arrowEdge: .bottom) {
                    WorkTagPicker(tags: own, options: options, change: save) { picking = false }
                }
            }
            // The shared list can hold an edit from before this field appeared.
            .onAppear { writes.itemRead(read) }
            .onChange(of: field.tags) { _, tags in writes.itemRead(tags.filter { !field.derived.contains($0) }) }
            .accessibilityElement(children: .contain)
            .accessibilityLabel("Tags")
        }

        /// The chips show `next` while the write runs; a refused write gives the item's own tags back.
        private func save(_ next: [String]) {
            writes.save(next) { [change = field.change, derived = field.derived] in await change(derived + $0) }
        }
    }
}
