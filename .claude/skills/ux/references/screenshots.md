# Annotated before/after screenshots

The deliverable: a markdown note where every before/after pair says in one or two sentences what to look for, and
both images carry marks that show it. Red marks a real change. Amber marks what is not a change: different data, a
snapshot limit, or an expected change this shot cannot show. A before and an after are taken at different times, so
without marks a reader cannot tell a fix from a new row of data.

## 1. Take both sides the same way

- **Same command, same explicit size, same live data, one right after the other.** Hub: `GenesisTools --hub --mode <m>
  [--session <id>] --width 1440 --height 900 --snapshot-tree --snapshot <png>`. `--snapshot-tree` (the `--hub` face only,
  both sides) lets the report tell a layout change from other data. Never rely on a binary's default window.
- **Off screen, never the user's windows.** Settings: `GenesisTools --features --page <page id> --snapshot <png>` (needs
  the installed bundle). Widget: `bun scripts/native/widget-drive.ts record …` or `tools control capture` by window id.
- **One pane alone needs `--panes <name>`.** `--tab` only picks the focused pane of the session view.
- **Know what a snapshot cannot draw.** The hub and review `--snapshot` (`cacheDisplay`) drops Liquid Glass and
  everything under it; settings snapshots come from the window server and need Screen Recording. Before you call a
  blank area a snapshot limit, retake it with a longer `--snapshot-delay`, then with another theme.
- **Names:** `NN-<screen>-before.png` and `NN-<screen>-after.png` in one folder, with the capture command in a
  `capture.txt` beside them.

## 2. Write down what changed before you look

- The brief, the bug ids, the fix report and `git show --stat` give the list per pair: `<id>: <old>, now <new>, where on
  the screen`. The image cannot tell you what changed.
- **The image is the truth.** An expected change that the after does not show is "not visible here", never a red box
  where you hope it is. When the image contradicts the list, write the contradiction in the note: it may be a bug.
- When two icons differ, confirm their meaning in the code (the SF Symbol name) before you label them.
- For a colour or theme change, compare the mean colour of an empty region: a pixel diff read 0.15% mismatch while
  the empty background went from rgb 24,24,25 to 43,37,45.

## 3. Let the report mark the pairs

```bash
tools control report <folder of pairs> \
  --notes notes.json \
  --out <fresh folder> \
  --note <note>.md
```

`notes.json` holds the words per screen: `{"inbox": {"fix": "H12", "note": "The filter moved into the toolbar."}}`.
The report refuses a pair of two sizes, boxes the differences on both images, writes the note, `order.txt` and the
command that opens the pairs side by side in Preview. With both trees, red is a layout change and amber is data
only. **Without trees (web, widget, settings) every region is red**: say in `notes.json` which one is the change, or
mark that pair by hand. `tools control compare-tree a.png b.png` answers alone whether the layout changed (exit 0 no,
1 yes, 2 no usable tree). Details: the macos-control skill, `references/native-cli.md`, "Before/after reports".

Then read every annotated image against your list: each item has a mark on both sides or a "not visible here".

## 4. Mark by hand what the report cannot say

For a pair without trees on different data, an effect whose cause sits elsewhere, a filmstrip or a single picture.

**Measure, never guess.** Coordinates are natural image pixels, and Read shows an image wider than about 2000 px scaled
down. Crop the region into a new file (at most 1600 px wide), lay a grid over the crop, and read the labels:

```bash
# sips -c <height> <width> --cropOffset <y> <x>; never a 0 in --cropOffset (it returns the centre crop), use 1
sips -c 600 1200 --cropOffset 400 2600 after.png --out crop.png
tools control draw crop.png --out crop-grid.png \
  --annotate '{"annotations":[{"kind":"grid","step":100,"originOffset":{"x":2600,"y":400}}]}'
```

`originOffset` makes the labels absolute. Step 100 for a crop whose shorter side is 600 px or more, 50 from 300 px, 25
below. Then draw one plan per image (`tools control draw <image> --annotate <plan.json> --out <annotated.png>`):

```json
{"preset":"review-red","annotations":[
  {"kind":"highlight","rect":{"x":690,"y":78,"w":62,"h":56},"style":{"strokeWidth":8},
   "label":{"text":"H19: gear for settings","position":"bottom-left","style":{"fontSize":40}}},
  {"kind":"highlight","rect":{"x":1500,"y":940,"w":420,"h":110},
   "style":{"stroke":"#ffb020","fill":"rgba(255,176,32,0.10)","strokeWidth":8},
   "label":{"text":"data only: nothing uncommitted now","position":"bottom","style":{"bg":"#ffb020","fg":"#111111","fontSize":40}}},
  {"kind":"arrow","from":{"x":2200,"y":30},"to":{"x":2330,"y":30},"style":{"strokeWidth":6}},
  {"kind":"label","at":{"x":1700,"y":10},"text":"H12: not visible here","style":{"bg":"#ffb020","fg":"#111111","fontSize":40}}
]}
```

Other kinds: `box`, `ellipse`, `blur` (secrets, other people's emails), `crop` (applied last).

- **Red:** the defect on the before and the fixed spot on the after, with the same id: `<id>: <what is true on this
  side>`. When the change is an effect, box the control that causes it and name the effect.
- **Amber, with fixed words:** "data only: <what>", "snapshot limit: <what>", "<id> <what>: not visible here". At most
  two per image.
- **Size to the image width:** over 2600 px strokeWidth 8 and fontSize 40; from 1200 px 5 and 24; below 3 and 16.
- **The box sits about 6 px around its element; the chip covers nothing.** Near the image's top or bottom edge a label
  is pushed inside its box: use the other side, or a `label` chip in empty space with an `arrow`.
- Over a blank (transparent) area use `"fill":"rgba(0,0,0,0)"`: a wash turns into a solid block in some viewers.
- About five marks per image: merge items that sit in one area into one box, never drop one.

## 5. Check the images and the note

- Read each annotated PNG, a 2x one in crops at 1:1. Every box sits on its element and every label is readable. The
  originals are unchanged (`shasum`).
- The note has a header (what the pairs cover, the legend, why data differs, what could not be shown), then per pair:
  what to look for, the two images in one two-column table row, and one line for each id with its meaning and commit.
- Every embed path is relative to the note and resolves. An image size suffix (`![a|50](…)`) inside a table row splits
  the cell at its `|`.
- To flip between variants of one screen in Preview, name them `<screen>-1-…`, `<screen>-2-…` in a fresh folder and open
  them in one call: `tr '\n' '\0' < order.txt | xargs -0 open -a Preview`.
