import SwiftUI

/// Where the clips go: the name of the account and its sites. The addresses of its pages follow from the name.
struct NewAccountForm: View {
    let model: ClipsWindowModel
    /// The page around it has the question in large letters already.
    let hasHead: Bool
    /// Gets the id of the new account.
    let done: (String) -> Void
    @State private var name = ""
    @State private var sites: Set<String>
    @State private var failure: String?
    @State private var isBusy = false
    @Environment(\.clipsSkin) private var skin

    init(model: ClipsWindowModel, site: String = "tiktok", hasHead: Bool = true, done: @escaping (String) -> Void = { _ in }) {
        self.model = model
        self.hasHead = hasHead
        self.done = done
        _sites = State(initialValue: [site])
    }

    private static let known = ["tiktok", "instagram", "youtube", "x", "facebook"]
    private var handle: String { Self.handle(name) }

    /// "@My Clips" as "my-clips": what stands in the address of a page.
    static func handle(_ name: String) -> String {
        String(name.lowercased().map { $0.isLetter && $0.isASCII || $0.isNumber || "._-".contains($0) ? $0 : "-" }).trimmingCharacters(in: CharacterSet(charactersIn: "-@"))
    }

    static func page(_ site: String, _ handle: String) -> String {
        switch site {
        case "tiktok": "https://www.tiktok.com/@\(handle)"
        case "youtube": "https://www.youtube.com/@\(handle)"
        case "instagram": "https://www.instagram.com/\(handle)/"
        case "x": "https://x.com/\(handle)"
        default: "https://www.facebook.com/\(handle)"
        }
    }

    var body: some View {
        let _ = RenderProbe.hit("clips.newAccountForm")
        VStack(alignment: .leading, spacing: 14) {
            if hasHead {
                VStack(alignment: .leading, spacing: 3) {
                    Text("Choose where it goes").font(ClipsFont.part(20)).foregroundStyle(skin(.text)).accessibilityAddTraits(.isHeader)
                    Text("Each site has its own rules, and the check reads them.").font(ClipsFont.read()).foregroundStyle(skin(.second))
                }
            }
            FlowRow {
                ForEach(Self.known, id: \.self) { site in
                    let isOn = sites.contains(site)
                    Button { if isOn { sites.remove(site) } else { sites.insert(site) } } label: {
                        HStack(spacing: 7) {
                            SiteSign(platform: site, size: 20)
                            Text(verbatim: SiteSign.name(site)).fixedSize()
                        }
                    }
                    .buttonStyle(.clipsKey(isOn ? .main : .quiet))
                    .accessibilityAddTraits(isOn ? .isSelected : [])
                }
            }
            HStack(spacing: 10) {
                TextField("Name of the account", text: $name, prompt: Text(verbatim: "my-clips"))
                    .textFieldStyle(.plain).font(ClipsFont.name(15)).foregroundStyle(skin(.text))
                    .padding(.horizontal, 14).frame(width: 260, height: 38)
                    .background(skin(.field), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .onSubmit(save)
                Button("Add it", action: save).buttonStyle(.clipsKey(.main)).disabled(handle.isEmpty || sites.isEmpty || isBusy)
            }
            Text(verbatim: failure ?? (handle.isEmpty ? "The name as it stands on the site, without @" : Self.known.filter(sites.contains).map { Self.page($0, handle).replacingOccurrences(of: "https://", with: "") }.joined(separator: ", ")))
                .font(ClipsFont.read()).foregroundStyle(failure == nil ? skin(.second) : skin(.shout)).fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: 640, alignment: .leading)
    }

    private func save() {
        guard !handle.isEmpty, !sites.isEmpty, !isBusy else { return }
        HubMainBusy.measure("clips.account.add")
        isBusy = true
        failure = nil
        let accounts = Self.known.filter(sites.contains).map { ClipsAPI.AddChannel.Page(platform: $0, url: Self.page($0, handle)) }
        Task {
            defer { isBusy = false }
            do {
                done(try await model.addAccount(name.trimmingCharacters(in: .whitespaces), accounts))
            } catch {
                failure = ClipsService.failure(error, of: "channel.add").sentence
            }
        }
    }
}

/// The name of the first account, when Connect was pressed on the page of a post. The sign-in comes after it.
struct NewAccountSheet: View {
    let model: ClipsWindowModel
    let post: PublishModel
    let site: String

    var body: some View {
        let _ = RenderProbe.hit("clips.newAccountSheet")
        VStack(alignment: .leading, spacing: 18) {
            NewAccountForm(model: model, site: site) { id in post.join(model.overview.value?.channels ?? [], as: id) }
            HStack {
                Spacer()
                Button("Cancel") { post.wantsAccount = nil }.keyboardShortcut(.cancelAction).buttonStyle(.clipsKey())
            }
        }
        .padding(24)
        .frame(width: 640)
    }
}

extension ClipsWindowModel {
    /// Makes an account that clips can go to and answers its id.
    func addAccount(_ name: String, _ accounts: [ClipsAPI.AddChannel.Page]) async throws -> String {
        let span = HubPerf.begin("clips.account.add", awaits: true)
        defer { span.end() }
        let made = try await backend.call(ClipsAPI.AddChannel.self, .init(name: name, accounts: accounts)).channel
        await loadOverview()
        checkChannel = made.id
        return made.id
    }
}

extension ClipsAPI {
    enum AddChannel: ClipsMethod {
        struct Page: Encodable { let platform: String; let url: String }
        static let name = "channel.add"
        struct Params: Encodable { let name: String; let accounts: [Page] }
        struct Result: Decodable { let channel: ClipsChannel }
    }
}
