import GenesisKit
import GenesisKitEditing
import SwiftUI

/// A page with nothing chosen: what a click above does at this second, and everything that the clip has of this tool.
struct NothingChosen: View {
    let model: ClipsWindowModel
    let tool: EditorToolID
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.nothingChosen")
        ToolSection {
            Text(verbatim: says).font(ClipsFont.read()).lineSpacing(1.5).foregroundStyle(skin(.second)).monospacedDigit().fixedSize(horizontal: false, vertical: true)
        }
        ToolItems(tool, title: "In this clip", items: items, context: model.context)
    }

    private var says: String {
        let at = ClipsTime.clock(model.restSecond)
        return switch tool {
        case .notes: "A click on a style puts a note at \(at), for four seconds."
        case .effects: "A click on a picture tries the effect at \(at)."
        default: "A click on a style writes a text at \(at)."
        }
    }

    private var items: [ToolItem] {
        if tool == .effects {
            return model.blocks.filter { model.isIn($0) && $0.apart != true }.map { row(ItemRef(kind: ClipsKind.effect, id: $0.id), model.title(ofEffect: $0.effect), $0.atSec, $0.toSec) }
        }
        return model.textItems(notes: tool == .notes).map { row(model.ref(of: $0), $0.title, $0.fromSec, $0.toSec) }
    }

    private func row(_ ref: ItemRef, _ title: String, _ from: Double, _ to: Double) -> ToolItem { ToolItem(ref, title: title, time: ClipsTime.clock(from), note: ClipsWindowModel.seconds(to - from)) }
}

extension ClipsWindowModel {
    /// A tool opens with what stands on the picture now, so that its page has the values of something at once.
    func chooseHere() {
        guard chosen == nil, selectedAbsent == nil, !wantsHook, !player.isPlaying else { return }
        let second = player.second
        switch tool {
        case .text?, .notes?:
            if let here = textItems(notes: tool == .notes).first(where: { $0.holds(second) }) { choose(text: here) }
        case .effects?:
            if let here = blocks.first(where: { isIn($0) && $0.apart != true && $0.atSec <= second && second < $0.toSec }) { selectedProposal = here.id }
        default: return
        }
    }
}
