---
status: Accepted
date: 2026-12-28 08:01
---

# A paid part is one order behind one door

A video made from a script needs voices, pictures and videos from services that cost money. The AI SDK sends a paid start
three times after a server error, our speech engines did the same, and none of them remembers what it asked for. So a
crash, two windows or an agent without a person could pay twice, or pay for something that nobody agreed to.

## Decision

1. **Every made part is one order**, one JSON file under `~/.genesis-tools/ai/media/orders/`, for every tool. Its recipe
   is a hash of the provider, the model and the ask with the content of its pictures. The same ask is the same order.
2. **`reserve()` in `src/utils/ai/media/gate.ts` is the one door to money.** Only it makes a `Permit`, and
   `Maker.start` takes nothing else. It is asked at every start, also after a crash and with the same key. Under one lock
   it checks a pure function, `admit()`: a known price, the limit, and a saved yes to exactly this ask at this price.
   Then it writes "sending" to the disk before anything leaves the Mac.
3. **The limit is 0 without a file, and it never fills up by itself.** "10" means 10 dollars from now on. An order whose
   end is not known holds the most that it can cost, however old it is.
4. **After a lost answer the provider's rule counts** (`nextStep()`): the same key for as many hours as the service
   remembers it, a search in the service's own list, or a person. Nothing else sends a second request.
5. **Only a person** sets the limit, says yes to a bill and settles an order whose end nobody knows (`person.ts`). The
   commands refuse an agent. A program on the same account that writes the files by hand cannot be stopped.
6. **A provider writes** its rows (`catalog/media/<provider>.ts`), a video model of the SDK or the description of its two
   calls (`restVideoModel`), and what a failure means (`ProviderPlugin.media`). It never writes the sending.

The table of crashes is a test with real processes (`crash.test.ts`: kill -9, SIGSTOP, a fake service that counts bills).

## Considered

- **A task name or a default for video.** Rejected: a paid model could be chosen by itself.
- **A limit for each month.** Rejected: an order that the limit had stopped would go out on the first of the next month
  with nobody there.
- **A yes with a sum for a whole video.** Rejected: an agent could buy what the person never saw.
- **The packages of the AI SDK for each provider.** Rejected for now: they retry, and some wait inside their call and name
  no id, so a crash would lose what was paid.

## Cost

A lost answer at xAI, BytePlus and ElevenLabs needs a person, because they name no key against a second bill. The gate
reads every order: 36 ms for 1,000 of them.

## Not covered

`ai.image`, chat, transcription and `tools say` still pay outside the orders, as before. The OpenAI and xAI accounts declare no `image`
capability, so `ai.image` cannot reach them: their pictures are made by orders only. No paid provider was tried with
a real account; the shapes are read from their documents of 2026-12-28.
