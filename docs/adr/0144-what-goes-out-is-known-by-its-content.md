---
status: Accepted
date: 2026-12-28 11:50
---

# What goes out is known by its content

A video of the Studio is built, exported and posted in three steps, and each of them can be older than the next one. The post
asked the record of the last build. So an export with the voice of macOS, whose licence forbids to publish it, went out after
the voice of the script was changed and built once more. A build that died between the new movie and its record left a movie
that the record did not know, and a changed drawing or another spoken text was in no check at all.

## Decision

1. **A file is asked what it is, and never the last build.** `clips/studio/<video>/made.json` names the content (SHA-256)
   of every movie that a build made and of every export of it, with the key of the build and the voices in it. The row is
   written before the file gets its name. The post, the clock of planned posts and the preview look up the very file that
   goes out. An unknown file is stopped. `tools clips add` of an export finds the same row, so it stays a video of the
   Studio with its label.
2. **A movie counts only when three things agree:** the file is from the last build, that build is from the script of now
   (`scriptKey`: everything that is seen or heard), and no build runs or was cut off (`building` in `video.json`, written
   before the movie is replaced).
3. **A yes to a sentence covers what a viewer gets:** the written words, the spoken words, the claims, the quotes, what the
   pages say around the quotes, and what the drawings tell. A drawing names the values that only change its look
   (`looks`); every other value counts, so a new one is covered until somebody says otherwise.
4. **A sentence never names a page that does not say it.** A quote that is not in the saved page any more stops the post
   also with a yes, and the page leaves the description. The last picture takes its sources from the script and from nobody.
5. **Code says only what it compared.** `seen` is "words" (every word and amount stands in one quote, in the same order),
   "numbers" or "nothing". Only "words" is green in the window. Amounts are compared with their units, also in number words,
   in English, Czech and Slovak (`src/utils/text/quantities.ts`).
6. **Money (adds to ADR 0143):** a yes belongs to one order. A stop ends the yes and is saved in the order, and so does a
   change of the script for an order that was not sent. A picture that a service wants at an address is uploaded before the
   paid request, and the order keeps the address.

## Considered

- **A key in the name of the file or in its metadata.** Rejected: a name can be changed by hand, and the renderer of the app
  drops the metadata.
- **Comparing the times of the files.** Rejected: that was the note "the edit was changed after this movie was exported",
  which stopped nothing and says nothing about a copy.
- **A green sign from a model that reads both.** Rejected: such a judge reads what code cannot, and it may only make a sign
  stricter.

## Cost

A look at a post reads the whole export once (40 ms for 100 MB, measured on 2026-12-28 at a load of 18) and again only when
the file changes. Nearly every sentence of a Czech video with English pages is yellow, because code compares no words of two
languages: a person reads them once, which a post needs anyway.

## Not covered

The part about copies is out of date: a changed copy is known by its voice since ADR 0147.

A program on the same account that writes these files by hand. A film of the screen or a new encoding of an export has other
bytes, so nobody knows it again. What somebody adds to the edit of a finished movie is named in the preview and not checked.
