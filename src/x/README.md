# tools x

Read an X (Twitter) post from its link: what it answers, the author's thread, the post it quotes, the replies, the counts,
and its videos and photos as files. Public posts need no account, no API key and no browser. Agents use it when they meet
an X link; you use it to read or save a post from the terminal.

## Quick start

```bash
tools x https://x.com/alice/status/123                       # the post, its parents, its quote and 40 replies
tools x https://x.com/alice/status/123 --replies 200         # more replies
tools x read 123 456 789 --replies 0 --json                  # many posts at once, as JSON
tools x media https://x.com/alice/status/123                 # save its video and photos
tools x media 123 --max-height 720 --dir ~/Downloads         # a smaller video, in a folder of yours
tools x drivers                                              # which ways into X are open now
```

## Commands

- `read <refs...>`: read posts. It is the default, so `tools x <link>` is enough. A ref is a post id or a link of x.com,
  twitter.com, fxtwitter.com, vxtwitter.com, fixupx.com or fixvx.com. Up to 50 refs are read at once.
  - `--replies <n>`: how many replies to try for, per post (default 40, at most 800). `0` is quickest.
  - `--driver [driver]`: ask one driver only: `fx`, `guest`, `vx`, `oembed`, `brave`, `extension`, `profile` or
    `anonymous`.
  - `--deep`: more replies from `guest` on a day when no other driver gives them. It costs extra requests, so without
    `--confirm` it sends nothing: it prints how many it would take and how many are left, and exits with 1.
  - `--confirm`: you agree to that cost.
  - `--account false`: never read as the signed-in user.
  - `--fresh`: read again. Without it, an answer of the last 10 minutes is used.
- `media <refs...>`: save the videos (mp4) and photos of the post and of the post it quotes, and print the paths.
  - `--dir <dir>`: the folder (default `~/.genesis-tools/x/media`).
  - `--max-height <px>`: the tallest video to take. Default: the best there is.
  - `--all`: also the media of the parents, the thread and the replies.
- `drivers`: list the ways to read X, whether each can run now, the command that opens a closed one, and what is left of
  its budget. It changes nothing.
- `login`: open the tool's own browser profile in a window, so you can sign in to X once.

Every command except `login` takes `--json`. The exit code is 1 when something that was asked for is missing.

## How it works

A read goes through the drivers in this order. A driver is asked only while it can add something that is still missing, and
the answers are merged.

| Driver | Gives | Reads as |
| --- | --- | --- |
| `fx` | everything, replies page by page | nobody; FxTwitter sees which post you read |
| `guest` | the post, its parents, the first replies | an X guest, straight from X |
| `vx` | the post with its media and its quote | nobody; vxTwitter sees which post you read |
| `oembed` | the author and the text | nobody, X's official embed door |
| `brave` | everything, private posts you may see too | you, in background tabs of your own browser |
| `extension` | the same | you, in background tabs of your own browser, through the GenesisTools extension |
| `profile` | the same | you, in a headless browser where you signed in once |
| `anonymous` | the post, its parents, the first replies | nobody, X's own page in a headless browser |

- **Limits.** Each driver has a budget below what its source allows. All processes of the Mac share it. A driver that is
  used up, or that was refused, is passed at once and rests; the next one answers. When every driver rests, a read waits
  up to 30 seconds for the first one. A refusal is never worked around with new tokens.
- **What is missing is said.** The end of an answer names the drivers that gave it and the ones that were passed, with the
  reason. The title of the replies says whether there are more.
- **Browsers.** The headless ones are shared: ten reads in ten processes use one browser with tabs, at most 6 for each
  process, and the last reader closes it. Your own browser only gets background tabs, which are closed again. It is never
  started, restarted or quit.
- **Deep reads.** X gives a guest no second page of replies, but it opens each reply as a conversation of its own. A deep
  read walks down those: at most one extra request for each reply you asked for, and never more than 60 for a post. Measured
  on a post with 849 replies: 15 replies for 6 requests, where the plain read gave 1.
- **Your account.** `brave`, `extension` and `profile` read as you, at most 60 pages in 15 minutes together. X's page sends its
  own requests, and no cookie leaves the browser. X's terms forbid scraping: use these for the posts you want to read, not to
  collect posts.
- **Videos.** The mp4 file is loaded straight from X, with its progress on stderr. `yt-dlp` is tried when that fails, if it is installed.
- **Files.** `~/.genesis-tools/x/x.db` (budgets, answers of the last day), `~/.genesis-tools/x/media/` and
  `~/.genesis-tools/x/browser/` (the two profiles).
- **Cost.** Nothing here costs money.

## Opening the drivers with an account

They are needed for a private post, a post that X hides from guests, and long reply lists on a day when `fx` rests.

- **Your own browser, nothing to restart.** Open the options of the
  [GenesisTools extension](../browser-extension/README.md) and press **Allow x.com**. From then on `tools x` can open posts in
  background tabs, at most 6 at once, and closes them again. The same button takes the permission back.
- **A profile of its own.** `tools x login` opens a window once, you sign in, and it closes by itself.
- **A debug port on your own browser.** `tools chrome-devtools restart --browser brave --port 9222` closes your browser
  and opens it again, so an agent asks you first.

## For agents

- MCP: `x_read`, `x_media` and `x_drivers` of the genesis-tools server (capability `x`, on by default).
- REPL: `tools node-repl run --toolset x "await x.read({ refs: ['123'] })"`. The same methods return objects.
- Skill: `genesis-tools:x`.
- To look at a video: `tools x media <ref>` tells its length, size, frame rate and sound, and prints the command that cuts
  it into pictures (`tools video sheets <path> …`); over MCP it names the call `video_sheets`, and in JSON it is
  `files[].video.next`. To read what is said: `tools transcribe <link>`.
- `deep` without `confirm` answers with a block that starts with `==== FOR AGENTS: STOP` (`agentInstructions` in JSON). Show
  the user the numbers and ask; send `confirm` only after a yes. The REPL throws the same text.
- In JSON, `coverage.replies: false` means that there are more replies than these, `coverage.parents: false` that the start
  of the conversation could not be read, and `coverage.media: false` that only the text of the post was read.

## Adding a driver

Write a `defineDriver` (what it gives, whom it reads as, its budget, `ready` and `read`) and add it to `X_HTTP_DRIVERS` in
`src/utils/x/drivers/index.ts`, or to `X_DRIVERS` in `src/x/lib/drivers.ts` when it needs a browser. The commands, the MCP
tools and the REPL take it from the table. The reasons for this shape are in
[ADR 0157](../../docs/adr/0157-x-is-read-through-drivers-that-say-what-they-can-give.md).

## Troubleshooting

- **"X shows this post only to a signed-in user".** Open one of the drivers with an account, see above.
- **Fewer replies than X counts.** X counts replies that it hides from everybody. "all that X shows" means that no page
  is left.
- **"X no longer knows the built-in query ids".** X changed its web client and the public list of the new ids did not
  answer. The other drivers still work; the ids are in `src/utils/x/drivers/guest-queries.ts`.
- **The `profile` driver says it is no longer signed in.** Run `tools x login` again.
- **The `extension` driver stays off after "Allow x.com".** The extension or its native host is older than this tool: see the
  troubleshooting of [`browser-extension`](../browser-extension/README.md#troubleshooting).

## Related

- [`../transcribe/README.md`](../transcribe/README.md): the words of a video, also from an X link.
- [`../video/README.md`](../video/README.md): frames of a saved video.
- [`../chrome-devtools/README.md`](../chrome-devtools/README.md): the debug port of your own browser.
- [`../node-repl/README.md`](../node-repl/README.md) and [`../genesis-tools-mcp/README.md`](../genesis-tools-mcp/README.md):
  the two doors for agents.