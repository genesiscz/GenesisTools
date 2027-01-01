/// The tools of one editor, joined from what the parts of the app give and put into the order of `ToolNames`.
@MainActor
public struct ToolTable {
    public let tools: [EditorTool]
    /// What is wrong with the lists: two tools with one id, a kind of element with two owners, a tool without a name. A test
    /// of each joined table asks that it is empty; in a window the first tool of an id counts.
    public let problems: [String]

    public init(_ parts: [[EditorTool]]) {
        var ids: Set<EditorToolID> = [], owners: [String: EditorToolID] = [:], kept: [EditorTool] = [], problems: [String] = []
        for tool in parts.joined() {
            guard ids.insert(tool.id).inserted else {
                problems.append("two tools have the id \(tool.id.rawValue)")
                continue
            }
            if ToolNames.place(tool.id) == nil { problems.append("\(tool.id.rawValue) has no name in ToolNames") }
            for kind in tool.owns.sorted() {
                if let first = owners[kind] { problems.append("\(first.rawValue) and \(tool.id.rawValue) both own \(kind)") } else { owners[kind] = tool.id }
            }
            kept.append(tool)
        }
        tools = kept.enumerated().sorted { a, b in
            let (first, second) = (ToolNames.place(a.element.id) ?? .max, ToolNames.place(b.element.id) ?? .max)
            return first == second ? a.offset < b.offset : first < second
        }.map(\.element)
        self.problems = problems
    }

    /// The tools with a sign. One whose key stands in the head of the window is not among them.
    public func shown(_ context: ToolContext) -> [EditorTool] { tools.filter { $0.name.group != .head && $0.isShown(context) } }

    public func tool(owning kind: String) -> EditorTool? { tools.first { $0.owns.contains(kind) } }

    public subscript(_ id: EditorToolID) -> EditorTool? { tools.first { $0.id == id } }
}
