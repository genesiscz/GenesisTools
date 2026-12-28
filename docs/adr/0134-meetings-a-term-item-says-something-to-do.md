---
status: Accepted
date: 2026-12-26 14:00
---

# A term item says something to do, and a run makes its term items afresh

The word check calls a word unknown when no dictionary layer accepts it. Each such word became a term item at 30 %. On
72 meetings on 2026-12-26 a fresh run made 2,065 term items, and 1,763 of them had no proposal. A person cannot
confirm such an item, and no question asks about a word that was heard once. Most of these words were right: Czech
forms of an English verb ("nepushujte"), a colloquial case ("schému"), a developer name ("Figmu"), or Slovak words of a
person whose lines carried another label. An item of an older run also stayed for ever, so a wrong proposal that the
rules no longer make was still open, and an unknown word never got the proposal that a later run had for it.

## Decision

1. **The word check knows more word forms by rule, not by list** (`languages/cs.ts`): the forms of a borrowed verb,
   also after "ne", the nouns that Czech makes from an English stem, and more derived and spoken Czech endings. A new
   noun ending counts only on an English stem, because on a Czech stem the word is as often a misheard one.
2. **Developer names are loan words** (`DEV_WORDS`): a name that was heard right is no mistake to ask about. The list
   gives no proposals.
3. **Each language of the meeting vouches for a word.** One clear Slovak line is enough for the Slovak dictionary to
   be read for every unknown word of the meeting. Only its dictionary counts there, not its derived forms,
   and it vouches for the heard word only: a Czech case stem or an English root of the word is not looked up in it.
4. **A word that was heard once, with no proposal, gets no item.** An acronym or a code name still does, because a
   question asks about it. `evidence --raw` still lists every unknown word for an agent.
   `global.suggest.words.minOccurrences` at 1 keeps the old behaviour and asks about each such word.
5. **A run closes the open term items of the word rules that it does not make** (`refreshTermItems`), as it does for its
   questions (ADR 0131). It does this only with a word check. An unknown word takes the new proposal and keeps its id.
   An item that a run closed opens again when a later run makes it. An item that a person or an agent wrote or decided
   stays as it is, and a proposal of the source stays while the source's own dictionary cannot be read.

## Measured

On the same 72 meetings: 710 term items, and 412 of them have no proposal. The word rules took 316 items away and point
4 took the most of the rest. A reading of the 316 words found three where the check now accepts a word that was
misheard. The number of proposals is the same, without three wrong ones: a term that was heard right no longer takes the
word beside it ("ten TanStack"). A project phrase that was heard once gives 13 items in all, and a reading of them found
no wrong one left.

## Not taken

- **Lower the bar for a proposal**, so that more unknown words carry one. The weak candidates (38 % to 60 %) were almost
  all wrong.
- **Take the Slovak rules for derived forms too.** They accept a misheard Czech word more often than a dictionary does.
