import { BerError, TAG_SEQUENCE, elementSize } from './ber.js';

/**
 * Cuts a byte stream into whole LDAPMessages.
 *
 * Every LDAPMessage is a SEQUENCE, so the first byte of each must be 0x30;
 * anything else (an HTTP request sent to the wrong port, random bytes) is
 * refused at the first byte rather than after buffering whatever length the
 * garbage happens to claim. A declared length above `maxMessageBytes` is
 * refused on the header, before its content arrives.
 */
export class MessageFramer {
  private buffer: Buffer = Buffer.alloc(0);

  constructor(private readonly maxMessageBytes: number) {}

  /** True while part of a message is buffered and waiting for the rest. */
  get pending(): boolean {
    return this.buffer.length > 0;
  }

  /** Appends bytes; returns every message now complete. Throws BerError on bad framing. */
  push(chunk: Buffer): Buffer[] {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    const messages: Buffer[] = [];
    for (;;) {
      if (this.buffer.length === 0) break;
      if (this.buffer[0] !== TAG_SEQUENCE) throw new BerError('message does not start with a SEQUENCE');
      const size = elementSize(this.buffer, this.maxMessageBytes);
      if (size === null) {
        // Header incomplete: a length can claim at most 6 header bytes.
        if (this.buffer.length > this.maxMessageBytes) throw new BerError('message too large');
        break;
      }
      messages.push(Buffer.from(this.buffer.subarray(0, size)));
      this.buffer = this.buffer.subarray(size);
    }
    return messages;
  }
}
