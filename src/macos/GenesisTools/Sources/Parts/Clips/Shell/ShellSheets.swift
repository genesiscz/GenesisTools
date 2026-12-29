import SwiftUI

/// The questions that stand over any page: an address, what to prepare, a pair.
struct ShellSheets: ViewModifier {
    @Bindable var model: ClipsWindowModel

    func body(content: Content) -> some View {
        let _ = RenderProbe.hit("clips.shellSheets")
        content
            .sheet(isPresented: $model.asksForAddress) { AddressSheet(finding: model.finding, find: model.find) { model.stopFinding() } }
            .sheet(isPresented: $model.asksToPrepare) { PrepareSheet(model: model) { model.asksToPrepare = false } }
            .sheet(isPresented: $model.asksForPair) { PairSheet(model: model) { model.asksForPair = false } }
    }
}

extension ClipsWindowModel.Notice.Link {
    var title: String {
        switch self {
        case .undo: "Undo"
        case .clip: "Open the clip"
        case .reveal: "Show the file"
        case .look: "Look at it"
        case .goOn: "Go on"
        case .writeOver: "Write over it"
        }
    }
}

extension ShellModel {
    /// A clip opens on the page of this window, and everything else goes the way of the editor.
    func follow(_ link: ClipsWindowModel.Notice.Link) {
        work.notice = nil
        switch link {
        case .clip(let id), .look(let id): open(clip: id)
        case .undo: undo()
        case .reveal, .goOn, .writeOver: work.follow(link)
        }
    }
}
