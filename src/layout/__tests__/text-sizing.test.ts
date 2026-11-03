/**
 * Box sizing from label text.
 *
 * The property that matters is simple and is asserted everywhere below: whatever box comes
 * back, the label must FIT in it. A box that clips its caption is unreadable however well
 * it is positioned, and that was the state before this existed.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { sizeForLabel, countWrappedLines, grownToLabel, isFixedGlyph, DEFAULT_TEXT_SIZING } from "../text-sizing.js";

const R = DEFAULT_TEXT_SIZING;

/** Characters the box can actually show at the size returned. */
function capacity(width: number, height: number): number {
  const perLine = Math.floor((width - R.paddingX) / R.charWidth);
  const lines = Math.floor((height - R.paddingY) / R.lineHeight);
  return perLine * lines;
}

describe("countWrappedLines", () => {
  it("keeps a short label on one line", () => {
    assert.equal(countWrappedLines("FREQ_001", 200, R.charWidth), 1);
  });

  it("wraps on word boundaries", () => {
    // 5 words of 5 chars; a 12-char line holds two per line ("aaaaa aaaaa" = 11)
    assert.equal(countWrappedLines("aaaaa aaaaa aaaaa aaaaa", 12 * R.charWidth, R.charWidth), 2);
  });

  it("breaks a word longer than the line rather than overflowing", () => {
    assert.ok(countWrappedLines("x".repeat(60), 10 * R.charWidth, R.charWidth) >= 6);
  });

  it("treats an empty label as one line", () => {
    assert.equal(countWrappedLines("", 100, R.charWidth), 1);
  });
});

describe("sizeForLabel", () => {
  it("never returns less than the minimum", () => {
    const s = sizeForLabel("");
    assert.equal(s.width, R.minWidth);
    assert.equal(s.height, R.minHeight);
  });

  it("never exceeds the maximum width", () => {
    const s = sizeForLabel("x".repeat(2000));
    assert.ok(s.width <= R.maxWidth, `${s.width} > ${R.maxWidth}`);
  });

  it("fits the label — the whole point", () => {
    const labels = [
      "FREQ_001",
      "UC-03 Bookings - Cancellation of a confirmed meeting-room booking by the organiser",
      "FR-28 - The system allows moving a confirmed booking to another free meeting room (in the same building) when the original room was taken out of service on that day",
    ];
    for (const label of labels) {
      const s = sizeForLabel(label);
      assert.ok(
        capacity(s.width, s.height) >= label.length,
        `"${label.slice(0, 30)}…" (${label.length} chars) does not fit in ${s.width}x${s.height}`
      );
    }
  });

  it("grows with the label instead of returning one constant", () => {
    const small = sizeForLabel("FREQ_001");
    const large = sizeForLabel("x ".repeat(80));
    assert.ok(large.width * large.height > small.width * small.height);
  });

  it("prefers landscape boxes", () => {
    // A caption long enough to need several lines should still be wider than tall.
    const s = sizeForLabel("Systém umožní pridelenie aktivovanej vstupnej karty pracovníkovi");
    assert.ok(s.width > s.height, `${s.width}x${s.height} is portrait`);
  });

  it("is deterministic", () => {
    const label = "UC-10 Bookings - Registration of an external guest in the system";
    assert.deepEqual(sizeForLabel(label), sizeForLabel(label));
  });

  it("honours a deployment's own metrics", () => {
    const wide = sizeForLabel("some label here", { ...R, maxWidth: 500, minWidth: 400 });
    assert.ok(wide.width >= 400);
  });
});

describe("isFixedGlyph", () => {
  it("marks shapes whose caption renders outside them", () => {
    for (const t of ["Event", "Decision", "Actor"]) assert.ok(isFixedGlyph(t));
  });

  it("leaves ordinary boxes to be text-sized", () => {
    for (const t of ["Requirement", "UseCase", "Activity", "Class"]) assert.ok(!isFixedGlyph(t));
  });
});

describe("grownToLabel", () => {
  const rules = DEFAULT_TEXT_SIZING;

  it("grows a kept box until the stereotype and the name fit (a C4 run's 90×42 box)", () => {
    const grown = grownToLabel({ width: 90, height: 42 }, "Kalendárový systém", "External Software System", rules);
    const keyword = "«External Software System»";
    assert.ok(grown.width >= keyword.length * rules.charWidth + rules.paddingX, `width ${grown.width}`);
    const usable = grown.width - rules.paddingX;
    const lines = countWrappedLines(keyword, usable, rules.charWidth) + countWrappedLines("Kalendárový systém", usable, rules.charWidth);
    assert.ok(grown.height >= lines * rules.lineHeight + rules.paddingY, `height ${grown.height}`);
  });

  it("never shrinks a box that already holds its caption", () => {
    assert.deepEqual(grownToLabel({ width: 400, height: 200 }, "Web UI", "Container", rules), { width: 400, height: 200 });
  });

  it("names a profile stereotype by its short name, as EA draws it", () => {
    const qualified = grownToLabel({ width: 10, height: 10 }, "X", "ArchiMate3::ArchiMate_ApplicationComponent", rules);
    const short = grownToLabel({ width: 10, height: 10 }, "X", "ArchiMate_ApplicationComponent", rules);
    assert.deepEqual(qualified, short);
  });

  it("widens no further than maxWidth: beyond it the caption wraps and the box grows down", () => {
    const word = "x".repeat(100);   // one unbreakable word, wider than maxWidth
    const grown = grownToLabel({ width: 90, height: 42 }, word, undefined, rules);
    assert.equal(grown.width, rules.maxWidth);
    const lines = countWrappedLines(word, rules.maxWidth - rules.paddingX, rules.charWidth);
    assert.ok(lines > 2 && grown.height >= lines * rules.lineHeight + rules.paddingY, `height ${grown.height}`);
  });
});
