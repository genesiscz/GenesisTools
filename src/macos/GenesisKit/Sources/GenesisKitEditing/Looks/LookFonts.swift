import AppKit
import CoreText
import GenesisKit
import SwiftUI

/// A font family that the renderer has.
public struct LookFont: Identifiable, Equatable, Sendable {
    public struct Face: Equatable, Sendable, Decodable {
        public let weight: Int
        public let italic: Bool
        public let file: String
    }

    public let id: String
    public let title: String
    public let faces: [Face]

    /// The Mac's own font has no files here, and both this page and the renderer draw it in semibold.
    public var weights: [Int] { faces.isEmpty ? [600] : Set(faces.map(\.weight)).sorted() }
    /// It has upright and leaning letters, so a person can choose.
    var canLean: Bool { Set(faces.map(\.italic)).count == 2 }
}

/// The bundled fonts, so that a name can be written in its own letters. The list is the one that the renderer and the
/// engine read (src/utils/recording-editor/text-fonts/fonts.json).
@MainActor
public final class LookFonts {
    public nonisolated static let shared = LookFonts(folder: folder())

    /// In the order of the table, and last the Mac's own font.
    public nonisolated let list: [LookFont]
    private nonisolated let folder: URL?
    private var loaded: [String: CGFont] = [:]

    private struct Table: Decodable {
        struct Row: Decodable { let family: String, title: String, weight: Int, italic: Bool, file: String }
        let fonts: [Row]
    }

    nonisolated init(folder: URL?) {
        self.folder = folder
        let rows = PerfSpans.measure("kit.looks.fonts") {
            folder.flatMap { try? Data(contentsOf: $0.appendingPathComponent("fonts.json")) }.flatMap { try? JSONDecoder().decode(Table.self, from: $0) }?.fonts ?? []
        }
        var families: [LookFont] = []
        for row in rows {
            let face = LookFont.Face(weight: row.weight, italic: row.italic, file: row.file)
            if let at = families.firstIndex(where: { $0.id == row.family }) {
                families[at] = LookFont(id: row.family, title: row.title, faces: families[at].faces + [face])
            } else { families.append(LookFont(id: row.family, title: row.title, faces: [face])) }
        }
        list = families + [LookFont(id: "system", title: "System", faces: [])]
    }

    /// Contents/Resources/text-fonts of the app, else the checkout that this binary was built from.
    private nonisolated static func folder() -> URL? {
        var places = [Bundle.main.resourceURL?.appendingPathComponent("text-fonts")]
        if let asked = ProcessInfo.processInfo.environment["GENESIS_TEXT_FONTS_DIR"] { places.insert(URL(fileURLWithPath: asked), at: 0) }
        var up = URL(fileURLWithPath: #filePath)
        while up.path.count > 1, up.lastPathComponent != "src" { up.deleteLastPathComponent() }
        places.append(up.appendingPathComponent("utils/recording-editor/text-fonts"))
        return places.compactMap { $0 }.first { FileManager.default.fileExists(atPath: $0.appendingPathComponent("fonts.json").path) }
    }

    public nonisolated subscript(id: String) -> LookFont? { list.first { $0.id == id } }

    /// The letters of a family in a size, in the face that is nearest to what a look asks.
    public func font(_ id: String, size: CGFloat, weight: Int = 800, italic: Bool = false) -> Font {
        let far = { (face: LookFont.Face) in abs(face.weight - weight) + (face.italic == italic ? 0 : 2000) }
        guard let face = self[id]?.faces.min(by: { far($0) < far($1) }), let font = load(face.file) else { return .system(size: size, weight: .semibold) }
        return Font(CTFontCreateWithGraphicsFont(font, size, nil, nil))
    }

    private func load(_ file: String) -> CGFont? {
        if let known = loaded[file] { return known }
        guard let url = folder?.appendingPathComponent(file), let data = CGDataProvider(url: url as CFURL), let font = CGFont(data) else { return nil }
        loaded[file] = font
        return font
    }
}

/// The font of the letters: its name in its own letters, and a list of all of them.
struct LookFontKey: View {
    let title: String
    let chosen: String
    /// The letters of a row can also be the ones of the whole text.
    var isOptional = false
    let width: CGFloat
    let pick: (String?) -> Void
    @State private var isOpen = false

    var body: some View {
        let _ = RenderProbe.hit("kit.lookFontKey")
        let font = LookFonts.shared[chosen]
        Button { isOpen.toggle() } label: {
            HStack(spacing: 6) {
                LookFittedName(text: font?.title ?? chosen, font: { LookFonts.shared.font(chosen, size: $0) }, sizes: [14, 12.5, 11, 9.5, 8]).frame(height: 28).clipped()
                Spacer(minLength: 0)
                LookChevron()
            }
        }
        .buttonStyle(LookPillStyle())
        // It gives way in a small window, and takes its whole width before the gap beside it grows.
        .frame(minWidth: 58, idealWidth: width, maxWidth: width).layoutPriority(1)
        .popover(isPresented: $isOpen, arrowEdge: .bottom) {
            LookFontList(chosen: chosen, isOptional: isOptional) { id in
                isOpen = false
                pick(id)
            }
        }
        .accessibilityLabel(title)
        .accessibilityValue(font?.title ?? chosen)
        .instantTooltip(title)
    }
}

/// Every font in its own letters. Typing finds one, the arrows go through them, and Return takes it.
struct LookFontList: View {
    let chosen: String
    let isOptional: Bool
    let pick: (String?) -> Void
    @State private var find = ""
    @State private var pointed: String?
    @FocusState private var types: Bool

    /// The mark of the row "As the letters". No font has an empty id.
    nonisolated static let inherited = ""

    /// The rows that the arrows and Return go through, in the order in which they stand.
    nonisolated static func ids(_ found: [String], isOptional: Bool, isFinding: Bool) -> [String] {
        isOptional && !isFinding ? [inherited] + found : found
    }

    /// The row that is `by` rows from the pointed one; it stops at both ends.
    nonisolated static func step(from pointed: String?, by: Int, in ids: [String]) -> String? {
        let at = pointed.flatMap { ids.firstIndex(of: $0) } ?? -1
        return ids.isEmpty ? pointed : ids[min(ids.count - 1, max(0, at + by))]
    }

    private var found: [LookFont] { find.isEmpty ? LookFonts.shared.list : LookFonts.shared.list.filter { $0.title.localizedCaseInsensitiveContains(find) } }

    var body: some View {
        let _ = RenderProbe.hit("kit.lookFontList")
        VStack(spacing: 0) {
            TextField("Find a font", text: $find)
                .textFieldStyle(.plain).font(.system(size: 13)).focused($types).padding(.horizontal, 14).frame(height: 38)
                .onSubmit { if let id = pointed ?? found.first?.id { pick(id == Self.inherited ? nil : id) } }
                .onKeyPress(keys: [.upArrow, .downArrow], phases: [.down, .repeat]) { press in
                    step(press.key == .downArrow ? 1 : -1)
                    return .handled
                }
            Divider()
            ScrollViewReader { place in
                ScrollView {
                    LazyVStack(spacing: 1) {
                        if isOptional, find.isEmpty { row("As the letters", id: nil, font: .system(size: 14, weight: .medium)).id(Self.inherited) }
                        ForEach(found) { font in row(font.title, id: font.id, font: LookFonts.shared.font(font.id, size: 17)).id(font.id) }
                        if found.isEmpty { Text("No font with this name").font(.system(size: 12.5)).foregroundStyle(.secondary).padding(.vertical, 18) }
                    }
                    .padding(6)
                }
                .onAppear {
                    (types, pointed) = (true, chosen)
                    place.scrollTo(chosen, anchor: .center)
                }
                .onChange(of: pointed) { if let pointed { place.scrollTo(pointed) } }
            }
        }
        .frame(width: 264, height: 380)
        .onChange(of: find) { pointed = found.first?.id }
    }

    private func row(_ title: String, id: String?, font: Font) -> some View {
        Button { pick(id) } label: {
            HStack {
                Text(verbatim: title).font(font).lineLimit(1)
                Spacer(minLength: 6)
                if id == chosen { Image(systemName: "checkmark").font(.system(size: 11, weight: .bold)) }
            }
            .padding(.horizontal, 10).frame(height: 32)
            .background((id ?? Self.inherited) == pointed ? Color.primary.opacity(0.1) : .clear, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(.genHoverRow())
        .accessibilityLabel(title)
        .accessibilityAddTraits(id == chosen ? .isSelected : [])
    }

    private func step(_ by: Int) {
        pointed = Self.step(from: pointed, by: by, in: Self.ids(found.map(\.id), isOptional: isOptional, isFinding: !find.isEmpty))
    }
}
