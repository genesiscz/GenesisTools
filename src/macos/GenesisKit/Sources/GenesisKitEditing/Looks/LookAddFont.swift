import CoreText
import GenesisKit
import SwiftUI
import UniformTypeIdentifiers

/// The way of an editor to the own fonts of its service: the library calls it, and `sentence` says a refusal in its words.
@MainActor
public struct LookFontDoor {
    let library: LookLibrary
    let sentence: (Error) -> String

    public init(_ library: LookLibrary, sentence: @escaping (Error) -> String) { (self.library, self.sentence) = (library, sentence) }

    /// What the service said about a file that it took, or why it took none.
    func add(path: String, licence: String, title: String) async -> (warnings: [String], refusal: String?) {
        guard let warnings = await library.addFont(path: path, licence: licence, title: title) else {
            return ([], library.problem.map(sentence) ?? "The font was not added.")
        }
        return (warnings, nil)
    }
}

extension View {
    /// The list of fonts under a key, with "Add a font…" and "Remove this font" when the editor has a door to them.
    func lookFontList(isOpen: Binding<Bool>, door: LookFontDoor?, chosen: String, isOptional: Bool, pick: @escaping (String?) -> Void) -> some View {
        modifier(LookFontListHost(isOpen: isOpen, door: door, chosen: chosen, isOptional: isOptional, pick: pick))
    }
}

private struct LookFontListHost: ViewModifier {
    @Binding var isOpen: Bool
    let door: LookFontDoor?
    let chosen: String
    let isOptional: Bool
    let pick: (String?) -> Void
    @State private var isAdding = false

    func body(content: Content) -> some View {
        content
            .popover(isPresented: $isOpen, arrowEdge: .bottom) {
                LookFontList(chosen: chosen, isOptional: isOptional, add: door.map { _ in { (isOpen, isAdding) = (false, true) } },
                             remove: door.map { door in { await door.library.removeFont($0) } }, pick: { id in
                                 isOpen = false
                                 pick(id)
                             })
            }
            .sheet(isPresented: $isAdding) {
                if let door { LookAddFontSheet(door: door) { isAdding = false } }
            }
    }
}

/// A file, what he may do with it in his own words, and its name in its own letters.
struct LookAddFontSheet: View {
    let door: LookFontDoor
    let close: () -> Void
    @State private var file: URL?
    @State private var name = ""
    @State private var licence = ""
    @State private var preview: Font?
    @State private var said: String?
    @State private var isAdded = false
    @State private var isBusy = false
    @State private var isChoosing = false

    init(door: LookFontDoor, file: URL? = nil, licence: String = "", close: @escaping () -> Void) {
        (self.door, self.close) = (door, close)
        let chosen = file.map(Self.read)
        _file = State(initialValue: file)
        _licence = State(initialValue: licence)
        _name = State(initialValue: chosen?.name ?? "")
        _preview = State(initialValue: chosen?.font)
    }

    private var canAdd: Bool { file != nil && !licence.trimmingCharacters(in: .whitespaces).isEmpty && !isBusy }

    var body: some View {
        let _ = RenderProbe.hit("kit.lookAddFont")
        VStack(alignment: .leading, spacing: 12) {
            Text("Add a font").font(.system(size: 15, weight: .bold))
            HStack(spacing: 8) {
                Button("Choose a file…") { isChoosing = true }
                Text(verbatim: file?.lastPathComponent ?? "A .ttf file").font(.system(size: 12)).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
            }
            field("Name", text: $name, prompt: "As the file says")
            Text(verbatim: name.isEmpty ? "Příliš žluťoučký kůň" : "\(name): příliš žluťoučký kůň")
                .font(preview ?? .system(size: 24)).lineLimit(1).minimumScaleFactor(0.4)
                .frame(maxWidth: .infinity, minHeight: 44)
                .background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                .opacity(file == nil ? 0.35 : 1)
                .accessibilityLabel("Preview of the font")
            field("Your licence", text: $licence, prompt: "I bought it, OFL, …")
            Text("A font that you bought is your own duty: check that its licence lets you use it in your videos.")
                .font(.system(size: 11.5)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            if let said { Text(verbatim: said).font(.system(size: 12, weight: .medium)).foregroundStyle(isAdded ? Color.secondary : .red).fixedSize(horizontal: false, vertical: true) }
            HStack {
                Spacer()
                if isAdded {
                    Button("Done", action: close).keyboardShortcut(.defaultAction)
                } else {
                    Button("Cancel", action: close).keyboardShortcut(.cancelAction)
                    Button(isBusy ? "Adding…" : "Add") { add() }.keyboardShortcut(.defaultAction).disabled(!canAdd)
                }
            }
        }
        .padding(18)
        .frame(width: 360)
        .fileImporter(isPresented: $isChoosing, allowedContentTypes: [.font]) { result in
            if case .success(let url) = result { choose(url) }
        }
    }

    private func field(_ title: String, text: Binding<String>, prompt: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(verbatim: title).font(.system(size: 12, weight: .semibold))
            TextField(prompt, text: text).textFieldStyle(.roundedBorder).labelsHidden().accessibilityLabel(title)
        }
    }

    private static func read(_ url: URL) -> (name: String, font: Font?) {
        let described = (CTFontManagerCreateFontDescriptorsFromURL(url as CFURL) as? [CTFontDescriptor])?.first
        let family = described.flatMap { CTFontDescriptorCopyAttribute($0, kCTFontFamilyNameAttribute) as? String }
        let font = CGDataProvider(url: url as CFURL).flatMap(CGFont.init).map { Font(CTFontCreateWithGraphicsFont($0, 24, nil, nil)) }
        return (family ?? url.deletingPathExtension().lastPathComponent, font)
    }

    private func choose(_ url: URL) {
        let chosen = Self.read(url)
        (file, name, preview, said, isAdded) = (url, chosen.name, chosen.font, nil, false)
    }

    private func add() {
        guard let file else { return }
        isBusy = true
        Task {
            let answer = await door.add(path: file.path, licence: licence, title: name)
            isBusy = false
            if let refusal = answer.refusal {
                said = refusal
            } else if answer.warnings.isEmpty {
                close()
            } else {
                (said, isAdded) = (answer.warnings.joined(separator: " "), true)
            }
        }
    }
}
