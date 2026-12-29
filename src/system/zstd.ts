import zlib from 'node:zlib';

/** Decompresses one zstd frame, throwing when the result would be larger than `maxOutputLength` bytes. */
export type ZstdDecompress = (data: Uint8Array, maxOutputLength: number) => Buffer;

/**
 * zstd from node:zlib (Node 22.15+ and 23.8+), or undefined on a Node.js that has none. Read from the default
 * export: a named import of zstdDecompressSync stops the whole CLI from loading on an older Node.js.
 */
export const zstdDecompress: ZstdDecompress | undefined =
  typeof zlib.zstdDecompressSync === 'function'
    ? (data, maxOutputLength) => zlib.zstdDecompressSync(data, { maxOutputLength })
    : undefined;
