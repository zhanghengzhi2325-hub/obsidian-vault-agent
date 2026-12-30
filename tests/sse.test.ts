import { describe, expect, it } from "vitest";
import { createSSEParser, type SSEEvent } from "../src/providers/sse";

describe("createSSEParser", () => {
  it("parses events split across arbitrary chunk boundaries and CRLF", () => {
    const events: SSEEvent[] = [];
    const parser = createSSEParser((ev) => events.push(ev));

    parser.push("event: step.de");
    parser.push('lta\r\ndata: {"text":"hel');
    parser.push('lo"}\r\n\r\n: keepalive\r\n');
    parser.push('data: {"text":"world"}\n\n');
    parser.flush();

    expect(events).toEqual([
      { event: "step.delta", data: '{"text":"hello"}' },
      { data: '{"text":"world"}' },
    ]);
  });

  it("joins multiline data fields and flushes trailing event without blank line", () => {
    const events: SSEEvent[] = [];
    const parser = createSSEParser((ev) => events.push(ev));

    parser.push("data: line1\ndata: line2\n\ndata: trailing");
    parser.flush();

    expect(events).toEqual([
      { data: "line1\nline2" },
      { data: "trailing" },
    ]);
  });
});
