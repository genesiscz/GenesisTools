# Posts: one clip to one site

A new site is one folder with a `Publisher` (`types.ts`) and one row in `registry.ts`. A driver never asks a person and never saves anything. The files around the drivers do both.

## What never happens

1. **A clip never goes out twice by itself.** The record of a post (`clips/<id>/posts/<site>.json`) says how far the site is, in `reach`:

   | `reach` | Meaning | What may happen without a person |
   |---|---|---|
   | `nothing` | No byte went out. | It starts, or starts again. |
   | `part` | A part of the file is there. Or the whole file, on a site that makes a post of it only on a later request (Instagram, X). | It goes on. |
   | `maybe` | The request that can make the post whole has begun, and its answer is not known. | The site is asked. Only what TikTok or YouTube says is missing goes to the same place again. |
   | `has` | The site said that it has the post. | The site is asked. |

   `maybe` is on the disk before that request goes out, and `has` before anything else happens after its answer. The clock asks each minute, and X only about six times, because X takes money for an answer. When a site stays silent for half an hour, the post says: "The site has it, but does not answer. Look there before you send it again."

2. **Only a person sends again.** He presses "It is not out", and the next preview says that the clip can be there twice then. Before the new upload the first try is asked about once more.

3. **"Cancelled" is said only when nothing can go out any more.** A run asks the record before each request, and it writes `maybe` in the same step in which it asks (`post-try.ts`). So the word of the person is there first and the run ends, or the run is first and the person reads that it is too late.

4. **A file is no click.** A post with a time goes out only for a yes that lies in the vault (`post-yes.ts`). It holds the fingerprint of the post: the content of the movie, the text, the choices, the account, the site and the time. A job or a record that a program wrote has none, so it is refused with a sentence.

5. **A second click is the same post** as long as the end of the first one is not known. It goes on or asks. A new text goes to the post that is there when the site lets a program change it (YouTube, with the wide permission). Else the person reads that the first text is there.

## Files

| File | What it does |
|---|---|
| `posting.ts` | The way of a click and of the clock: the checks, the yes, then send, plan or open the page. |
| `post-send.ts` | One run from the first request to the answer of the site, and what a fault leaves behind. |
| `post-try.ts` | The hand of a run on its record: every step asks whether the person still wants the post. |
| `post-ask.ts` | Questions to a site. They never send anything. |
| `post-end.ts` | The words of a person: Cancel, Stop, "It is out", "It is not out". |
| `post-clock.ts`, `plan-run.ts`, `hand-over.ts` | The clock of each minute: what is due, and which posts it asks about. |
| `post-words.ts`, `post-place.ts` | The sentence and the keys of each state, computed from the record. |
| `earlier-post.ts` | What an earlier try means for a new click. |

## What each fault does, for each site and each moment

This Mac tries a planned post again for 30 minutes after its time. After that nothing goes out without a person. The tables are made from `__fixtures__/matrix.ts`, and `matrix.test.ts` plays every cell with the fake sites.

<!-- matrix: made by __fixtures__/matrix.ts -->

### TikTok, a direct post that this Mac sends at its time

| Moment | The program is killed | The site answers 503 | The network goes away | Cancel | Killed, then a second click | Killed, then a click with a new text | Stop all, then Go on |
|---|---|---|---|---|---|---|---|
| before the upload | starts again by itself, one post | starts again by itself, one post | starts again by itself, one post | "Cancelled before it was sent.", nothing goes out | the click sends it, one post | starts anew with the new text, one post | stops, and goes on after "Go on", one post |
| in the middle of the file | goes on where it was, one post | goes on where it was, one post | goes on where it was, one post | "Cancelled. The upload had begun, and it ends here.", nothing is public | goes on where it was, one post | starts anew with the new text, one post | stops, and goes on after "Go on", one post |
| the last request went out and never arrived | goes on where it was, one post | goes on where it was, one post | goes on where it was, one post | "It is too late to cancel", one post | goes on where it was, one post | sends nothing, says that the site does not know its end yet | goes out, and it says that it cannot be stopped |
| the last request arrived, its answer is lost | only asks the site, one post | only asks the site, one post | only asks the site, one post | "It is too late to cancel", one post | only asks the site, one post | sends nothing, says that the first one is there with its text | goes out, and it says that it cannot be stopped |
| the site gave its id | only asks the site, one post | only asks the site, one post | only asks the site, one post | "It is too late to cancel", one post | only asks the site, one post | sends nothing, says that the first one is there with its text | goes out, and it says that it cannot be stopped |
| while the state is asked | only asks the site, one post | only asks the site, one post | only asks the site, one post | "It is too late to cancel", one post | only asks the site, one post | sends nothing, says that the first one is there with its text | goes out, and it says that it cannot be stopped |
| after the end | nothing happens, it is out | nothing happens, it is out | nothing happens, it is out | "It is too late to cancel", one post | "This clip is already there", sends nothing | "This clip is already there", sends nothing | nothing happens, it is out |

### Instagram, a reel that this Mac sends at its time

| Moment | The program is killed | The site answers 503 | The network goes away | Cancel | Killed, then a second click | Killed, then a click with a new text | Stop all, then Go on |
|---|---|---|---|---|---|---|---|
| before the upload | starts again by itself, one post | starts again by itself, one post | starts again by itself, one post | "Cancelled before it was sent.", nothing goes out | the click sends it, one post | starts anew with the new text, one post | stops, and goes on after "Go on", one post |
| in the middle of the file | goes on where it was, one post | goes on where it was, one post | goes on where it was, one post | "Cancelled. The upload had begun, and it ends here.", nothing is public | goes on where it was, one post | starts anew with the new text, one post | stops, and goes on after "Go on", one post |
| the last request went out and never arrived | "The post may be out. Look there before you send it again.", sends nothing | "The post may be out. Look there before you send it again.", sends nothing | "The post may be out. Look there before you send it again.", sends nothing | "It is too late to cancel", then "The post may be out. Look there" | only asks the site, says that it may be public | sends nothing, says that the first one may be there | "The post may be out. Look there before you send it again.", sends nothing |
| the last request arrived, its answer is lost | only asks the site, one post | only asks the site, one post | only asks the site, one post | "It is too late to cancel", one post | only asks the site, one post | sends nothing, says that the first one is there with its text | goes out, and it says that it cannot be stopped |
| the site gave its id | only asks the site, one post | only asks the site, one post | only asks the site, one post | "It is too late to cancel", one post | only asks the site, one post | sends nothing, says that the first one is there with its text | goes out, and it says that it cannot be stopped |
| while the state is asked | only asks the site, one post | only asks the site, one post | only asks the site, one post | "It is too late to cancel", one post | only asks the site, one post | sends nothing, says that the first one is there with its text | goes out, and it says that it cannot be stopped |
| after the end | nothing happens, it is out | nothing happens, it is out | nothing happens, it is out | "It is too late to cancel", one post | "This clip is already there", sends nothing | "This clip is already there", sends nothing | nothing happens, it is out |

### X, a post that this Mac sends at its time

| Moment | The program is killed | The site answers 503 | The network goes away | Cancel | Killed, then a second click | Killed, then a click with a new text | Stop all, then Go on |
|---|---|---|---|---|---|---|---|
| before the upload | starts again by itself, one post | starts again by itself, one post | starts again by itself, one post | "Cancelled before it was sent.", nothing goes out | the click sends it, one post | starts anew with the new text, one post | stops, and goes on after "Go on", one post |
| in the middle of the file | goes on where it was, one post | goes on where it was, one post | goes on where it was, one post | "Cancelled. The upload had begun, and it ends here.", nothing is public | goes on where it was, one post | starts anew with the new text, one post | stops, and goes on after "Go on", one post |
| the last request went out and never arrived | "The post may be out. Look there before you send it again.", sends nothing | "The post may be out. Look there before you send it again.", sends nothing | "The post may be out. Look there before you send it again.", sends nothing | "It is too late to cancel", then "The post may be out. Look there" | only asks the site, says that it may be public | sends nothing, says that the first one may be there | "The post may be out. Look there before you send it again.", sends nothing |
| the last request arrived, its answer is lost | only asks the site, one post | only asks the site, one post | only asks the site, one post | "It is too late to cancel", one post | only asks the site, one post | sends nothing, says that the first one is there with its text | goes out, and it says that it cannot be stopped |
| the site gave its id | only asks the site, one post | only asks the site, one post | only asks the site, one post | "It is too late to cancel", one post | only asks the site, one post | sends nothing, says that the first one is there with its text | goes out, and it says that it cannot be stopped |
| while the state is asked | only asks the site, one post | only asks the site, one post | only asks the site, one post | "It is too late to cancel", one post | only asks the site, one post | sends nothing, says that the first one is there with its text | goes out, and it says that it cannot be stopped |
| after the end | nothing happens, it is out | nothing happens, it is out | nothing happens, it is out | "It is too late to cancel", one post | "This clip is already there", sends nothing | "This clip is already there", sends nothing | nothing happens, it is out |

### YouTube, a click for now (YouTube keeps a time itself)

| Moment | The program is killed | The site answers 503 | The network goes away | Cancel | Killed, then a second click | Killed, then a click with a new text | Stop all, then Go on |
|---|---|---|---|---|---|---|---|
| before the upload | "The upload stopped. Nothing is public", waits for a click | "It was not sent", with "Try again" | "It was not sent", with "Try again" | "Cancelled before it was sent.", nothing goes out | the click sends it, one post | starts anew with the new text, one post | "The upload stopped. Nothing is public", waits for a click |
| in the middle of the file | "The upload stopped. Nothing is public", waits for a click | goes on where it was, one post | "The upload stopped. Nothing is public", waits for a click | "Cancelled. The upload had begun, and it ends here.", nothing is public | goes on where it was, one post | starts anew with the new text, one post | "The upload stopped. Nothing is public", waits for a click |
| the last request went out and never arrived | "The post may be out. Look there before you send it again.", sends nothing | goes on where it was, one post | "The post may be out. Look there before you send it again.", sends nothing | "It is too late to cancel", one post | goes on where it was, one post | sends nothing, says that the site does not know its end yet | goes out, and it says that it cannot be stopped |
| the last request arrived, its answer is lost | only asks the site, one post | only asks the site, one post | only asks the site, one post | "It is too late to cancel", one post | only asks the site, one post | sends nothing, says that the first one is there with its text | goes out, and it says that it cannot be stopped |
| the site gave its id | only asks the site, one post | only asks the site, one post | only asks the site, one post | "It is too late to cancel", one post | only asks the site, one post | sends nothing, says that the first one is there with its text | goes out, and it says that it cannot be stopped |
| while the state is asked | only asks the site, one post | only asks the site, one post | only asks the site, one post | "It is too late to cancel", one post | only asks the site, one post | sends nothing, says that the first one is there with its text | goes out, and it says that it cannot be stopped |
| after the end | nothing happens, it is out | nothing happens, it is out | nothing happens, it is out | "It is too late to cancel", one post | "This clip is already there", sends nothing | "This clip is already there", sends nothing | nothing happens, it is out |

### By hand

| Moment | The program is killed | The site answers 503 | The network goes away | Cancel | Killed, then a second click | Killed, then a click with a new text | Stop all, then Go on |
|---|---|---|---|---|---|---|---|
| before the upload | nothing happened, a click opens the page | the page is open, the app sends nothing | the page is open, the app sends nothing | nothing happened, a click opens the page | the page is open, the app sends nothing | the page is open, the app sends nothing | the page is open, the app sends nothing |
| in the middle of the file | the page is open, the app sends nothing | the page is open, the app sends nothing | the page is open, the app sends nothing | "Cancelled before it was sent." | the page is open, the app sends nothing | the page is open, the app sends nothing | the page is open, the app sends nothing |
| the last request went out and never arrived | the page is open, the app sends nothing | the page is open, the app sends nothing | the page is open, the app sends nothing | "Cancelled before it was sent." | the page is open, the app sends nothing | the page is open, the app sends nothing | the page is open, the app sends nothing |
| the last request arrived, its answer is lost | the page is open, the app sends nothing | the page is open, the app sends nothing | the page is open, the app sends nothing | "Cancelled before it was sent." | the page is open, the app sends nothing | the page is open, the app sends nothing | the page is open, the app sends nothing |
| the site gave its id | the page is open, the app sends nothing | the page is open, the app sends nothing | the page is open, the app sends nothing | "Cancelled before it was sent." | the page is open, the app sends nothing | the page is open, the app sends nothing | the page is open, the app sends nothing |
| while the state is asked | the page is open, the app sends nothing | the page is open, the app sends nothing | the page is open, the app sends nothing | "Cancelled before it was sent." | the page is open, the app sends nothing | the page is open, the app sends nothing | the page is open, the app sends nothing |
| after the end | nothing happens, he said that it is out | nothing happens, he said that it is out | nothing happens, he said that it is out | "It is too late to cancel" | "This clip is already there" | "This clip is already there" | nothing happens, he said that it is out |

<!-- /matrix -->
