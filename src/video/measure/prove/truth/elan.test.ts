import { expect, test } from "bun:test";
import { elanLayers } from "./elan";

const FILE = `<ANNOTATION_DOCUMENT><TIME_ORDER>
  <TIME_SLOT TIME_SLOT_ID="ts1" TIME_VALUE="1500"/><TIME_SLOT TIME_SLOT_ID="ts2" TIME_VALUE="4000"/>
</TIME_ORDER>
<TIER TIER_ID="Empty"/>
<TIER LINGUISTIC_TYPE_REF="said" TIER_ID="Guest_verbal"><ANNOTATION>
  <ALIGNABLE_ANNOTATION ANNOTATION_ID="a1" TIME_SLOT_REF1="ts1" TIME_SLOT_REF2="ts2">
    <ANNOTATION_VALUE>It is &quot;red&quot; &amp;amp; round </ANNOTATION_VALUE>
  </ALIGNABLE_ANNOTATION></ANNOTATION></TIER>
<TIER PARENT_REF="Guest_verbal" TIER_ID="Guest_Head"><ANNOTATION>
  <REF_ANNOTATION ANNOTATION_ID="a2" ANNOTATION_REF="a1"><ANNOTATION_VALUE>Nod</ANNOTATION_VALUE></REF_ANNOTATION>
</ANNOTATION></TIER>
</ANNOTATION_DOCUMENT>`;

test("the notes of each layer have their times, also a note on another note", () => {
    const layers = elanLayers(FILE);
    expect(layers.get("Guest_verbal")).toEqual([{ fromSec: 1.5, toSec: 4, text: 'It is "red" &amp; round' }]);
    expect([...layers.keys()]).toEqual(["Guest_verbal", "Guest_Head"]);
    expect(layers.get("Guest_Head")).toEqual([{ fromSec: 1.5, toSec: 4, text: "Nod" }]);
});
