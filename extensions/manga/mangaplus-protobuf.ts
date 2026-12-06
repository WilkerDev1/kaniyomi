type Field = number | Uint8Array;
const textDecoder = new TextDecoder();

/** Read the scalar and nested-message fields used by MANGA Plus's web API. */
export class MangaPlusMessage {
  private readonly fields = new Map<number, Field[]>();

  constructor(bytes: Uint8Array) {
    let offset = 0;

    function varint(): number {
      let value = 0;
      for (let shift = 0; shift < 70 && offset < bytes.length; shift += 7) {
        const byte = bytes[offset++];
        value += (byte & 0x7f) * 2 ** shift;
        if (byte < 128) return value;
      }
      throw new Error('Invalid MANGA Plus protobuf varint');
    }

    while (offset < bytes.length) {
      const tag = varint();
      const fieldNumber = tag >>> 3;
      const wireType = tag & 7;
      if (!fieldNumber) throw new Error('Invalid MANGA Plus protobuf field');
      if (wireType === 0) {
        this.add(fieldNumber, varint());
      } else if (wireType === 2) {
        const length = varint();
        const end = offset + length;
        if (end > bytes.length) throw new Error('Truncated MANGA Plus protobuf field');
        this.add(fieldNumber, bytes.subarray(offset, end));
        offset = end;
      } else if (wireType === 1 || wireType === 5) {
        offset += wireType === 1 ? 8 : 4;
        if (offset > bytes.length) throw new Error('Truncated MANGA Plus protobuf field');
      } else {
        throw new Error(`Unsupported MANGA Plus protobuf wire type ${wireType}`);
      }
    }
  }

  private add(field: number, value: Field): void {
    const entries = this.fields.get(field);
    if (entries) entries.push(value);
    else this.fields.set(field, [value]);
  }

  number(field: number): number {
    const value = this.fields.get(field)?.[0];
    return typeof value === 'number' ? value : 0;
  }

  text(field: number): string {
    const value = this.fields.get(field)?.[0];
    return value instanceof Uint8Array ? textDecoder.decode(value) : '';
  }

  message(field: number): MangaPlusMessage | undefined {
    const value = this.fields.get(field)?.[0];
    return value instanceof Uint8Array ? new MangaPlusMessage(value) : undefined;
  }

  messages(field: number): MangaPlusMessage[] {
    return (this.fields.get(field) ?? []).flatMap((value) =>
      value instanceof Uint8Array ? [new MangaPlusMessage(value)] : [],
    );
  }
}
