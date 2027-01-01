import GenesisKit
import GenesisKitEditing
import SwiftUI

// The look of one element for others: of this clip, and of the same kind in other clips. Every clip can take it back by itself.
extension ClipsWindowModel {
    /// What an element is for a person. The look of a hook goes to the hooks of other clips, and of a note to notes.
    func word(for item: ClipsItem) -> String {
        switch item.kind {
        case "layer": "picture"
        case "shape": "mark"
        case "redaction": "hidden part"
        case "text": isHook(item) ? "hook" : ref(of: item).kind == ClipsKind.note ? "note" : "text"
        default: item.kind
        }
    }

    /// The others of this clip that can take it. Inside one clip the hook is a text like the others.
    func alike(_ item: ClipsItem) -> [ClipsItem] {
        let kind = ref(of: item).kind
        return items.filter { $0.id != item.id && $0.by.who != .effect && ref(of: $0).kind == kind }
    }

    /// The other clips, the ones of the same streamer first and the newest of them on top. Another streamer is named.
    private var otherClips: [CopyLookPanel.Row] {
        guard let overview = overview.value, let now = clip.value?.clip.id else { return [] }
        let streamer = overview.clips.first { $0.id == now }?.streamer
        let order = { (row: ClipsOverview.ClipRow) in (row.streamer == streamer ? 1 : 0, row.createdAt) }
        return overview.clips.filter { $0.id != now }.sorted { order($0) > order($1) }.map { .init($0.id, $0.title, note: $0.streamer == streamer ? nil : $0.streamer.map(streamerName)) }
    }

    /// The same clips with what each has of the kind of this element. One that has none cannot be ticked, and one that is no
    /// clip (a video of clips) is not listed. Until the service answered, nothing can be ticked.
    func lookRows(for item: ClipsItem) -> [CopyLookPanel.Row] {
        guard let id = clipID, let counts = lookTakers["\(id)/\(item.id)"] else { return otherClips.map { .init($0.id, $0.title, note: $0.note, takes: false) } }
        let word = word(for: item)
        return otherClips.compactMap { row in
            guard let count = counts[row.id] else { return nil }
            let has = count == 0 ? "no \(word)" : Plural.count(count, word)
            return .init(row.id, row.title, note: [row.note, has].compactMap { $0 }.joined(separator: ", "), takes: count > 0)
        }
    }

    func readTakers(of item: ClipsItem) {
        guard let id = clipID else { return }
        Task { [weak self, backend] in
            do {
                let answer = try await backend.call(ClipsAPI.LookTakers.self, .init(clipId: id, from: item.id))
                self?.lookTakers["\(id)/\(item.id)"] = Dictionary(answer.clips.map { ($0.clipId, $0.count) }, uniquingKeysWith: { first, _ in first })
            } catch {
                self?.fail(error, "Copy its look")
            }
        }
    }

    func copyPanel(for item: ClipsItem, close: @escaping () -> Void) -> CopyLookPanel {
        let word = word(for: item)
        return CopyLookPanel(word, among: word == "hook" ? "text" : word, here: alike(item).map { .init($0.id, $0.title, note: ClipsTime.clock($0.fromSec)) }, clips: lookRows(for: item), read: { [weak self] in self?.readTakers(of: item) }) { [weak self] here, clips in
            close()
            self?.copyLook(of: item, to: here, clips: clips)
        }
    }

    func copyLook(of item: ClipsItem, to here: Set<String>, clips: Set<String> = []) {
        if !here.isEmpty {
            let ids = alike(item).map(\.id).filter(here.contains)
            change("Look of \(item.title) for \(ids.count == 1 ? "One More" : "\(ids.count) More")") { [weak self, backend] id in
                let answer = try await backend.call(ClipsAPI.CopyLook.self, .init(clipId: id, from: item.id, to: .items(ids))).edit
                if let items = answer.items { self?.took(items, of: id) }
                return answer
            }
        }
        guard !clips.isEmpty, let id = clipID else { return }
        let before = changing, ids = otherClips.map(\.id).filter(clips.contains), word = word(for: item)
        // It takes a second for each clip, so what was asked for stands there until the answer takes its place.
        notice = Notice(text: "Copying the look to \(Plural.count(ids.count, "clip"))…", stays: true)
        changing = Task { [weak self, backend] in
            await before?.value
            // The look that a hand holds is in the file first.
            await self?.desk?.saved()
            do {
                let copied = try await backend.call(ClipsAPI.CopyLook.self, .init(clipId: id, from: item.id, to: .clips(ids))).copied ?? []
                self?.notice = Self.says(copied, word: word)
            } catch {
                self?.fail(error, "Look of \(item.title)")
            }
        }
    }

    /// "3 clips have the look now, and each can take it back. 1 did not: This clip has no hook."
    static func says(_ copied: [ClipsAPI.CopyLook.Copied], word: String) -> Notice {
        let took = copied.filter { $0.why == nil }.count, left = copied.compactMap(\.why), why = Set(left)
        let not = left.isEmpty ? nil : "\(took == 0 ? Plural.count(left.count, "clip") : "\(left.count)") did not take it\(why.count == 1 ? ": \(why.first ?? "")" : ".")"
        let did = took == 0 ? nil : "The \(word) of \(Plural.count(took, "clip")) looks like this one now. Undo in \(took == 1 ? "that clip" : "each clip") takes it back."
        return Notice(text: [did, not].compactMap { $0 }.joined(separator: " "), isError: took == 0, stays: !left.isEmpty)
    }

    /// A key was dragged on the timeline.
    func moveKey(of id: String, from: Double, to: Double) {
        guard let item = item(id), abs(from - to) > 0.001 else { return }
        set(item, ["moveKey": .fields(["at": .number(from), "to": .number(to)])], named: "Key Change")
    }
}

/// The key on the page of a text that opens the panel.
struct ElementCopy: View {
    let model: ClipsWindowModel
    let item: ClipsItem

    var body: some View { CopyLookKey(model.word(for: item), count: model.alike(item).count, clips: true) { model.copyPanel(for: item, close: $0) } }
}
