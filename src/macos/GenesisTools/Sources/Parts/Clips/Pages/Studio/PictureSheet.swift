import GenesisKit
import SwiftUI

/// A picture for one shot: from the free archives, or an own one with its licence.
struct PictureSheet: View {
    let model: StudioModel
    @Bindable var finder: PictureFinder
    @Environment(\.clipsSkin) private var skin
    @FocusState private var isTyping: Bool

    var body: some View {
        let _ = RenderProbe.hit("clips.pictureSheet")
        VStack(alignment: .leading, spacing: 0) {
            PageTitle("Find a picture", size: 26)
            Text(verbatim: finder.say).font(ClipsFont.read(14)).foregroundStyle(skin(.second)).lineLimit(2).padding(.top, 6)
            HStack(spacing: 10) {
                Picker("Where from", selection: $finder.place) { ForEach(PictureFinder.Place.allCases) { Text($0.rawValue).tag($0) } }
                    .pickerStyle(.segmented).labelsHidden().fixedSize()
                Spacer(minLength: 0)
                if finder.shots.count > 1 {
                    Picker("Which picture of the sentence", selection: $finder.shot) {
                        ForEach(Array(finder.shots.enumerated()), id: \.element) { index, shot in Text("Picture \(index + 1)").tag(shot) }
                    }
                    .fixedSize()
                }
            }
            .padding(.top, 16)
            Group {
                if finder.place == .archives { archives } else { own }
            }
            .padding(.top, 14)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            if let failure = finder.failure {
                FailureInline(failure.report("Take the picture"), form: .compact, identifier: "clips-picture-failure").padding(.bottom, 8)
            }
            HStack(spacing: 10) {
                if finder.isTaking { Text("Taking the picture").font(ClipsFont.read(13)).foregroundStyle(skin(.second)) }
                Spacer(minLength: 0)
                Button("Close") { model.sheet = nil }.buttonStyle(.clipsKey(.plain, .panel)).keyboardShortcut(.cancelAction)
                if finder.place == .own {
                    Button("Take it") { if let picture = finder.own { model.take(picture, from: finder) } }
                        .buttonStyle(.clipsKey(.main, .panel)).keyboardShortcut(.defaultAction).disabled(finder.own == nil || finder.isTaking)
                }
            }
            .padding(.top, 10)
        }
        .padding(26)
        .frame(width: 640, height: 600)
        .background(skin(.window))
        .foregroundStyle(skin(.text))
    }

    private var archives: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 10) {
                TextField("What should the picture show?", text: $finder.words)
                    .textFieldStyle(.plain).font(ClipsFont.read(14.5)).focused($isTyping)
                    .modifier(TypedField(isTyping: isTyping))
                    .onSubmit { finder.search() }
                Button(finder.state == .searching ? "Searching" : "Search") { finder.search() }.buttonStyle(.clipsKey(.main)).disabled(!finder.canSearch).fixedSize()
            }
            results
        }
        .onAppear { isTyping = true }
    }

    @ViewBuilder private var results: some View {
        switch finder.state {
        case .start: note("Pictures from Openverse and NASA. Only licences that this kind of video takes come.")
        case .searching: note("Asking the archives. This takes a few seconds.")
        case .failed(let failure):
            FailureInline(failure.report("Search for pictures"), form: .compact, identifier: "clips-search-failure") { finder.search() }
        case .found(let answer):
            ForEach(answer.failed, id: \.self) { Text(verbatim: $0).font(ClipsFont.read(12.5)).foregroundStyle(skin(.warning)) }
            if answer.pictures.isEmpty {
                note(answer.leftOut > 0 ? "Nothing with a licence that this kind of video takes. \(left(answer.leftOut))" : "No picture for these words. Try other ones.")
            } else {
                ScrollView(.vertical) {
                    LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 12, alignment: .top), count: 3), spacing: 14) {
                        ForEach(answer.pictures) { picture in PictureCell(model: model, finder: finder, picture: picture) }
                    }
                    .padding(2)
                }
                if answer.leftOut > 0 { note(left(answer.leftOut)) }
            }
        }
    }

    private func left(_ count: Int) -> String { "\(Plural.count(count, "picture")) left out for \(count == 1 ? "its" : "their") licence." }
    private func note(_ words: String) -> some View { Text(verbatim: words).font(ClipsFont.read(13)).foregroundStyle(skin(.second)).fixedSize(horizontal: false, vertical: true) }

    private var own: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 10) {
                field("A file of this Mac, or the address of a picture", $finder.from)
                Button("Choose a file") { finder.chooseFile() }.buttonStyle(.clipsKey()).fixedSize()
            }
            field("What it shows", $finder.title)
            HStack(spacing: 10) {
                Picker("Licence", selection: $finder.licence) {
                    ForEach(model.licences, id: \.self) { Text(PictureFinder.licenceName($0)).tag($0) }
                }
                .fixedSize()
                field(finder.licence == "cc-by" ? "Who made it (the licence asks for it)" : "Who made it", $finder.author)
            }
            field(finder.licence == "own" ? "How it was made (you may leave it out)" : "The page where the licence stands", $finder.page)
            note("You say which licence it has. A post names the picture and its author when the licence asks for it.")
        }
    }

    private func field(_ hint: String, _ text: Binding<String>) -> some View {
        TextField(hint, text: text).textFieldStyle(.plain).font(ClipsFont.read(13.5)).modifier(TypedField(isTyping: false))
    }
}

private struct PictureCell: View {
    let model: StudioModel
    let finder: PictureFinder
    let picture: ClipsAPI.StudioSearch.Picture
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.pictureCell")
        VStack(alignment: .leading, spacing: 5) {
            // Over an empty place: a wide picture that fills its height would make the whole column wider than the sheet.
            Color.clear.frame(height: 110).frame(maxWidth: .infinity)
                .overlay { SmallPicture(address: picture.thumbnail).allowsHitTesting(false) }
                .clipShape(RoundedRectangle(cornerRadius: 11, style: .continuous))
            Text(verbatim: picture.title).font(ClipsFont.strong(12.5)).lineLimit(2, reservesSpace: true)
            Text(verbatim: "\(PictureFinder.licenceName(picture.licence)), \(picture.archive)\(picture.author.map { $0 == picture.archive ? "" : ", \($0)" } ?? "")")
                .font(ClipsFont.read(11.5)).foregroundStyle(skin(.second)).lineLimit(1).truncationMode(.middle)
            HStack(spacing: 6) {
                Button("Take it") {
                    model.take(.init(from: picture.from, title: picture.title, author: picture.author, archive: picture.archive, page: picture.page, licence: picture.licence, licenceText: picture.licenceText), from: finder)
                }
                .buttonStyle(.clipsKey()).fixedSize().disabled(finder.isTaking).accessibilityLabel("Take \(picture.title)")
                Button { ClipsPage.open(URL(string: picture.page)) } label: { Image(systemName: "arrow.up.right") }
                    .buttonStyle(.clipsKey(.quiet)).fixedSize().instantTooltip("Open its page").accessibilityLabel("Open the page of \(picture.title)")
            }
        }
    }
}

/// A small picture from an archive, or from a file. It says when it could not be loaded.
struct SmallPicture: View {
    let address: String
    var isMoving = false
    @Environment(\.clipsSkin) private var skin
    @State private var local: CGImage?

    var body: some View {
        let _ = RenderProbe.hit("clips.smallPicture")
        Group {
            if address.hasPrefix("http"), let url = URL(string: address) {
                AsyncImage(url: url) { phase in
                    switch phase {
                    case .success(let image): image.resizable().aspectRatio(contentMode: .fill)
                    case .failure: missing
                    default: Rectangle().fill(skin(.field))
                    }
                }
            } else if let local {
                Image(decorative: local, scale: 1).resizable().aspectRatio(contentMode: .fill)
            } else {
                Rectangle().fill(skin(.field))
            }
        }
        .task(id: address) {
            guard !address.hasPrefix("http"), case .ready(let picture) = await MediaThumbnailCache.shared.thumbnail(path: address, maxPixels: 360, kind: isMoving ? .video : .image) else { return }
            local = picture.image
        }
        .accessibilityHidden(true)
    }

    private var missing: some View {
        Rectangle().fill(skin(.field)).overlay { Image(systemName: "photo.badge.exclamationmark").foregroundStyle(skin(.second)) }
    }
}

/// The sheet of the open video that is up now.
struct StudioSheetView: View {
    let model: StudioModel
    let sheet: StudioModel.Sheet
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        Group {
            switch sheet {
            case .find(let finder): PictureSheet(model: model, finder: finder)
            case .make(let order): MakeSheet(model: model, order: order)
            case .takes(let scene): TakesSheet(model: model, scene: scene)
            case .kind(let draft): KindSheet(model: model, draft: draft)
            }
        }
        .environment(\.clipsSkin, skin)
    }
}
