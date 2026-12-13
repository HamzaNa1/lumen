import type { MediaFile } from "../media-store/MediaFile";

const PAGE_BYTES = 64 * 1024;

export class MediaReader {
  readonly size: number;
  private pageStart = 0;
  private page: Buffer = Buffer.alloc(0);

  constructor(private readonly file: MediaFile) {
    this.size = file.spec.sizeBytes;
  }

  async read(offset: number, length: number, signal: AbortSignal): Promise<Buffer> {
    if (length <= 0) return Buffer.alloc(0);
    if (offset < 0 || offset >= this.size) return Buffer.alloc(0);
    const end = Math.min(this.size, offset + length);
    const wanted = end - offset;
    if (offset >= this.pageStart && end <= this.pageStart + this.page.length)
      return this.page.subarray(offset - this.pageStart, end - this.pageStart);
    if (wanted <= PAGE_BYTES) {
      const fetchEnd = Math.min(this.size, offset + PAGE_BYTES);
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of this.file.read(offset, fetchEnd, signal, { prefetch: false })) {
        chunks.push(chunk);
        total += chunk.length;
        if (total >= wanted) break;
      }
      this.pageStart = offset;
      this.page = chunks.length === 1 ? (chunks[0] ?? Buffer.alloc(0)) : Buffer.concat(chunks);
      return this.page.subarray(0, Math.min(wanted, this.page.length));
    }
    const chunks: Buffer[] = [];
    for await (const chunk of this.file.read(offset, end, signal, { prefetch: false }))
      chunks.push(chunk);
    return chunks.length === 1 ? (chunks[0] ?? Buffer.alloc(0)) : Buffer.concat(chunks);
  }

  async readExact(offset: number, length: number, signal: AbortSignal): Promise<Buffer | null> {
    if (offset < 0 || offset + length > this.size) return null;
    const data = await this.read(offset, length, signal);
    return data.length === length ? data : null;
  }

  stream(start: number, end: number, signal: AbortSignal): AsyncGenerator<Buffer> {
    return this.file.read(start, Math.min(this.size, end), signal);
  }
}
