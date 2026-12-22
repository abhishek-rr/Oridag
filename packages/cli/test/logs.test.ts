import { describe, expect, it, vi } from "vitest";
import { OridagClient } from "@oridag/daemon";
import { showLogs } from "../src/logs.js";

function streamFixture() {
  const client = new OridagClient("unused");
  const stop = vi.fn();
  const line = { ts: 100, kind: "message", text: "same", position: 1 };
  const steps = [{ stepId: "step", attempts: [{ id: "attempt", status: "running" }] }];
  const get = vi.spyOn(client, "get").mockResolvedValueOnce({ steps }).mockResolvedValueOnce({ steps });
  const events = vi.spyOn(client, "events");
  const lines: string[] = [];
  const follow = () => showLogs(client, "run", "step", true, true, text => lines.push(text));
  return { stop, line, get, events, lines, follow };
}

describe("logs --follow handoff", () => {
  it("skips overlapping history before and after HTTP returns, keeping identical lines at other positions", async () => {
    const { stop, line, get, events, lines, follow } = streamFixture();
    get.mockResolvedValueOnce([line]);
    events.mockImplementation((emit, options) => {
      const send = (event: string, payload: object) => emit({
        event, data: { seq: 0, type: event, ts: 100, data: { attemptId: "attempt", ...payload } },
      });
      options?.onOpen?.();
      send("attempt.output", { event: line });
      setImmediate(() => {
        send("attempt.output", { event: line });
        send("attempt.output", { event: { ...line, position: 2 } });
        send("attempt.updated", { status: "succeeded" });
      });
      return stop;
    });
    await follow();
    expect(lines.map(text => JSON.parse(text).position)).toEqual([1, 2]);
    expect(stop).toHaveBeenCalledOnce();
  });

  it("prints legacy unpositioned output and terminates with a reported disconnection", async () => {
    const { stop, get, events, lines, follow } = streamFixture();
    const event = { ts: 100, kind: "message", text: "old daemon" };
    get.mockResolvedValueOnce([event]);
    events.mockImplementation((emit, options) => {
      options?.onOpen?.();
      emit({ event: "attempt.output", data: { seq: 0, type: "attempt.output", ts: 100, data: { attemptId: "attempt", event } } });
      setImmediate(() => options?.onError?.(new Error("event stream closed")));
      return stop;
    });
    await expect(follow()).rejects.toThrow("event stream closed");
    expect(lines).toEqual([JSON.stringify(event)]);
    expect(stop).toHaveBeenCalledOnce();
  });
});
