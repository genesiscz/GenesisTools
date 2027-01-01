import GenesisKit
import SwiftUI

/// One value on a page: its name at the left, its controls at the right.
public struct ToolLine<Controls: View>: View {
    let title: String
    let controls: Controls
    @Environment(\.editorSkin) private var skin

    public init(_ title: String, @ViewBuilder controls: () -> Controls) {
        self.title = title
        self.controls = controls()
    }

    public var body: some View {
        let _ = RenderProbe.hit("kit.toolLine")
        HStack(spacing: 6) {
            Text(verbatim: title).font(.system(size: 12.5, weight: .medium)).foregroundStyle(skin.colors.dim).lineLimit(1).minimumScaleFactor(0.8)
            Spacer(minLength: 4)
            controls
        }
        .frame(minHeight: 29)
    }
}

/// Numbers in boxes beside each other: the name and the number that can be typed over. A row that is no number is left out.
public struct ToolNumbers: View {
    let rows: [InspectorRow]
    let columns: Int

    public init(_ rows: [InspectorRow], columns: Int = 3) {
        self.rows = rows
        self.columns = columns
    }

    public var body: some View {
        let _ = RenderProbe.hit("kit.toolNumbers")
        LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 6), count: columns), spacing: 3) {
            ForEach(rows) { row in if case .number(let number) = row.control { ToolNumberBox(row: row, number: number, room: columns > 3 ? 34 : 50) } }
        }
    }
}

private struct ToolNumberBox: View {
    let row: InspectorRow
    let number: InspectorRow.Number
    /// Four boxes beside each other have room for four digits and a letter.
    let room: CGFloat
    @Environment(\.editorSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("kit.toolNumberBox")
        if let help = row.help { box.instantTooltip(help) } else { box }
    }

    private var box: some View {
        HStack(spacing: room < 50 ? 1 : 4) {
            Text(verbatim: row.title).font(.system(size: 12)).foregroundStyle(skin.colors.dim).lineLimit(1).minimumScaleFactor(0.85).layoutPriority(1)
            Spacer(minLength: 0)
            InspectorNumberField(row.title, number, width: room).fontWeight(.bold).fontDesign(.rounded).foregroundStyle(skin.colors.text)
                .accessibilityLabel(row.spoken ?? row.title)
                .accessibilityIdentifier(row.id)
        }
        .padding(.horizontal, room < 50 ? 7 : 9)
        .frame(height: 28)
        .background(skin.colors.well, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
        .disabled(row.isOff)
        .opacity(row.isOff ? 0.45 : 1)
    }
}
