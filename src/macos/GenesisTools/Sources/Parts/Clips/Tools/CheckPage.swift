import SwiftUI

/// Before the post: what the app would look at, and whether the clip keeps the rules of the streamer's programme.
struct CheckPage: View {
    let model: ClipsWindowModel
    @State private var caption = ""
    @Environment(\.clipsSkin) private var skin

    private var channels: [ClipsChannel] { model.overview.value?.channels ?? [] }

    var body: some View {
        let _ = RenderProbe.hit("clips.checkPage")
        ToolPage(.check, says: model.toLookAt == 0 ? "Nothing to look at" : Plural.count(model.toLookAt, "warning")) {
            if channels.isEmpty {
                Text("An account says whose rules count. Make one beside the clip.").font(ClipsFont.strong(13)).foregroundStyle(skin(.ink)).fixedSize(horizontal: false, vertical: true)
            } else {
                HStack(spacing: 8) {
                    Text(verbatim: "Rules for \(channels.first { $0.id == model.checkChannel }?.name ?? "your account")").font(ClipsFont.strong(13)).foregroundStyle(skin(.ink)).lineLimit(2).minimumScaleFactor(0.8).fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 4)
                    if channels.count > 1 {
                        MenuButton(style: .clipsKey(.paper), items: { channels.map { one in .action(one.name, checked: one.id == model.checkChannel) { model.checkChannel = one.id } } }) { KeyLabel(title: "Other", symbol: "chevron.down") }.accessibilityLabel("Another account")
                    }
                    Button("Check it") { model.runCheck(caption: caption.isEmpty ? nil : caption) }.buttonStyle(.clipsKey(.paper))
                }
            }
        } chosen: {
            // What can get the channel punished stands first, before every warning and rule.
            if let danger = model.clip.value?.danger {
                if danger.isRed {
                    DangerLine(danger: danger, play: { model.show($0) }, take: { model.takeWayOut($0, at: $1) })
                } else if !model.warned.contains(where: { $0.effect == "music-warning" }) {
                    // The quiet line about a song stands on a picture in a dark box. Here it is a line of the page, and
                    // only where the warning about the music does not say it already.
                    Text(verbatim: danger.say).font(ClipsFont.read(13)).lineSpacing(1.5).foregroundStyle(skin(.second)).fixedSize(horizontal: false, vertical: true)
                }
            }
            ForEach(model.lost) { loss in
                ToolSection("\(loss.name) is gone") {
                    Text("Its file was moved or deleted, so nothing of it is seen in the clip.").font(ClipsFont.read(13)).lineSpacing(1.5).foregroundStyle(skin(.second)).fixedSize(horizontal: false, vertical: true)
                    Button("Choose it again") { model.choose(loss.ref) }.buttonStyle(.clipsKey()).instantTooltip("Opens it in the tool Picture").padding(.top, 4)
                }
            }
            ForEach(model.warned) { warning in
                ToolSection(model.title(ofEffect: warning.effect)) {
                    Text(verbatim: warning.reason).font(ClipsFont.read(13)).lineSpacing(1.5).foregroundStyle(skin(.second)).fixedSize(horizontal: false, vertical: true)
                    HStack(spacing: 8) {
                        Button("Show \(ClipsTime.clock(warning.atSec))") { model.show(warning.seenAtSec ?? warning.atSec) }.buttonStyle(.clipsKey())
                        Button("I know") { model.decide(proposal: warning.id, accept: false) }.buttonStyle(.clipsKey(.quiet)).instantTooltip("It goes from here")
                    }
                    .padding(.top, 4)
                }
            }
            if !channels.isEmpty {
                ToolSection("The rules") {
                    WrappingField(title: "Caption", prompt: "The text under the clip, when you have one", text: $caption)
                    CheckResult(model: model, caption: $caption).padding(.top, 6)
                }
            }
        }
        .onAppear {
            if model.checkChannel == nil { model.checkChannel = ownChannel ?? channels.first?.id }
            model.desk?.lookForFiles()
        }
    }

    /// The streamer's own channel comes before the mixed ones: a programme may ask for it.
    private var ownChannel: String? { channels.first { $0.scope.slug != nil && $0.scope.slug == model.clip.value?.clip.streamer }?.id }
}
