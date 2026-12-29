import SwiftUI

/// The tools of a clip: the ones that only clips have, joined with the shared ones of the recording editor. A shared tool that
/// stands here too, such as the captions, is left out there, because in a clip its values go through the clips service.
@MainActor
enum ClipTools {
    static let own: [EditorToolID] = [.clip, .layout, .words, .captions, .text, .notes, .effects, .check]

    static func table(_ model: ClipsWindowModel, shared: [EditorTool]) -> ToolTable {
        ToolTable([tools(model, words: shared.first { $0.id == .words }), shared.filter { !own.contains($0.id) && $0.id != .export }.map { here($0, model) }])
    }

    /// The keys of this window for the shared tools.
    private static let keys: [EditorToolID: String] = [.cut: "X", .frame: "R", .zoom: "Z", .picture: "P", .mark: "M", .hide: "H", .sound: "V"]

    /// A shared tool as it stands in this window: with its key, and beside its page the stream that it works on.
    private static func here(_ tool: EditorTool, _ model: ClipsWindowModel) -> EditorTool {
        EditorTool(tool.id, owns: tool.owns, key: keys[tool.id], isShown: tool.isShown, badge: tool.badge, says: tool.says, glance: tool.glance,
                   list: { context in AnyView(SharedDesk(model: model, list: tool.list?(context))) },
                   page: { context in AnyView(tool.page(context).environment(\.toolExtras, [.cut, .transitions].contains(tool.id) ? InEveryShape.head(model, "A cut here changes the clip in every shape.") : [:])) })
    }

    /// The shared tools while no edit is open: the signs of the desk before stand still, or the rail would shrink and grow again
    /// with every clip. A page that a person opens meanwhile says that the clip is read, and it becomes the tool with the desk.
    static func waiting(_ model: ClipsWindowModel) -> [EditorTool] {
        let context = model.context
        return model.toolTable.tools.filter { !own.contains($0.id) }.map { tool in
            let isShown = tool.isShown(context)
            return EditorTool(tool.id, owns: tool.owns, isShown: { _ in isShown }, page: { _ in
                AnyView(ToolPage(tool.id) { EmptyView() } chosen: { ToolSection { Text("Reading the clip").font(ClipsFont.read()) } })
            })
        }
    }

    /// `words`: the page of the words of the recording editor, which a clip only adds to.
    private static func tools(_ model: ClipsWindowModel, words: EditorTool?) -> [EditorTool] {
        [
            EditorTool(.clip, key: "1", says: { _ in model.playsWords }, glance: { _ in AnyView(ClipGlance(model: model)) },
                       list: { _ in AnyView(ListOfClip { StreamDesk(model: model) }) }, page: { _ in AnyView(WholeClipPage(model: model)) }),
            EditorTool(.layout, owns: [ClipsKind.part, ClipsKind.scene], key: "F", says: { _ in model.layoutWords },
                       list: { _ in AnyView(ListOfClip { LayoutDesk(model: model) }) }, page: { _ in AnyView(LayoutToolPage(model: model)) }),
            EditorTool(.words, owns: [ClipsKind.word, ClipsKind.rude], key: "W", says: { _ in model.wordsWords },
                       list: { AnyView(WordsDesk(model: model, shared: words, context: $0)) }, page: { AnyView(WordsPage(model: model, shared: words, context: $0)) }),
            EditorTool(.captions, owns: ["caption"], key: "C", says: { _ in model.captionWords }, glance: { _ in AnyView(CaptionGlance(model: model)) },
                       list: { _ in AnyView(ListOfClip { CaptionLines(model: model) }) }, page: { _ in AnyView(CaptionsPage(model: model)) }),
            EditorTool(.text, owns: ["text"], key: "T", says: { _ in model.textWords },
                       list: { _ in AnyView(ListOfClip { TextDesk(model: model, isNotes: false) }) }, page: { _ in AnyView(TextPageOfClip(model: model)) }),
            EditorTool(.notes, owns: [ClipsKind.note], key: "N", says: { _ in model.noteWords },
                       list: { _ in AnyView(ListOfClip { TextDesk(model: model, isNotes: true) }) }, page: { _ in AnyView(NotesPage(model: model)) }),
            EditorTool(.effects, owns: [ClipsKind.effect], key: "E", says: { _ in model.effectWords },
                       list: { _ in AnyView(ListOfClip { EffectsDesk(model: model) }) }, page: { _ in AnyView(EffectsPage(model: model)) }),
            EditorTool(.check, key: "Q", badge: { _ in model.warned.isEmpty ? nil : String(model.warned.count) },
                       says: { _ in model.warned.isEmpty ? "Nothing to look at" : "\(Plural.count(model.warned.count, "thing")) to look at" },
                       list: { _ in AnyView(ListOfClip { PublishedDesk(model: model) }) }, page: { _ in AnyView(CheckPage(model: model)) }),
        ]
    }
}

// What each tool has in this clip, in a few words, for the list of all tools.
extension ClipsWindowModel {
    var context: ToolContext {
        ToolContext(editPath: clip.value?.shape?.edit ?? clip.value?.clip.movie ?? "", chosen: chosen, clock: player, choose: { [weak self] in self?.choose($0) }, open: { [weak self] in self?.tool = $0 })
    }

    var playsWords: String {
        guard let detail = clip.value else { return "" }
        let whole = detail.clip.durationSec, plays = playedSeconds ?? whole
        return plays < whole - 0.5 ? "\(ClipsTime.clock(plays)) of \(ClipsTime.clock(whole))" : "\(ClipsTime.clock(whole)) play"
    }

    var layoutWords: String {
        let names = scenes.map { ClipsWords.layout($0.layout) }.reduce(into: [String]()) { if $0.last != $1 { $0.append($1) } }
        switch names.count {
        case 0: return "Nobody looked for his camera yet"
        case 1: return names[0]
        case 2: return "\(names[0]), then \(names[1].lowercased())"
        default: return "\(names[0]), then \(names.count - 1) more"
        }
    }

    var wordsWords: String {
        let count = clip.value?.words?.count ?? 0
        return count == 0 ? "Nothing was written down yet" : Plural.count(count, "word")
    }

    var captionWords: String {
        guard let look, look.captions.value != "off" else { return "Off" }
        let lines = captionItems.count
        return [captionStyleTitle, lines > 0 ? Plural.count(lines, "line") : nil].compactMap { $0 }.joined(separator: ", ")
    }

    var textWords: String {
        let texts = textItems(notes: false).map(\.title), hook = clip.value?.hook != nil
        return texts.isEmpty ? hook ? "The hook" : "No text" : Plural.count(texts.count, "text")
    }

    var noteWords: String {
        let notes = textItems(notes: true)
        return notes.isEmpty ? "Who plays, or who clipped it" : notes.count == 1 ? notes[0].title : Plural.count(notes.count, "note")
    }

    var effectWords: String {
        let inside = blocks.count(where: isIn), open = blocks.count - inside
        if inside == 0, open == 0 { return "None yet" }
        return [inside > 0 ? "\(inside) in" : nil, open > 0 ? "\(Plural.count(open, "idea")) \(open == 1 ? "waits" : "wait")" : nil].compactMap { $0 }.joined(separator: ", ")
    }

    var captionItems: [ClipsItem] { items.filter { $0.kind == "caption" } }

    /// The texts of the clip in time order, without the signs that belong to an effect. A note is a text in the look of a note.
    func textItems(notes: Bool) -> [ClipsItem] {
        items.filter { item in
            guard item.kind == "text", (item.look.map(noteLooks.contains) ?? false) == notes else { return false }
            guard let owner = item.by.proposal, item.by.who == .effect else { return true }
            return clip.value?.proposals.first { $0.id == owner }?.effect == Self.hookEffect
        }
        .sorted { $0.fromSec < $1.fromSec }
    }
}
