// GENERATED FILE - DO NOT EDIT.
//
// Copied from the shared sources (@westyx-nexus/sdk-internal v0.23.1), which
// are where this file is written and tested. Editing it here would create a
// second version of the client - the exact problem the shared sources
// exist to prevent - and the integrity job in this repository's pipeline would
// fail.
//
// To change it: edit src/sse.ts in the sdk/internal repository, run
// `node scripts/sync-to-sdks.mjs`, and commit the result in every target.

/**
 * The part of an `text/event-stream` parser this SDK acts on: line splitting and the `event`
 * field, per WHATWG HTML 9.2.6. `data`, `id` and `retry` carry nothing the client uses.
 */
export class SseLineParser {
  readonly #dispatch: (type: string) => void;
  #pending = '';
  #eventType = '';
  /** A chunk ended in CR, so an LF opening the next chunk belongs to the same line end. */
  #skipLeadingLf = false;

  /** `dispatch` receives the event type each time a blank line dispatches a typed event. */
  constructor(dispatch: (type: string) => void) {
    this.#dispatch = dispatch;
  }

  /** Characters held for a line that has not ended yet. */
  get bufferedChars(): number {
    return this.#pending.length;
  }

  /** Feeds decoded text. Lines may end in CRLF, LF or a lone CR. */
  push(chunk: string): void {
    let text = chunk;
    if (this.#skipLeadingLf && text.startsWith('\n')) text = text.slice(1);
    this.#skipLeadingLf = false;

    let lineStart = 0;
    for (let index = 0; index < text.length; index++) {
      const ch = text.codePointAt(index);
      if (ch !== 0x0a && ch !== 0x0d) continue;

      const line = this.#pending + text.slice(lineStart, index);
      this.#pending = '';
      this.#applyLine(line);

      if (ch === 0x0d) {
        if (index + 1 === text.length) this.#skipLeadingLf = true;
        else if (text.codePointAt(index + 1) === 0x0a) index += 1;
      }
      lineStart = index + 1;
    }
    this.#pending += text.slice(lineStart);
  }

  #applyLine(line: string): void {
    if (line === '') {
      const type = this.#eventType;
      this.#eventType = '';
      if (type !== '') this.#dispatch(type);
      return;
    }
    if (line.startsWith(':')) return;

    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') this.#eventType = value;
  }
}
