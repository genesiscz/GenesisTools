---
name: gt:azure-devops
description: Azure DevOps work items, queries, dashboards, sprints, wiki pages, comments, history, parent chains, and Test Plans (plans, suites, test cases with steps, test points and outcomes). Use for "get workitem", "fetch task", "show query", "analyze task", "show the test plan", "add a test case", or any Azure DevOps URL, including `_testPlans` links. For time logging (Timely sync, Clarity fill), invoke the `/gt:timelog` command instead.
---

# Azure DevOps Work Item Tool

Fetch, manage, and analyze Azure DevOps work items using `tools azure-devops`.

> **Time logging:** If the user wants to log time, sync Timely, or fill Clarity timesheets, stop here and invoke the `/gt:timelog` command. This skill only covers raw work-item operations.

## First-Time Setup

Once per machine, then once per project:

```bash
az extension add --name azure-devops
az login --allow-no-subscriptions --use-device-code    # if Conditional Access blocks it: az login --scope 499b84ac-1321-427f-aa17-267ca6975798/.default --allow-no-subscriptions
tools azure-devops configure "https://dev.azure.com/MyOrg/MyProject/_workitems"
```

`configure` takes any Azure DevOps URL of the project and writes `.claude/azure/config.json`. The tool finds that file from the current directory up to three parent levels. To use a config file from any folder, pass `--config <path>` (a global option, valid before or after the subcommand) or set `AZURE_DEVOPS_CONFIG=<path>`. The order is `--config`, then `AZURE_DEVOPS_CONFIG`, then the search. An explicit path that is not a readable file stops the command with an error; it never falls back to the search. With an explicit config, the `tasks/` and `wiki/` folders live next to that file instead of in the working directory, and `configure` writes to that path. A missing login or config stops the command with a message that names the missing step. Add `-v` for debug logging. `tools azure-devops --readme` prints the full README.

## CLI Reference

```bash
tools azure-devops workitem <id|ids>             # Fetch work item(s) (alias: wi; --full = no truncation)
tools azure-devops query <id|url|name>           # Fetch query results (supports name matching)
tools azure-devops query <id> --tree             # Hierarchy plus the query's own columns
tools azure-devops query <id> --tree -f json     # Same tree as one JSON document
tools azure-devops query <id> --download-workitems  # Download all to files
tools azure-devops ancestors <id>                # Parent chain up to the root (--depth <n>, --format table|json)
tools azure-devops tree <id>                     # Parents, children and related items (--force, --format table|json)
tools azure-devops dashboard <id|url>            # Get dashboard queries
tools azure-devops iterations                    # List the project's sprints (alias: sprints)
tools azure-devops sprint [nameOrPath]           # Work items of one sprint (default: current)
tools azure-devops list                          # List cached items (alias: ls)
tools azure-devops wiki list                     # The project's wikis
tools azure-devops wiki pages [path] --depth 2   # Page tree under a path
tools azure-devops wiki get <url|id|path>        # Page details + markdown (--images, --no-content, --wiki, --project, -o, -f json); any project: from the URL or --project
tools azure-devops wiki search "<text>"          # Full-text search over wiki pages
tools azure-devops wiki history <page>           # Commits that changed a page
tools azure-devops wiki diff <page> [from] [to]  # What an edit changed (default: the last one)
tools azure-devops comment list <id>             # Comments, newest first (alias: ls; --format json)
tools azure-devops comment add <id> --file x.md  # Post markdown (--text, --file - for stdin, --html)
tools azure-devops comment edit <id> <commentId> --file x.md   # Replace a comment's text
tools azure-devops comment delete <id> <commentId> --yes   # --yes is required without a terminal (alias: rm)
tools azure-devops workitem-create               # Create work item (alias: create)
tools azure-devops workitem-update <id>          # Read multilineFieldsFormat; with --field, patch in one request (alias: update)
tools azure-devops timelog configure             # Interactive: setup API key, user, allowed types
tools azure-devops timelog types                 # List available time types
tools azure-devops timelog list -w <id>          # List time logs for work item (--day <date>, --from/--to, --user @me)
tools azure-devops timelog add -w <id> -h <hrs>  # Log time entry (with precheck; --date <date>, default today)
tools azure-devops timelog delete <timeLogId> --yes   # Delete an entry and roll back effort
tools azure-devops timelog export-month --month <n>   # One month of time logs with a summary
tools azure-devops timelog prepare-import add    # Stage entries for review before import
tools azure-devops timelog prepare-import list   # Review staged entries
tools azure-devops timelog prepare-import remove # Remove staged entry
tools azure-devops timelog prepare-import clear  # Clear all staged entries
tools azure-devops timelog import <file>         # Bulk import time logs (with precheck)
```

### Options

| Option | Description |
|--------|-------------|
| `--format ai\|md\|json` | Output format (default: ai) |
| `--tree` | Print the saved query as a tree, including every column it shows |
| `--force` | Bypass cache |
| `--full` | `workitem`: print the full description and comments, no truncation |
| `--changes-from <date>` | `query`: show changes from this date (ISO format) |
| `--changes-to <date>` | `query`: show changes up to this date (ISO format) |
| `--state <states>` | Filter by state (comma-separated) |
| `--severity <sev>` | Filter by severity (comma-separated) |
| `--download-workitems` | Download all items from query |
| `--category <name>` | Save to tasks/<category>/ |
| `--task-folders` | Save in tasks/<id>/ subfolder |
| `--attachments-from <datetime>` | Download attachments created after this date |
| `--attachments-to <datetime>` | Download attachments created before this date (default: now) |
| `--attachments-prefix <prefix>` | Only attachments starting with this name |
| `--attachments-suffix <suffix>` | Only attachments ending with this (e.g. .har) |
| `--output-dir <path>` | Custom directory for downloaded attachments |
| `--images` | Download inline images from description/comments |
| `-v, --verbose` | Debug logging (before or after the subcommand) |
| `--readme` | Print the tool's README and exit |

### Wiki pages

Read an ADO wiki page (an analysis document, a spec linked from a work item) with `wiki get`, never
with a hand-built `az` token and `curl`. It takes the URL exactly as a work item links it.

```bash
tools azure-devops wiki get "<wiki page URL>"            # details table + markdown
tools azure-devops wiki get <id> --images -o page.md     # also download the screenshots
tools azure-devops wiki diff <id>                        # what the last edit changed
tools azure-devops wiki search "<feature id or words>"   # find the page first
```

Before trusting an analysis you read earlier, check the details table's **Last change** row, or run
`wiki history`: a page edited after you read it may have changed the requirement.

### Work item comments

Post, edit and delete comments with `comment`, never with a hand-built `az` token and `curl`. The
text goes as markdown. Keep the draft in a file, post it with `comment add <id> --file draft.md`,
and apply corrections with `comment edit <id> <commentId> --file draft.md`, so the thread keeps one
comment instead of a trail of reposts. `comment delete` needs `--yes` when no terminal can ask.

### Test plans

Read and change the Test Plans hub with `testplan`, never with a hand-built `az` token and `curl`.
Commands operating on an existing plan or suite take a plan id or a pasted Test Plans URL
(`_testPlans/define?planId=…&suiteId=…`); suite commands take `<plan> <suite>` or one URL with both ids.
`list`, `search`, `case show` and `create` do not require a plan. Reads print markdown (`-f json`
for data). Pass `--save` to write a snapshot under `.claude/azure/testplans/`.

```bash
tools azure-devops testplan list --active --owner alice        # plans: id, name, state, owner, iteration, dates
tools azure-devops testplan show <plan|url>                     # plan details + the suite tree with test case counts
tools azure-devops testplan search "checkout" --kind suite,case # plans, suites, test cases by name or id (--plan narrows suites)
tools azure-devops testplan suite show <plan> <suite>           # type, parent, child suites, test cases with points
tools azure-devops testplan points <plan> <suite>               # the Execute tab: outcome, tester, configuration
tools azure-devops testplan case show <id|url>                  # fields, numbered steps + expected, shared steps, parameters, suites
```

Writes print the request they would send and send nothing until `--confirm`:

```bash
tools azure-devops testplan create --name "Release 5" --start 2026-11-10 --end 2026-11-20 --confirm
tools azure-devops testplan update <plan> --state Inactive --confirm
tools azure-devops testplan suite create <plan> --name "Cart" --parent <suite> --confirm   # static by default
tools azure-devops testplan suite update <plan> <suite> --name "Basket" --parent <suite> --confirm  # rename, move
tools azure-devops testplan suite add <plan> <suite> --cases 101,102 --confirm   # existing test cases
tools azure-devops testplan suite remove <plan> <suite> --cases 101 --confirm    # the work items stay
tools azure-devops testplan case create --title "Pay by card" --steps steps.md --plan <plan> --suite <suite> --confirm
tools azure-devops testplan case update <id> --steps steps.md --rev 4 --confirm
tools azure-devops testplan outcome <plan> <suite> --cases 101 --outcome passed --confirm   # or --points; 'active' resets
```

In a numbered list, prefix an action line with `\` when it starts with `Expected:` or
`Shared steps #` and is literal text. `case show` escapes these markers automatically.
Steps are a numbered markdown list (the same form `case show` prints) or JSON
(`[{"action":"…","expected":"…"},{"sharedStepsId":123}]`):

```md
1. Open the sign-in page
   Expected: The form shows a user name field
2. Shared steps #12345
3. Press **Sign in**
```

Know before you delete: `testplan delete` and `suite delete` keep the plan or suite 14 days in the
recycle bin; `case delete` deletes the test case for good, with its points and results. The counts
in `show` come from the preview `testplan/Count` route, then the 5.0 `test` area route; the line
"no test case counts" means neither answered.

### Sprint backlog

`sprint` reproduces the ADO Backlog tab from the CLI, so a board screenshot is no longer needed.

```bash
tools azure-devops iterations                                  # sprints + which one contains today
tools azure-devops sprint --mine --totals                      # current sprint, my items, effort sums
tools azure-devops sprint "Sprint 17" --mine --order    # one sprint, Backlog stack-rank order
tools azure-devops sprint --mine -f json                        # machine-readable rows
```

Columns: `ID | Type | Title | State | AssignedTo | CompletedWork | RemainingWork`, plus `Order` with `--order` and `ChangedDate` in `md` / `json`.

| Option | Description |
|--------|-------------|
| `--team <name>` | Optional. Narrows the iteration list to one team's subscriptions. Also valid before the subcommand. |
| `--mine` | Only items assigned to me (WIQL `@Me`) |
| `--assigned-to <name>` | Only items assigned to this display name or unique name |
| `--totals` | Task-only CompletedWork / RemainingWork sums |
| `--order` | Sort by Backlog stack rank and show the Order column |

Rules that matter when reading the output:

- **Task** rows carry spendable effort. **User Story** and **Feature** rows are context only. **Bug** and **Incident** rows need their children checked first.
- `--totals` sums Tasks only, so a User Story and its child Task are never counted twice.
- The iteration argument resolves as exact path, then exact name, then case-insensitive substring. An ambiguous substring exits 1 and lists every candidate. Omit it for the sprint containing today.

**Never use `@CurrentIteration`.** The macro needs a team context and fails with `VS402612: The macro '@CurrentIteration' is not supported without a team context`. `sprint` resolves the iteration itself and sends an explicit `[System.IterationPath] = '<path>'` predicate instead. A saved query whose stored WIQL calls `@currentIteration` against a team that no longer exists returns `VS402612` from the CLI both project-scoped and team-scoped. Do not retry it.

**Never scan the local work item cache instead.** `.claude/azure/tasks/**` accumulates every work item ever fetched and its `RemainingWork` is never zeroed, so filtering it produces sprints full of items closed months earlier.

**No team is required.** Iterations are project-level classification nodes; a team only subscribes to a subset of them, and `System.IterationPath` never contains a team. With no team, `iterations` and `sprint` read `wit/classificationnodes/iterations` and get every dated iteration in the project. `--team` narrows that list to one team's subscriptions and never changes which work items come back. Both commands print which source they used, and `-f json` carries it as a `source` field.

Optional team setup, once per project:

```bash
tools azure-devops configure \
  "https://dev.azure.com/MyOrg/MyProject/_backlogs/backlog/Payments%20Team/Stories"
```

The board URL carries the team, and `configure` stores it as `team` in `.claude/azure/config.json`. You can also pass `--team "<Your Team>"` per run.

### Parent chain and neighbourhood

`ancestors` climbs from a work item to the root. `tree` shows one work item's neighbourhood: the parent chain, every child and every related item.

```bash
tools azure-devops ancestors 12345                  # Parent chain up to the root, no cap by default
tools azure-devops ancestors 12345 --depth 2        # Only the two nearest ancestors
tools azure-devops tree 12345 --format json         # Parents, children and related items as JSON
tools azure-devops tree 12345 --force               # Refetch instead of reading the cache
```

Both take `--format table|json` (default: table), not `ai|md|json`.

### Output Paths

- **Tasks**: `.claude/azure/tasks/` → `<id>-<Slug-Title>.md`
- With `--category react19`: `.claude/azure/tasks/react19/<id>-<Slug>.md`
- With `--task-folders`: `.claude/azure/tasks/<id>/<id>-<Slug>.md`

### Attachment Output Paths

Attachments are downloaded when any `--attachments-*` filter flag is provided. Without filters, attachments are listed in output with a suggested download command.

- **Default**: Same folder as task file: `.claude/azure/tasks/<taskid>-<attachment-name>`
- With `--task-folders`: `.claude/azure/tasks/<id>/<taskid>-<attachment-name>`
- With `--output-dir /custom/path`: `/custom/path/<taskid>-<attachment-name>`

### Inline Image Output Paths

Inline images (screenshots embedded in description/comments HTML) are downloaded when `--images` is provided.

- **Default**: Same folder as task file: `.claude/azure/tasks/<taskid>-<imagename>.png`
- With `--task-folders`: `.claude/azure/tasks/<id>/<taskid>-<imagename>.png`
- Images are referenced in the `.md` file with relative paths

**Recommended**: Use `--task-folders --images` together to keep each work item's files organized in its own directory.

## Operations

### Fetch Work Items

```bash
tools azure-devops workitem 12345
tools azure-devops workitem 12345,12346,12347
tools azure-devops workitem 12345 --category react19
tools azure-devops workitem 12345 --force
tools azure-devops workitem 12345,12346 -f json   # one JSON array of work items
tools azure-devops wi 12345 --full                # whole description and comments, no truncation
```

**`-f json` shape:** always a single JSON array (`[{…}]` for one id, `[{…},{…}]` for many). Never concatenated objects or `---` separators (those are only for `ai` / `md`).

### Fetch Query

The `query` argument takes three formats:

1. **Query ID (GUID)**: `d6e14134-9d22-4cbb-b897-b1514f888667`
2. **Full URL**: `https://dev.azure.com/org/project/_queries/query/abc123`
3. **Query Name**: `"Open bugs"` (fuzzy matching supported)

```bash
# By ID
tools azure-devops query d6e14134-9d22-4cbb-b897-b1514f888667

# By name (uses fuzzy matching to find the query)
tools azure-devops query "Open Bugs"
tools azure-devops query "Open bugs"

# With filters
tools azure-devops query <id> --state Active,Development
tools azure-devops query "Active Tasks" --download-workitems --category react19

# Only changes inside a date range
tools azure-devops query <id> --changes-from 2026-01-20 --changes-to 2026-01-25

# The query editor's tree, including custom columns
tools azure-devops query "<id-or-url>" --tree
tools azure-devops query "<id-or-url>" --tree -f json
```

A release query is a tree. Without `--tree`, the result is a flat list and the query's own columns are dropped. `--tree` keeps the parent/child indent and every column. Text is one line per work item. JSON is one object: `name`, `path`, `queryType`, `wiql`, `asOf`, `columns`, `roots`. Each node has `id`, `url`, `values` (column name → string or null) and `children`. A missing value is null, not omitted. `--state`, `--severity` and `--changes-*` are not applied in this mode. A flat query is a single level of roots.

**Query Name Matching:**
- Exact matches are used immediately
- Fuzzy matching finds the closest query name if no exact match
- Shows alternatives if multiple similar queries exist
- The query list is cached for 30 days and `--force` does not refresh it. For a query created or renamed since, pass its id or URL, or delete `~/.genesis-tools/azure-devops/cache/queries-list.json`

### Analyze Work Items

When user says "analyze workitem/task X" or "analyze tasks from query Y":

1. Fetch work item(s) with images:
   ```bash
   tools azure-devops workitem <ids> --category <cat> --task-folders --images
   ```

2. Read the generated `.md` file for each work item

3. **Read inline images** - Check for image files next to the work item's `.md` file:
   ```bash
   ls $(dirname <path-to-workitem.md>)/<id>-*.{png,jpg,gif,jpeg} 2>/dev/null
   ```
   If images exist, use the **Read tool** to view each image file. This gives visual context for:
   - Bug screenshots showing the issue
   - Design mockups showing expected behavior
   - UI comparisons (current vs expected)

4. Spawn **Explore agent** (Agent tool with `subagent_type: "Explore"`) for each:

   ```
   Analyze codebase for Azure DevOps work item:

   **#{id}: {title}**
   State: {state} | Severity: {severity}

   **Description:** {description}
   **Visual Context:** {describe what the inline images show, if any}
   **Comments:** {comments}

   Find:
   1. Relevant code files/components for this issue
   2. Current implementation and data flow
   3. Required changes
   4. Dependencies and related systems
   5. Complexity assessment

   Return: files found, current implementation, recommended approach, considerations, complexity (Low/Medium/High)
   ```

5. Write `.analysis.md` next to the work item file:
   - Work item: `.claude/azure/tasks/12345-Title.md`
   - Analysis: `.claude/azure/tasks/12345-Title.analysis.md`

### Analysis Document Format

```markdown
# Analysis: #{id} - {title}

**Analyzed**: {timestamp}
**Work Item**: {path to .md file}

## Summary
{1-2 sentence findings summary}

## Relevant Code
- `path/file.ts` - {purpose}

## Current Implementation
{How current code works}

## Recommended Approach
{Step-by-step plan}

## Considerations
- {Risks/considerations}

## Complexity: {Low|Medium|High}
{Reasoning}
```

## Examples

| User Request | Action |
|--------------|--------|
| "Get workitem 12345" | `tools azure-devops workitem 12345` |
| "What is in the current sprint" | `tools azure-devops sprint --mine --totals` |
| "List the sprints" | `tools azure-devops iterations` |
| "Show sprint 17 in backlog order" | `tools azure-devops sprint "Sprint 17" --mine --order` |
| "Show query results for X" | `tools azure-devops query X` |
| "Show the release query tree" | `tools azure-devops query <url> --tree -f json` |
| "Show the parent chain of 12345" | `tools azure-devops ancestors 12345` |
| "What is around 12345" | `tools azure-devops tree 12345` |
| "Show 12345 in full" | `tools azure-devops wi 12345 --full` |
| "Show Open Bugs query" | `tools azure-devops query "Open Bugs"` |
| "Fetch Open bugs" | `tools azure-devops query "Open bugs"` |
| "Download React19 bugs" | `tools azure-devops query "React19 Bugs" --download-workitems --category react19` |
| "Analyze task 12345" | Fetch → Explore agent → Write .analysis.md |
| "Analyze all active bugs" | Fetch query with --download-workitems → Parallel Explore agents → Write .analysis.md files |
| "Download .har files from task 12345" | `tools azure-devops workitem 12345 --attachments-suffix .har` |
| "Get attachments from last hour for 12345" | Compute datetime 1h ago, then `tools azure-devops workitem 12345 --attachments-from "2026-02-12T10:00:00"` |
| "Download all attachments for task 12345" | `tools azure-devops workitem 12345 --attachments-from 2000-01-01` |
| "Get task 12345 with screenshots" | `tools azure-devops workitem 12345 --task-folders --images` |
| "Analyze bug with images" | Fetch with `--images` → Read images → Explore agent with visual context |

### Update fields

`workitem-update` (alias `update`) reads one work item, including `multilineFieldsFormat`, and can update fields in a single JSON Patch. Without `--confirm` it prints the patch and writes nothing. Field names are the caller's; the command hard-codes none.

```bash
tools azure-devops workitem-update 12345 --json
tools azure-devops workitem-update 12345 \
  --field System.Description=@description.html \
  --markdown System.Description \
  --image-root ./drafts \
  --reuse uploaded-images.json \
  --rev 6 \
  --confirm --json
```

`--field` repeats. A value that starts with `@` is a file path. `--markdown` repeats and switches that multiline field to Markdown when it is not already; the server cannot switch it back. `--reuse` is a JSON object `{ "<file name>": { "sha256": "<hex>", "url": "<attachment url>" } }`. A local `<img src>` whose file still has that sha256 keeps the URL and is not uploaded again. The patch always starts with `test /rev` (the live rev, or `--rev` when it still matches). After `--confirm`, the read-back treats these server rewrites as the same text: an emoji stored as `&#128279;`, a quoted integer attribute stored without quotes (`width="375"` as `width=375`; `width="48%"` keeps the quotes), and an image `src` replaced by its attachment URL. `--json` prints the result. A differing read-back exits 1.

## Creating Work Items

The `workitem-create` command (alias `create`) supports multiple modes for creating new work items.

### CLI Reference

```bash
tools azure-devops workitem-create -i                     # Interactive mode
tools azure-devops workitem-create --from-file <path>     # From template file
tools azure-devops workitem-create <query-url> --type Bug # Generate template from query
tools azure-devops workitem-create <workitem-url>         # Generate template from work item
tools azure-devops workitem-create --type Task --title X  # Quick creation
tools azure-devops workitem-create --type Task --title X --parent 12345  # Quick creation under a parent
```

### Create Options

| Option | Description |
|--------|-------------|
| `-i, --interactive` | Interactive mode with step-by-step prompts |
| `--from-file <path>` | Create from template JSON file |
| `--type <type>` | Work item type (Bug, Task, User Story, etc.) |
| `--title <text>` | Work item title (required for quick mode) |
| `--severity <sev>` | Severity level |
| `--tags <tags>` | Tags (comma-separated) |
| `--assignee <email>` | Assignee email |
| `--parent <id>` | Parent work item ID |

A refused create (TF401320: a field the process requires has no value, or a value outside its list) names each field, its reference name and its allowed values. Put the value in the template's `fields` under that reference name and create again.

### Creation Modes

#### 1. Interactive Mode (`-i`)

Best for: Manual creation with full control over all fields.

```bash
tools azure-devops workitem-create -i
```

Prompts for: type, title, description (via editor), severity, state, tags, assignee, parent link.

#### 2. Template from Query

Best for: Creating work items that match patterns from existing items.

```bash
tools azure-devops workitem-create "https://dev.azure.com/.../_queries/query/abc" --type Bug
```

This:
1. Analyzes work items from the query
2. Extracts common patterns (area paths, tags, severities used)
3. Generates a template with hints from analyzed items
4. Saves to `.claude/azure/tasks/created/template-<timestamp>.json`

#### 3. Template from Work Item

Best for: Cloning or creating similar work items.

```bash
tools azure-devops workitem-create "https://dev.azure.com/.../_workitems/edit/12345"
```

This:
1. Fetches the source work item
2. Generates a template pre-filled with matching values
3. Keeps parent reference if source had one
4. Saves to `.claude/azure/tasks/created/template-<timestamp>.json`

#### 4. From Template File

Best for: LLM workflows where templates are prepared programmatically.

```bash
tools azure-devops workitem-create --from-file ".claude/azure/tasks/created/template.json"
```

Template format:
```json
{
  "$schema": "azure-devops-workitem-v1",
  "type": "Bug",
  "fields": {
    "title": "Error in checkout flow",
    "description": "<p>Description here</p>",
    "severity": "A - critical",
    "tags": ["frontend", "checkout"],
    "assignedTo": "user@example.com",
    "areaPath": "Project\\Area",
    "iterationPath": "Project\\Sprint1"
  },
  "relations": {
    "parent": 12345
  }
}
```

#### 5. Quick Non-Interactive

Best for: Simple work items created from command line.

```bash
tools azure-devops workitem-create --type Task --title "Fix login bug"
tools azure-devops workitem-create --type Bug --title "Error" --severity "A - critical" --tags "frontend,urgent"
```

### LLM Workflow

When user asks to "create a work item" or "file a bug":

1. **Gather information** - Ask for: type, title, description, severity (if bug)

2. **Choose mode based on context**:
   - Have a template file? Use `--from-file`
   - Want to match existing patterns? Generate template from query first
   - Simple request? Use quick mode `--type X --title "Y"`
   - Complex with many fields? Use interactive mode

3. **Create the work item**:
   ```bash
   # Quick creation
   tools azure-devops workitem-create --type Bug --title "Error in checkout" --severity "B - high"

   # Or from template
   tools azure-devops workitem-create --from-file template.json
   ```

4. **Report the result** - Include the work item ID and URL in your response.

### Examples

| User Request | Action |
|--------------|--------|
| "Create a bug for the login issue" | `tools azure-devops workitem-create --type Bug --title "Login issue" --severity "B - high"` |
| "File a task to update docs" | `tools azure-devops workitem-create --type Task --title "Update documentation"` |
| "File a task under story 12345" | `tools azure-devops workitem-create --type Task --title "Update documentation" --parent 12345` |
| "Create a bug like #12345" | `tools azure-devops workitem-create <workitem-url>` then `workitem-create --from-file template.json` |
| "Help me create a detailed work item" | `tools azure-devops workitem-create -i` (interactive) |

## History Commands

Track work item history: who changed what, when, and how long items spent in each state.

### CLI Reference

```bash
tools azure-devops history show <id>                    # Summary view (assignment/state periods, time-in-state)
tools azure-devops history show <id> -f timeline        # Chronological events
tools azure-devops history show <id> -f json            # JSON output
tools azure-devops history show <id> --force            # Force refresh from API
tools azure-devops history show <id> --assigned-to "X"  # Filter by assignee
tools azure-devops history show <id> --state Active     # Filter by state

tools azure-devops history search --assigned-to-me --wiql          # Currently assigned to me (WIQL @Me)
tools azure-devops history search --assigned-to "Jane" --wiql    # Ever assigned to user (server-side)
tools azure-devops history search --assigned-to "Jane" --wiql --current  # Currently assigned
tools azure-devops history search --assigned-to "Jane"           # Local cached history search
tools azure-devops history search --assigned-to "Jane" --min-time 2h     # Min time filter
tools azure-devops history search --state Active --since 2024-12-01 --wiql # State + date range (--since/--until aliases for --from/--to)
tools azure-devops history search --assigned-to "Smith" --wiql --current --exclude-state Closed --all-projects  # Open items of someone outside the team, in every project

tools azure-devops history sync                   # Bulk sync history for cached work items (per-item mode)
tools azure-devops history sync --force           # Force re-sync all
tools azure-devops history sync --dry-run         # Show what would be synced
tools azure-devops history sync --since 2026-02-01  # Only revisions since a date
tools azure-devops history sync --batch           # Use batch reporting API instead

tools azure-devops history activity --from 2026-02-01 --to 2026-02-08   # What a user did, as a timeline (--user, default @me)
tools azure-devops history activity --from 2026-02-01 --discover -o json  # Also ask ADO for items not cached locally
tools azure-devops history mentions                          # Comments that named me in the last 7 days
tools azure-devops history mentions --user "Jane Doe" --from 2026-02-01 -o json
```

**Dates in `history show` are the moment a change was made**: `System.ChangedDate` of that update,
then `System.AuthorizedDate`, and only then a real `revisedDate`. The API's `revisedDate` is the
moment the next revision replaced it, `9999-01-01` on the latest one, so it is only a last resort; an
update with none of the three prints `no date` rather than the current time. Before 2026-09-17 every
state and assignment change showed one revision late (a bug closed on 5.8. printed 1.9., the day an
automation edited a field). Who closed an item is `Microsoft.VSTS.Common.ClosedBy` of the closing
revision, never the item's last `changedBy`.

### NL Query Translation

| User says | Command |
|-----------|---------|
| "tasks assigned to me" | `history search --assigned-to-me --wiql` |
| "tasks ever assigned to Jane" | `history search --assigned-to "Jane" --wiql` |
| "how long was #123 in Active" | `history show 123 --state Active` |
| "time Jane spent on #456" | `history show 456 --assigned-to Jane` |
| "all work in last 2 months" | `history search --assigned-to "Jane" --from 2024-12-01 --wiql` |
| "what did I do last week" | `history activity --from <monday> --to <sunday> --discover` |
| "where was I mentioned" | `history mentions` |
| "everything assigned to X that is not Closed" | `history search --assigned-to "X" --wiql --current --exclude-state Closed --all-projects` |

### Features

- **@me support**: `--assigned-to @me` or `--assigned-to-me` uses WIQL `@Me` macro (auto-enables WIQL)
- **--current flag**: Uses `=` instead of `EVER` for current assignment
- **Fuzzy user matching**: "Jane" matches "Jane Doe (Contractor)", diacritics normalized
- **Names outside the team**: when no team member matches, `--current` falls back to `[System.AssignedTo] CONTAINS '<name>'`, which finds deactivated accounts and people in no team. Without `--current` the name is used verbatim as the exact display name, because ADO rejects `EVER … CONTAINS` on identity fields
- **--exclude-state**: `[System.State] NOT IN (...)`, the way to ask for "everything not Closed" (implies `--wiql`)
- **--all-projects**: drops `[System.TeamProject] = @project`. A person's items in another project of the organization are invisible without it (implies `--wiql`); the table gains a Project column and each URL points at the item's own project
- **Cache stats**: Local search shows data date range and last sync time
- **`history activity`**: A user's timeline across work items: state changes, assignments, comments, creations, field edits. It reads the local history cache. `--discover` asks ADO for every item the user changed, so uncached items count too. `--no-comments` is faster. `-o timeline|summary|json`.
- **`history mentions`**: Comments that named a user inside a date window (default: the last 7 days, `--user` default `@me`). It searches in two passes, a WIQL candidate list and then the comment text, and prints both counts. It stops above 500 candidates unless `--max-candidates <n>` raises the limit.
- **Per-item sync** (default): Targeted API calls per work item, faster for <200 items
- **Batch sync** (`--batch`): Uses reporting API, better for 500+ items

## TimeLog Operations

Time logging for Azure DevOps work items using the third-party TimeLog extension.

### Setup

```bash
# Interactive configuration (recommended)
tools azure-devops timelog configure
```

This launches an interactive prompt (using clack) that configures:
- `functionsKey`: TimeLog API key (auto-fetched from Azure DevOps)
- `defaultUser`: Your user email/name for time logging
- `allowedWorkItemTypes`: Work item types that can be logged to (e.g., "Bug,Task")
- `allowedStatesPerType`: Required states per type (e.g., "Task:In Progress")
- `deprioritizedStates`: States that rank last when the precheck picks a child

The configuration is saved to `.claude/azure/config.json`.

**Note for LLM agents**: Since `configure` uses interactive clack prompts, you cannot drive it directly. Use `AskUserQuestion` to suggest the user run it themselves, or use non-interactive flags:

```bash
# Non-interactive mode (for scripting)
tools azure-devops timelog configure --allowed-work-item-types "Bug,Task" --allowed-states-for-type "Task:In Progress"

# States that rank last when the precheck chooses a child (default: Closed, Done, Resolved, Removed)
tools azure-devops timelog configure --deprioritized-states "Closed,Done,Resolved"
```

### List Time Types

```bash
tools azure-devops timelog types              # AI-friendly list
tools azure-devops timelog types --format json  # JSON output
```

### List Time Logs

```bash
tools azure-devops timelog list -w <workItemId>
tools azure-devops timelog list -w 12345 --format md
tools azure-devops timelog list --day 2026-02-04 --format json
tools azure-devops timelog list --from 2026-02-01 --to 2026-02-08 --format json
tools azure-devops timelog list --from 2026-02-01 --to 2026-02-08 --user @me --format json
```

The `--user @me` resolves to the configured default username. Use `--day` for one date, or `--from`/`--to` for a range (`--since`/`--upto` also accepted as aliases).

### Add Time Log Entry

```bash
# Quick mode (all options on CLI)
tools azure-devops timelog add -w <id> -h <hours> -t <type>
tools azure-devops timelog add -w 12345 -h 2 -t "Development"
tools azure-devops timelog add -w 12345 -h 1 -m 30 -t "Code Review" -c "PR review"
tools azure-devops timelog add -w 12345 -h 2 -t "Development" --date 2026-02-04   # another day (default: today)

# Interactive mode
tools azure-devops timelog add -i
tools azure-devops timelog add -w 12345 -i
```

Before creating the entry, the command runs a workitem type precheck (see Workitem Type Validation below).

### Delete a Time Log Entry

```bash
tools azure-devops timelog delete <timeLogId> --yes             # Delete one entry and roll back Remaining/Completed Work
tools azure-devops timelog delete <timeLogId> --dry-run         # Print the planned effort change, change nothing
tools azure-devops timelog delete <timeLogId> --no-effort --yes # Delete the row only, leave effort untouched
tools azure-devops timelog delete -w 12345                      # Interactive picker for one work item (needs a terminal)
```

`--yes` is required when no terminal can ask, so an agent always passes it. Run `--dry-run` first to see the effort rollback.

### Export a Month

```bash
tools azure-devops timelog export-month --month 2 --year 2026 --format table
tools azure-devops timelog export-month --month 2 --format json --output feb.json   # --year defaults to this year
tools azure-devops timelog export-month --month 2 --user <id>                       # Override the configured user
```

### Prepare Entries for Import (Recommended for Batch Operations)

The `prepare-import` workflow allows you to stage, review, and validate entries before committing them to Azure DevOps.

```bash
# Stage entries for review
tools azure-devops timelog prepare-import add --from 2026-02-01 --to 2026-02-08 --entry '{
  "workItemId": 12345,
  "date": "2026-02-04",
  "hours": 2,
  "timeType": "Development",
  "comment": "Implemented feature X"
}'

# Add another entry (same date range)
tools azure-devops timelog prepare-import add --from 2026-02-01 --to 2026-02-08 --entry '{
  "workItemId": 12345,
  "date": "2026-02-04",
  "hours": 0.5,
  "timeType": "Meeting",
  "comment": "Daily standup"
}'

# Review all staged entries
tools azure-devops timelog prepare-import list --name 2026-02-01.2026-02-08 --format table

# Remove a specific entry if needed
tools azure-devops timelog prepare-import remove --name 2026-02-01.2026-02-08 --id <uuid>

# Clear all entries for this date range
tools azure-devops timelog prepare-import clear --name 2026-02-01.2026-02-08
```

The name is auto-generated from `--from` and `--to` as `<from>.<to>` (e.g., `2026-02-01.2026-02-08`). Each entry is validated with Zod schema and runs workitem type precheck before being added.

Do **not** include `workItemTitle` in staged `--entry` JSON unless you already have the exact ADO title. Precheck backfills it on `prepare-import add`; `prepare-import list` and `import --dry-run` fill any still-missing titles. Run from the project directory that has `.claude/azure/config.json` (e.g. `web-app/`).

### Import Time Logs

```bash
# Import from prepare-import staging file
tools azure-devops timelog import ~/.genesis-tools/azure-devops/cache/prepare-import/2026-02-01.2026-02-08.json

# Or import from custom JSON file
tools azure-devops timelog import entries.json

# Dry run — validates, backfills workItemTitle into the file, does not create entries
tools azure-devops timelog import entries.json --dry-run
```

Omit `workItemTitle` when authoring import JSON. Precheck resolves titles (single ADO fetch per work item) and `--dry-run` writes them back to the source file.

The import command runs workitem type precheck for each entry before creating it. After import, the command shows a precheck summary with counts of passed/redirected/failed entries. The cache is automatically evicted after successful imports.

### Workitem Type Validation

Before creating time log entries, the tool validates that the workitem type is configured as allowed in `allowedWorkItemTypes`. This precheck behavior helps prevent errors:

**Automatic Redirect for a Type That Is Not Allowed (a User Story, a Feature, any type outside `allowedWorkItemTypes`):**
- The tool collects the children of an allowed type. When `allowedStatesPerType` lists a child's type, the child must be in one of those states.
- 0 matching children: Error
- Several matching children: they are ranked in three tiers, and only the best non-empty tier counts:
  1. Not in a deprioritized state and assigned to the configured default user
  2. Not in a deprioritized state, assigned to anyone
  3. In a deprioritized state, most recently changed first
- Exactly 1 child in the best tier: Auto-redirect with warning
- More than 1 child in the best tier: Error with a list for the user to choose from
- Deprioritized states default to `Closed`, `Done`, `Resolved`, `Removed`. Change them with `timelog configure --deprioritized-states "<comma-separated states>"`.

**Configuration:**
- Run `tools azure-devops timelog configure` to set `allowedWorkItemTypes`
- Common configuration: `"Bug,Task"` (excludes User Stories, Features, etc.)
- Can also configure `allowedStatesPerType` for additional validation

**Where Precheck Applies:**
- `timelog add` - Before creating single entry
- `timelog import` - Before importing each entry
- `prepare-import add` - When staging entry for review

### TimeLog Examples

| User Request | Action |
|--------------|--------|
| "Log 2 hours on task 12345" | `tools azure-devops timelog add -w 12345 -h 2 -t "Development"` |
| "What time types are available?" | `tools azure-devops timelog types` |
| "Show time logged on 12345" | `tools azure-devops timelog list -w 12345` |
| "Help me log time" | `tools azure-devops timelog add -i` |
| "Stage entries for review" | `tools azure-devops timelog prepare-import add --from ... --to ... --entry '{...}'` |
| "Review staged entries" | `tools azure-devops timelog prepare-import list --name 2026-02-01.2026-02-08` |
| "Import time entries from file" | `tools azure-devops timelog import entries.json` |
| "Import with validation only" | `tools azure-devops timelog import entries.json --dry-run` |

### Natural Language Time Logging

When user asks to log time in natural language, parse their request and construct the CLI command:

**1. Parse Duration Formats:**
- "1 hour", "1h", "1hr" → `-h 1`
- "30 minutes", "30min", "30m" → `-h 0 -m 30`
- "1.5 hours", "1h30m", "90 minutes" → `-h 1 -m 30`
- "2 hours 15 minutes" → `-h 2 -m 15`

**2. Extract Work Item IDs:**
- From explicit mention: "on task 12345", "workitem #12345", "WI 12345"
- From git branch: `feature/12345-fix-login` → work item 12345
- From recent commits: `feat(#12345): fix login bug` → work item 12345

To extract from git context:
```bash
# Get current branch
git branch --show-current

# Get recent commit messages (look for #NNNNNN patterns)
git log --oneline -5
```

**3. Infer Time Type from Context:**

Time types belong to the organization. Run `tools azure-devops timelog types` and pick the closest type; default to `Development`. The names below are examples.

| Context Clues | Example Time Type |
|---------------|-------------------|
| "reviewing PR", "code review", "review" | Code Review |
| "implementing", "coding", "development", "fixing" | Development |
| "testing", "writing tests", "QA" | Test |
| "documentation", "docs", "readme" | Documentation |
| "meeting", "standup", "planning", "retro" | Meeting |
| "analysis", "analyzing", "design" | Analysis |
| "configuring", "setup", "deployment" | Configuration |

Default to "Development" if no context clues.

**4. Use Git Commit Messages as Notes:**

When user says "use commit message" or doesn't provide a note:
```bash
# Get last commit message
git log -1 --pretty=%B
```

Use the commit subject line as the time log comment.

### Natural Language Examples

| User Request | Parsed Command |
|--------------|----------------|
| "log 1h on 12345 for Development" | `timelog add -w 12345 -h 1 -t "Development"` |
| "spent 30min reviewing PR on task 789" | `timelog add -w 789 -h 0 -m 30 -t "Code Review"` |
| "log 2 hours, use last commit message" | Get work item from branch/commit, use commit msg as comment |
| "log my work on the current task" | Extract ID from branch, infer type from commits |
| "log 1.5h implementing the fix" | `timelog add -w <from-branch> -h 1 -m 30 -t "Development"` |

### Workflow: Log Time from Git Context

When user says "log time for my work" without explicit details:

1. **Get work item ID**:
   ```bash
   git branch --show-current  # e.g., feature/12345-fix-login
   ```
   Extract number: 12345

2. **Get commit messages for note**:
   ```bash
   git log -1 --pretty=%B
   ```

3. **Infer time type** from commit message keywords

4. **Ask user for duration** if not specified (use AskUserQuestion)

5. **Execute**:
   ```bash
   tools azure-devops timelog add -w 12345 -h <hours> -t "<inferred-type>" -c "<commit-message>"
   ```

## Integration with `tools git`

For gathering commit data to correlate with time entries, use the `tools git commits` command:

```bash
# Get commits for a date range with automatic workitem ID extraction
tools git commits --from 2026-02-01 --to 2026-02-08 --format json 2>/dev/null | tools json
```

This command:
- Extracts workitem IDs from commit messages and branch names via configured patterns
- Returns commit metadata (hash, message, author, date)
- Includes stats (files changed, insertions, deletions)
- Filters by configured authors (see `tools git authors --list`)

The extracted workitem IDs can be used to match commits to Azure DevOps work items for time logging purposes.

## HAR File Analysis from Work Items

When user explicitly asks to download and analyze HAR attachments from a work item:
```bash
# 1. Download HAR attachment
tools azure-devops workitem <id> --attachments-suffix .har --output-dir /tmp/har

# 2. Load and analyze with har-analyzer
tools har-analyzer load /tmp/har/<taskid>-capture.har
```

Do NOT download or analyze HAR files automatically -- only when the user requests it.

## Documentation Resources

For deeper API research beyond this skill:
- **README**: `tools azure-devops --readme` prints the full README (sprint rules, history, TimeLog, caching, storage)
- **Context7**: Use library ID `/websites/learn_microsoft_en-us_rest_api_azure_devops` for detailed REST API specs
