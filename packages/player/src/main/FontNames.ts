import type { MatroskaAttachment } from "./Matroska";
import type { MediaReader } from "./MediaReader";

const MAX_NAME_TABLE_BYTES = 256 * 1024;
const INTERESTING_NAME_IDS = new Set([1, 4, 6, 16]);

function decodeNameString(buf: Buffer, platformId: number, encodingId: number): string | null {
  if (buf.length === 0) return null;
  if (platformId === 0 || (platformId === 3 && (encodingId === 1 || encodingId === 10))) {
    if (buf.length < 2) return null;
    const swapped = Buffer.allocUnsafe(buf.length & ~1);
    for (let i = 0; i < swapped.length; i += 2) {
      swapped[i] = buf[i + 1] ?? 0;
      swapped[i + 1] = buf[i] ?? 0;
    }
    return swapped.toString("utf16le");
  }
  if (platformId === 1 && encodingId === 0) return buf.toString("latin1");
  return null;
}

async function readSfntFontNames(
  reader: MediaReader,
  baseOffset: number,
  fontOffset: number,
  dataSize: number,
  names: Set<string>,
  signal: AbortSignal,
): Promise<boolean> {
  if (fontOffset + 12 > dataSize) return false;
  const header = await reader.readExact(baseOffset + fontOffset, 12, signal);
  if (!header) return false;
  const tag = header.readUInt32BE(0);
  if (tag !== 0x00010000 && tag !== 0x4f54544f && tag !== 0x74727565) return false;
  const numTables = header.readUInt16BE(4);
  if (numTables === 0 || numTables > 128) return false;
  const dirBytes = numTables * 16;
  if (fontOffset + 12 + dirBytes > dataSize) return false;
  const dir = await reader.readExact(baseOffset + fontOffset + 12, dirBytes, signal);
  if (!dir) return false;
  let nameOffset = -1;
  let nameLength = 0;
  for (let i = 0; i < numTables; i++) {
    const pos = i * 16;
    if (dir.toString("ascii", pos, pos + 4) === "name") {
      nameOffset = dir.readUInt32BE(pos + 8);
      nameLength = dir.readUInt32BE(pos + 12);
      break;
    }
  }
  if (nameOffset < 0 || nameLength < 6 || nameLength > MAX_NAME_TABLE_BYTES) return false;
  if (nameOffset + nameLength > dataSize) return false;
  const table = await reader.readExact(baseOffset + nameOffset, nameLength, signal);
  if (!table) return false;
  const count = table.readUInt16BE(2);
  const stringOffset = table.readUInt16BE(4);
  if (stringOffset > table.length) return false;
  for (let i = 0; i < count; i++) {
    const rec = 6 + i * 12;
    if (rec + 12 > table.length) break;
    const platformId = table.readUInt16BE(rec);
    const encodingId = table.readUInt16BE(rec + 2);
    const nameId = table.readUInt16BE(rec + 6);
    if (!INTERESTING_NAME_IDS.has(nameId)) continue;
    const length = table.readUInt16BE(rec + 8);
    const offset = table.readUInt16BE(rec + 10);
    const start = stringOffset + offset;
    const end = start + length;
    if (end > table.length || length === 0) continue;
    const decoded = decodeNameString(table.subarray(start, end), platformId, encodingId);
    if (decoded) {
      const normalized = normalizeFontName(decoded);
      if (normalized) names.add(normalized);
    }
  }
  return names.size > 0;
}

export function normalizeFontName(name: string): string {
  return name.trim().replace(/^@/u, "").toLowerCase();
}

/**
 * Reads only the TrueType/OpenType `name` table of an embedded font attachment
 * (a few kilobytes) so unused multi-megabyte fonts never need to be read into memory.
 */
export async function readAttachmentFontNames(
  reader: MediaReader,
  attachment: MatroskaAttachment,
  signal: AbortSignal,
): Promise<ReadonlySet<string> | null> {
  const { dataOffset, dataSize } = attachment;
  if (dataSize < 12) return null;
  const magic = await reader.readExact(dataOffset, 12, signal);
  if (!magic) return null;
  const names = new Set<string>();
  const stem = normalizeFontName(attachment.filename.replace(/\.[^.]+$/u, ""));
  if (stem) names.add(stem);
  const tag = magic.toString("ascii", 0, 4);
  if (tag === "ttcf") {
    const count = Math.min(magic.readUInt32BE(8), 32);
    if (count === 0 || 12 + count * 4 > dataSize) return null;
    const offsets = await reader.readExact(dataOffset + 12, count * 4, signal);
    if (!offsets) return null;
    let parsed = false;
    for (let i = 0; i < count; i++) {
      const fontOffset = offsets.readUInt32BE(i * 4);
      if (await readSfntFontNames(reader, dataOffset, fontOffset, dataSize, names, signal))
        parsed = true;
    }
    return parsed ? names : null;
  }
  const ok = await readSfntFontNames(reader, dataOffset, 0, dataSize, names, signal);
  return ok ? names : null;
}

/** Extracts normalized font family names referenced by an ASS script's `[V4+ Styles]` section. */
export function assHeaderFontNames(header: string): Set<string> {
  const names = new Set<string>();
  let inStyles = false;
  let fontCol = 1;
  for (const raw of header.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("[")) {
      inStyles = /^\[v4\+? styles\]$/iu.test(line);
      continue;
    }
    if (!inStyles) continue;
    if (/^format:/iu.test(line)) {
      const cols = line
        .slice(line.indexOf(":") + 1)
        .split(",")
        .map((c) => c.trim().toLowerCase());
      const idx = cols.indexOf("fontname");
      if (idx >= 0) fontCol = idx;
      continue;
    }
    if (/^style:/iu.test(line)) {
      const cols = line.slice(line.indexOf(":") + 1).split(",");
      const name = cols[fontCol];
      if (name) {
        const normalized = normalizeFontName(name);
        if (normalized) names.add(normalized);
      }
    }
  }
  return names;
}

/** Extracts normalized font names from `{\fn...}` override tags in an ASS Dialogue line. */
export function assDialogueFontNames(dialogue: string): string[] {
  if (!dialogue.includes("\\fn")) return [];
  const found: string[] = [];
  for (const match of dialogue.matchAll(/\\fn([^\\}\r\n]+)/gu)) {
    const raw = match[1];
    if (!raw) continue;
    const normalized = normalizeFontName(raw);
    if (normalized) found.push(normalized);
  }
  return found;
}
