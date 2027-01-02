// The types of workerd leave this method of Node out.
const { ReadableStream: Stream } = globalThis as unknown as {
  ReadableStream: { from(chunks: Iterable<unknown>): ReadableStream };
};
/** A stream of these chunks. A rejected promise among them breaks it. */
export const streamOf = (chunks: Iterable<unknown>) => Stream.from(chunks);
