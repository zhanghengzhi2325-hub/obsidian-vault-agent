export interface SSEEvent {
  event?: string;
  data: string;
}

export interface SSEParser {
  push(chunk: string): void;
  flush(): void;
}

/**
 * Incremental Server-Sent Events parser safe across arbitrary UTF-8 chunk boundaries.
 * Handles LF and CRLF line endings, multiline `data:` fields, named `event:` headers,
 * and comment lines starting with `:`.
 */
export function createSSEParser(onEvent: (event: SSEEvent) => void): SSEParser {
  let buffer = "";
  let currentEvent: string | undefined;
  let dataLines: string[] = [];

  const dispatch = (): void => {
    if (dataLines.length === 0) {
      currentEvent = undefined;
      return;
    }
    const payload: SSEEvent = {
      data: dataLines.join("\n"),
    };
    if (currentEvent !== undefined) {
      payload.event = currentEvent;
    }
    currentEvent = undefined;
    dataLines = [];
    onEvent(payload);
  };

  const processLine = (rawLine: string): void => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line === "") {
      dispatch();
      return;
    }
    if (line.startsWith(":")) {
      return;
    }
    const colonIdx = line.indexOf(":");
    let field: string;
    let value: string;
    if (colonIdx === -1) {
      field = line;
      value = "";
    } else {
      field = line.slice(0, colonIdx);
      value = line.slice(colonIdx + 1);
      if (value.startsWith(" ")) {
        value = value.slice(1);
      }
    }

    if (field === "event") {
      currentEvent = value;
    } else if (field === "data") {
      dataLines.push(value);
    }
  };

  return {
    push(chunk: string): void {
      buffer += chunk;
      let newlineIdx = buffer.indexOf("\n");
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        processLine(line);
        newlineIdx = buffer.indexOf("\n");
      }
    },
    flush(): void {
      if (buffer.length > 0) {
        processLine(buffer);
        buffer = "";
      }
      dispatch();
    },
  };
}
