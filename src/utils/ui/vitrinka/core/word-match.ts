// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/core/word-match.ts at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// The pickers' one search (Combobox, PeoplePicker, the Add menu): every word
// typed must find a word of the row, in any order, folded for case and
// diacritics ("eliska" finds "Eliška"). A word that starts a row's word
// ranks first, one standing inside a word or across the row's words next.
// `fuzzy` lets a word that finds nothing literally match with one slip (a
// swapped, missing, extra or wrong letter), as its letters in order inside
// one word ("pln" finds "planning") or as initials across the row ("pdv"
// finds "Petr Dvořák"), ranked under every literal match.
// A picker that takes free text never passes `fuzzy`: a near-miss row above
// the free-text row is the one Enter takes (vt-2541).
// Punctuation is kept in what is typed: "1.3" never finds 13, nor
// "front-end" frontend. Inside a row it also splits words, so "end" finds
// "front-end" at a word's start.

/** Case, diacritics and runs of whitespace folded away. */
export function foldWords(s: string): string {
  return s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/gu, " ").trim();
}

const SPLIT = /[\s\-_/.,:;·|()[\]{}#@]+/u;

/** One slip apart: Damerau-Levenshtein distance at most one. */
function oneSlip(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  if (a.length === b.length) {
    // A wrong letter, or two neighbours swapped.
    if (a.slice(i + 1) === b.slice(i + 1)) return true;
    return a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2);
  }
  // A letter missing or extra.
  return a.length > b.length ? a.slice(i + 1) === b.slice(i) : a.slice(i) === b.slice(i + 1);
}

/** The letters of `token` in order inside `word`. */
function inOrder(token: string, word: string): boolean {
  let at = 0;
  for (const ch of word) if (ch === token[at] && ++at === token.length) return true;
  return false;
}

/** How well ONE typed word stands in the row: 0 when it does not. */
function tokenScore(token: string, whole: string, words: readonly string[], fuzzy: boolean): number {
  let best = 0;
  for (const w of words) {
    if (w === token) return 1;
    if (w.startsWith(token)) best = Math.max(best, 0.9);
    else if (w.includes(token)) best = Math.max(best, 0.6);
  }
  if (best) return best;
  // Across the row's words ("an no" in "ana novak"), or with its punctuation.
  if (whole.includes(token)) return whole.startsWith(token) ? 0.85 : 0.5;
  if (!fuzzy || token.length < 3) return 0;
  for (const w of words) {
    // A slip within the word, or within the word's start as long as the token.
    if (token.length >= 4 && (oneSlip(token, w) || oneSlip(token, w.slice(0, token.length)))) best = Math.max(best, 0.35);
    else if (inOrder(token, w)) best = Math.max(best, 0.2);
  }
  // Last, its letters in order across the row from a word's start, as
  // initials are ("pdv" finds "Petr Dvořák").
  if (!best && words.some((w) => w[0] === token[0]) && inOrder(token, whole)) best = 0.1;
  return best;
}

/** A row's score for `query` over its `texts` (label, value, keywords), in
 *  (0, 1], or 0 when some typed word finds nothing. Each typed word may stand
 *  in any of the texts: a label word and a keyword together find the row
 *  ("audience qa" on an option labelled "Audience" keyed "qa"). An empty
 *  query scores 1. */
export function wordMatch(query: string, texts: readonly string[], fuzzy = false): number {
  const tokens = foldWords(query).split(" ").filter(Boolean);
  if (!tokens.length) return 1;
  const parts = texts.map(foldWords).filter(Boolean).map((whole) => ({ whole, words: whole.split(SPLIT).filter(Boolean) }));
  if (!parts.length) return 0;
  let sum = 0;
  for (const t of tokens) {
    let s = 0;
    for (const p of parts) s = Math.max(s, tokenScore(t, p.whole, p.words, fuzzy));
    if (!s) return 0;
    sum += s;
  }
  // The whole query reading a text's start in order ranks the row a step
  // up, the whole text another.
  const typed = tokens.join(" ");
  const lead = Math.max(...parts.map((p) => (p.whole.startsWith(typed) ? 0.05 : 0) + (p.whole === typed ? 0.05 : 0)));
  return (sum / tokens.length) * 0.9 + lead;
}

/** A cmdk `filter` over `wordMatch`: `words` names the texts a row is found
 *  by (its value, its label, its keywords). */
export function wordFilter(words: (value: string, keywords: readonly string[]) => readonly string[], fuzzy = true) {
  return (value: string, search: string, keywords: string[] = []): number => wordMatch(search, words(value, keywords), fuzzy);
}
