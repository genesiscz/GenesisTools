import SwiftUI

/// The first page of a new window: one field, and what comes out of it.
struct FirstStart: View {
    let shell: ShellModel
    let size: CGSize
    @Environment(\.clipsSkin) private var skin
    @State private var typed = ""
    @FocusState private var isTyping: Bool

    var body: some View {
        let _ = RenderProbe.hit("clips.firstStart")
        let wide = size.width >= 900
        ScrollView(.vertical) {
            VStack(alignment: .leading, spacing: 0) {
                HStack(alignment: .top, spacing: wide ? 50 : 24) {
                    Snip(size: wide ? 150 : 90, mood: .looks).padding(.top, 4)
                    VStack(alignment: .leading, spacing: 0) {
                        Text("Who shall we\nwatch tonight?").font(ClipsFont.page(wide ? 64 : 44)).lineSpacing(-4).foregroundStyle(skin(.text)).fixedSize().accessibilityAddTraits(.isHeader)
                        field.padding(.top, 34)
                        if let failed, typed == failed.source {
                            HStack(alignment: .firstTextBaseline, spacing: 9) {
                                Image(systemName: "exclamationmark.triangle.fill").font(.system(size: 13)).foregroundStyle(skin(.warning)).accessibilityHidden(true)
                                Text(verbatim: failed.message ?? "This did not work.").font(ClipsFont.label(15)).foregroundStyle(skin(.text)).fixedSize(horizontal: false, vertical: true)
                            }
                            .frame(maxWidth: 720, alignment: .leading)
                            .padding(.top, 16)
                        }
                        Text(verbatim: (shell.can(ClipsAPI.AddClip.name) ? "Or drop a video anywhere in this window. " : "") + "The app looks for his best moments. Nothing is posted without your click.").font(ClipsFont.read(14.5)).foregroundStyle(skin(.second)).frame(maxWidth: 720, alignment: .leading).padding(.top, 16)
                    }
                }
                PartTitle("This is what comes out").padding(.top, 76)
                FlowRow(gap: 34) {
                    example(.laugh, "The laugh", "He cannot stop, and the chat goes wild with him.")
                    example(.shout, "The shock", "Something in the game goes wrong, loudly.")
                    example(.said, "The line", "One sentence that you want to send to a friend.")
                }
                .padding(.top, 30)
            }
            .padding(.leading, wide ? 96 : 40)
            .padding(.trailing, 40)
            .padding(.top, wide ? 130 : 80)
            .padding(.bottom, 40)
            .frame(width: size.width, alignment: .leading)
        }
        .onAppear {
            if typed.isEmpty, let failed { typed = failed.source }
            isTyping = true
        }
    }

    /// What he typed the last time, when nothing came of it. It stands in the field again, with the reason under it.
    private var failed: ClipsPrepareRun? { shell.work.prepareRuns.first { $0.state == .failed } }

    private var field: some View {
        HStack(spacing: 12) {
            TextField("A streamer, or a link from Kick, Twitch or YouTube", text: $typed).textFieldStyle(.plain).font(.system(size: 19)).foregroundStyle(skin(.text)).focused($isTyping).onSubmit(go)
            Button("Go", action: go).buttonStyle(.clipsKey(.main, .large, fills: true)).frame(width: 84).disabled(typed.trimmingCharacters(in: .whitespaces).isEmpty)
        }
        .padding(.leading, 22)
        .padding(.trailing, 9)
        .frame(height: 68)
        .frame(maxWidth: 720)
        .background(skin(.field), in: RoundedRectangle(cornerRadius: 21, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 21, style: .continuous).strokeBorder(skin(.text), lineWidth: 3))
    }

    private func go() {
        let text = typed.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        // A link or a name: the service knows which of the two it is.
        shell.work.prepare(text)
    }

    /// No clip of his is there yet, so the card shows its colour and its sign, and never the face of somebody else.
    private func example(_ reason: ClipsReason, _ title: String, _ words: String) -> some View {
        HStack(spacing: 18) {
            RoundedRectangle(cornerRadius: 20, style: .continuous).fill(skin(reason)).frame(width: 132, height: 186)
                .overlay(alignment: .top) { ReasonSign(reason: reason, size: 104, tilt: SignDrawing.tilt(title)).offset(y: -18) }
                .overlay(alignment: .bottom) { VStack(spacing: 8) { ForEach([88.0, 60.0], id: \.self) { Capsule().fill(skin(.ink).opacity(0.22)).frame(width: $0, height: 10) } }.padding(.bottom, 26) }
            VStack(alignment: .leading, spacing: 6) {
                Text(verbatim: title).font(.system(size: 20, weight: .heavy, design: .rounded)).foregroundStyle(skin(.text))
                Text(verbatim: words).font(ClipsFont.read(14)).lineSpacing(3).foregroundStyle(skin(.second)).fixedSize(horizontal: false, vertical: true)
            }
            .frame(width: 170, alignment: .leading)
        }
        .padding(.top, 18)
        .accessibilityElement(children: .combine)
    }
}
