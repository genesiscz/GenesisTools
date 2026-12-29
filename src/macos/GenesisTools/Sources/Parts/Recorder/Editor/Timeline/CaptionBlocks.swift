import SwiftUI

/// Captions are many short texts, one right after the other. Where they are too narrow to read, neighbours stand as one
/// block with their words in a row, and a closer look at the timeline takes them apart again.
enum CaptionBlocks {
    /// A block this wide has room for a few words.
    static let readable: CGFloat = 110
    /// Off: every caption stands on its own, however narrow it is.
    static let joinKey = "recorder.timeline.joinCaptions"
    /// The next caption belongs to the same words when it comes this soon.
    static let gapUs: Int64 = 700_000

    /// The texts that are captions: the ones with the times of their words, and one beside them that lost its times when
    /// somebody corrected it, which still has their look and their place.
    static func spoken(_ texts: [EditProject.TextNote]) -> Set<String> {
        let timed = texts.filter { $0.words != nil }, looks = Set(timed.map { "\($0.look ?? "") \($0.y)" })
        return Set(texts.filter { $0.words != nil || $0.look != nil && looks.contains("\($0.look ?? "") \($0.y)") }.map(\.id))
    }

    struct Placed: Equatable {
        let item: EffectItem
        /// Where it plays, in the time of the edit.
        let span: Range<Int64>
    }

    /// The captions of one row as blocks. The chosen one always stands alone, so that a hand can move it.
    static func joined(_ captions: [Placed], chosen: String?, defaults: UserDefaults = .standard, width: (Int64) -> CGFloat) -> [[Placed]] {
        guard defaults.flag(joinKey, true) else { return captions.map { [$0] } }
        let span = HubPerf.begin("recorder.captions.blocks", "\(captions.count) captions")
        defer { span.end() }
        var blocks: [[Placed]] = []
        for caption in captions.sorted(by: { ($0.span.lowerBound, $0.item.id) < ($1.span.lowerBound, $1.item.id) }) {
            guard let block = blocks.last, let first = block.first, let last = block.last, caption.item.id != chosen, last.item.id != chosen,
                  caption.span.lowerBound - last.span.upperBound < gapUs else {
                blocks.append([caption])
                continue
            }
            let isReadable = width(last.span.upperBound - first.span.lowerBound) >= readable
            // The last short one of a sentence goes with the block before it and does not stay as a crumb.
            let isCrumb = width(caption.span.upperBound - caption.span.lowerBound) < 40
            if isReadable, !isCrumb { blocks.append([caption]) } else { blocks[blocks.count - 1].append(caption) }
        }
        return blocks
    }

    static func words(_ block: [Placed]) -> String { block.map(\.item.label).joined(separator: " ").replacingOccurrences(of: "\n", with: " ") }
}

/// Several captions as one block. A click chooses the one under it.
struct CaptionsBlock: View {
    let model: EditorModel
    let captions: [CaptionBlocks.Placed]
    let scale: TimelineScale
    let height: CGFloat

    var body: some View {
        let _ = RenderProbe.hit("recorder.captionsBlock")
        if let first = captions.first, let last = captions.last {
            let from = first.span.lowerBound, words = CaptionBlocks.words(captions), width = max(8, scale.width(last.span.upperBound - from))
            LaneBlock(LaneBlock.Look(width: width, height: height, kind: .text, label: words, isSelected: false), can: [], actions: .init(tap: {}))
                .overlay {
                    Color.clear.contentShape(Rectangle()).onTapGesture { point in choose(at: from + scale.us(point.x + scale.inset)) }
                }
                .instantTooltip("\(Plural.count(captions.count, "caption")): \(words). Click one to change it")
                .accessibilityElement()
                .accessibilityLabel("\(Plural.count(captions.count, "caption")), \(words)")
                .accessibilityAddTraits(.isButton)
                .accessibilityIdentifier("recorder.captions.\(first.item.id)")
                .accessibilityAction { model.selectEffect(first.item) }
                .offset(x: scale.x(from))
        }
    }

    private func choose(at us: Int64) {
        guard let caption = captions.last(where: { $0.span.lowerBound <= us }) ?? captions.first else { return }
        model.selectEffect(caption.item)
    }
}
