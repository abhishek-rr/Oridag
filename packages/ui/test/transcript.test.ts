import { expect, it } from "vitest";
import { appendOutput, mergeTranscript } from "../src/transcript";

const line = (position: number) => ({ position, ts: 1234, text: "same", kind: "message" });

it("keeps live output that arrived during a history request and ignores late duplicates", () => {
  const lines = mergeTranscript([line(1), line(2)], [line(2), line(3)]);
  expect(lines).toEqual([line(1), line(2), line(3)]);
  expect(appendOutput(lines, line(2))).toEqual(lines);
  expect(mergeTranscript([line(3), line(4), line(5)], lines)).toEqual([line(3), line(4), line(5)]);
});

it("caps live transcript size and reconciles older daemons without positions", () => {
  const lines = appendOutput(Array.from({ length: 5000 }, (_, i) => line(i + 1)), line(5001));
  expect(lines).toHaveLength(5000);
  expect(lines[0].position).toBe(2);
  const old = { ts: 1, kind: "message", text: "old" };
  expect(mergeTranscript([old], [old, { ...old, text: "new" }]).map(l => l.text)).toEqual(["old", "new"]);
});
