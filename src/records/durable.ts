import { closeSync, fsyncSync, openSync, renameSync, writeSync } from 'node:fs';

/** The mode of every file the maker keeps: the user alone reads and writes it. */
export const FILE_MODE = 0o600;

/** Writes every byte to an open file, however many calls it takes, then flushes the file to disk. */
export function writeAllAndFlush(fd: number, data: string | Uint8Array): void {
  const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
  let done = 0;
  while (done < bytes.length) done += writeSync(fd, bytes, done, bytes.length - done);
  fsyncSync(fd);
}

/** Appends one line to a file and flushes it to disk before returning. */
export function appendDurably(path: string, line: string): void {
  const fd = openSync(path, 'a', FILE_MODE);
  try {
    writeAllAndFlush(fd, line);
  } finally {
    closeSync(fd);
  }
}

/** Writes a whole file under a temporary name beside it, flushed to disk, then renames it into place. */
export function writeWholeFile(path: string, data: string | Uint8Array): void {
  const temporary = `${path}.tmp-${process.pid}`;
  const fd = openSync(temporary, 'w', FILE_MODE);
  try {
    writeAllAndFlush(fd, data);
  } finally {
    closeSync(fd);
  }
  renameSync(temporary, path);
}
