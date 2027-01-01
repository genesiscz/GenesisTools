import SwiftUI

/// A pane with nothing to show: Snip, one sentence, and one button when there is a next step.
struct PaneMessage: View {
    let title: String
    var detail: String?
    var symbol: String?
    var isBusy = false
    var button: String?
    var action: () -> Void = {}
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.paneMessage")
        VStack(spacing: 0) {
            Snip(size: 38, mood: isBusy ? .works : symbol == nil ? .looks : .oops).padding(.bottom, 14)
            Text(verbatim: title).font(ClipsFont.part(17)).tracking(-0.3).foregroundStyle(skin(.text)).accessibilityAddTraits(.isHeader)
            if let detail, !detail.isEmpty {
                Text(verbatim: detail).font(ClipsFont.read(13.5)).lineSpacing(2).foregroundStyle(skin(.second)).fixedSize(horizontal: false, vertical: true).padding(.top, 6)
            }
            if let button { Button(action: action) { Text(verbatim: button).minimumScaleFactor(0.75) }.buttonStyle(.clipsKey(.main)).padding(.top, 14) }
        }
        .multilineTextAlignment(.center)
        .frame(maxWidth: 360)
        .padding(20)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

/// Asks for the address of a recording. An address on the clipboard stands in the field already.
struct AddressSheet: View {
    let finding: ClipsWindowModel.Finding?
    let find: (String) -> Void
    let close: () -> Void
    @State private var address = ""
    @Environment(\.clipsSkin) private var skin
    private var isBusy: Bool { finding != nil && finding?.failure == nil }

    private var url: URL? { Self.address(in: address) }

    static func address(in text: String) -> URL? {
        guard let url = URL(string: text.trimmingCharacters(in: .whitespacesAndNewlines)), ["http", "https"].contains(url.scheme), url.host != nil else { return nil }
        return url
    }

    /// The address of a recording on the clipboard.
    static func copied() -> String? {
        guard let copied = NSPasteboard.general.string(forType: .string), copied.count < 300, copied.hasPrefix("http"),
              ["twitch.tv", "kick.com", "youtube.com", "youtu.be"].contains(where: copied.contains) else { return nil }
        return copied
    }

    var body: some View {
        let _ = RenderProbe.hit("clips.addressSheet")
        ClipsSheet(title: "Which stream?", about: "The app reads the chat and the sound, and finds the best moments. A long stream takes some minutes.") {
            ClipsField(title: "Address", prompt: "https://www.twitch.tv/videos/…", text: $address, isDisabled: isBusy, submit: submit)
            // The address stays in the field, so a wrong letter is corrected and not typed again.
            if let failure = finding?.failure {
                HStack(alignment: .top, spacing: 10) {
                    Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(skin(.warning)).accessibilityHidden(true)
                    Text(verbatim: failure).font(ClipsFont.read(13.5)).lineSpacing(2).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                }
            }
        } keys: {
            if isBusy {
                Snip(size: 22, mood: .works)
                Text("Looking for it").font(ClipsFont.read(13.5)).foregroundStyle(skin(.second))
                Spacer(minLength: 0)
            }
            Button("Cancel", action: close).keyboardShortcut(.cancelAction)
            Button(finding?.failure == nil ? "Find the moments" : "Try again", action: submit).buttonStyle(.clipsKey(.main, .panel)).keyboardShortcut(.defaultAction).disabled(url == nil || isBusy)
        }
        .onAppear { if address.isEmpty { address = Self.copied() ?? "" } }
    }

    private func submit() {
        if let url { find(url.absoluteString) }
    }
}

/// A text field that grows with its lines. The rounded system style stays one line tall and hides the rest.
struct WrappingField: View {
    let title: String
    let prompt: String
    @Binding var text: String
    var font = ClipsFont.read(14)
    /// Return, or the field that lost its keys.
    var done: () -> Void = {}
    /// Set by a key: the field takes the keys and sets it back.
    var wanted: Binding<Bool> = .constant(false)
    @FocusState private var isTyping: Bool
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        TextField(title, text: $text, prompt: Text(verbatim: prompt), axis: .vertical)
            .labelsHidden()
            .textFieldStyle(.plain)
            .font(font).foregroundStyle(skin(.text))
            .focused($isTyping)
            .onSubmit {
                done()
                isTyping = false
            }
            .onExitCommand { isTyping = false }
            .onChange(of: wanted.wrappedValue) { _, isWanted in
                guard isWanted else { return }
                isTyping = true
                wanted.wrappedValue = false
            }
            .onChange(of: isTyping) { if !isTyping { done() } }
            .lineLimit(1...8)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .modifier(FieldFace(isTyping: isTyping))
            .contentShape(Rectangle())
            .onTapGesture { isTyping = true }
    }
}
