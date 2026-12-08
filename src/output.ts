const TRUNCATION_MARKER = Buffer.from("\n...[truncated]...\n");

export class BoundedOutput {
  private readonly limit: number;
  private readonly headLimit: number;
  private readonly tailLimit: number;
  private all = Buffer.alloc(0);
  private head = Buffer.alloc(0);
  private tail = Buffer.alloc(0);
  private byteCount = 0;
  private wasTruncated = false;

  constructor(limit: number) {
    this.limit = limit;
    const contentLimit = Math.max(0, limit - TRUNCATION_MARKER.length);
    this.headLimit = Math.ceil(contentLimit / 2);
    this.tailLimit = Math.floor(contentLimit / 2);
  }

  get truncated(): boolean {
    return this.wasTruncated;
  }

  value(): string {
    if (!this.wasTruncated) return this.all.toString("utf8");
    return Buffer.concat([this.head, TRUNCATION_MARKER, this.tail]).toString(
      "utf8",
    );
  }

  add(chunk: Buffer): void {
    this.byteCount += chunk.length;
    if (!this.wasTruncated && this.byteCount <= this.limit) {
      this.all = Buffer.concat([this.all, chunk]);
      return;
    }
    if (!this.wasTruncated) {
      const combined = Buffer.concat([this.all, chunk]);
      this.head = combined.subarray(0, this.headLimit);
      this.tail = combined.subarray(
        Math.max(this.headLimit, combined.length - this.tailLimit),
      );
      this.all = Buffer.alloc(0);
      this.wasTruncated = true;
      return;
    }
    this.tail = Buffer.concat([this.tail, chunk]).subarray(-this.tailLimit);
  }
}
