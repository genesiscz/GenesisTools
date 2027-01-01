import SwiftUI

/// A question over the window, in the letters and with the keys of the pages: what is asked, the answer, and two keys.
struct ClipsSheet<Content: View, Keys: View>: View {
    let title: String
    /// One or two sentences under the question.
    var about: String?
    var width: CGFloat = 480
    @ViewBuilder let content: Content
    @ViewBuilder let keys: Keys
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.clipsSheet")
        VStack(alignment: .leading, spacing: 0) {
            PageTitle(title, size: 26)
            if let about { Text(verbatim: about).font(ClipsFont.read(14)).lineSpacing(3).foregroundStyle(skin(.second)).fixedSize(horizontal: false, vertical: true).padding(.top, 10) }
            VStack(alignment: .leading, spacing: 14) { content }.padding(.top, 20)
            HStack(spacing: 10) {
                Spacer(minLength: 0)
                keys
            }
            .buttonStyle(.clipsKey(.plain, .panel))
            .padding(.top, 24)
        }
        .foregroundStyle(skin(.text))
        .padding(26)
        .frame(width: width)
        .background(skin(.window))
    }
}

/// One line to type in, as large as a finger. The frame shows where the letters go.
struct ClipsField: View {
    let title: String
    let prompt: String
    @Binding var text: String
    var isDisabled = false
    let submit: () -> Void
    @FocusState private var isTyping: Bool
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        TextField(title, text: $text, prompt: Text(verbatim: prompt)).labelsHidden().textFieldStyle(.plain).font(ClipsFont.read(15)).foregroundStyle(skin(.text))
            .focused($isTyping)
            .disabled(isDisabled)
            .padding(.horizontal, 14).frame(height: 44)
            .modifier(FieldFace(isTyping: isTyping))
            .contentShape(Rectangle())
            .onTapGesture { isTyping = true }
            .onSubmit(submit)
            .onAppear { isTyping = true }
    }
}
