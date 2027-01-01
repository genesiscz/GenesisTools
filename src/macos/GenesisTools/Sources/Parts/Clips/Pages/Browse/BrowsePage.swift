import SwiftUI

/// The place "Browse": one field for a name or addresses, then the channel, its wall and what is chosen of it.
struct BrowsePage: View {
    let shell: ShellModel
    @Bindable var model: BrowseModel
    let size: CGSize
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.browsePage")
        if !model.isHere {
            PageFailed(failure: .newerService("Browse")) { Task { await model.read() } }
        } else {
            filled
        }
    }

    private var filled: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 14) {
                PageTitle("Browse")
                Spacer(minLength: 0)
                BrowseField(model: model)
            }
            .padding(.horizontal, ClipsMeasure.edge)
            .padding(.top, 26)
            content.frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            BrowseBar(model: model)
        }
        .frame(width: size.width, height: size.height, alignment: .topLeading)
        .browseLook(model)
    }

    @ViewBuilder private var content: some View {
        switch model.face {
        case .start: BrowseStart(shell: shell, model: model)
        case .found:
            if model.isFinding { PageWaits(title: "Looking on Twitch and Kick") } else { BrowseFoundList(model: model) }
        case .channel: BrowseChannel(model: model, width: size.width)
        case .addresses: BrowseAddresses(model: model)
        }
    }
}

/// The one field: a name, the address of a channel, of a clip or of a stream, or many addresses, one in a line.
private struct BrowseField: View {
    @Bindable var model: BrowseModel
    @FocusState private var isTyping: Bool
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.browseField")
        HStack(spacing: 8) {
            if model.face != .start {
                Button { model.home() } label: { Image(systemName: "chevron.left").font(.system(size: 13, weight: .bold)) }
                    .buttonStyle(.clipsKey())
                    .instantTooltip("Back to the start of Browse")
                    .accessibilityLabel("Back")
            }
            HStack(spacing: 9) {
                Image(systemName: "magnifyingglass").font(.system(size: 12, weight: .bold)).foregroundStyle(skin(.second)).accessibilityHidden(true)
                TextField("Name or address", text: $model.field, prompt: Text("A name, or addresses, one in a line"), axis: .vertical)
                    .textFieldStyle(.plain).font(ClipsFont.read(13.5)).foregroundStyle(skin(.text)).lineLimit(1...4).focused($isTyping)
                    // Return looks; ⌥ Return starts a new line, as in every field of the Mac.
                    .onSubmit { submit() }
                    .onExitCommand { isTyping = false }
                if model.isFinding { ProgressView().controlSize(.small) }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .frame(width: 340)
            .background(skin(.field), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            Button("Look", action: submit).buttonStyle(.clipsKey()).disabled(model.field.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
        .onAppear { if model.face == .start, model.field.isEmpty { isTyping = true } }
    }

    private func submit() {
        isTyping = false
        Task { await model.submit() }
    }
}
