// Turns noisy OCR text (read off a cropped region of a WorshipTools
// Presenter window/screen capture) into a verse from the user's own
// imported Bible version — matched by reference only, never by the OCR'd
// verse body itself, since a reference like "Jean 3:16" is short and far
// less likely to be misread than a full sentence.
import { ImportedVerse, extractBookNames } from "./bibleParse";
import { referenceFor } from "./verseReference";
import { normalizeForSearch } from "./textNormalize";

export interface DetectedVerse {
  reference: string;
  text: string;
}

function cleanOcrText(raw: string): string {
  return raw
    .replace(/\n+/g, " ")
    .replace(/[|_~`]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export interface ParsedOcrReference {
  book: string;
  chapter: number;
  verse: number;
  // Whatever was found in parentheses right after the verse number (e.g.
  // "LSG", "Martin 1744") — WorshipTools prints the translation there.
  // Not normalized/validated against anything here; the caller decides
  // whether it matches one of the user's imported versions.
  versionLabel: string | null;
}

// Looks for "<chapter><separator><verse>" immediately after a known book
// name inside the (cleaned, normalized) OCR text, tolerating a little OCR
// noise between the book name and the digits (misread punctuation, a
// stray character) as well as a dropped/extra space inside multi-word
// book names (e.g. "1corinthiens" for "1 Corinthiens"). Longer book names
// are tried first so "1 Corinthiens" wins over a shorter false match.
export function parseOcrReference(ocrText: string, bookNames: string[]): ParsedOcrReference | null {
  const cleaned = cleanOcrText(ocrText);
  if (!cleaned || bookNames.length === 0) return null;
  const normalizedText = normalizeForSearch(cleaned);

  const sorted = [...bookNames].sort((a, b) => b.length - a.length);
  for (const book of sorted) {
    const normalizedBook = normalizeForSearch(book);
    const flexiblePattern = normalizedBook.split(" ").map(escapeRegExp).join("\\s*");
    const match = normalizedText.match(new RegExp(flexiblePattern));
    if (!match || match.index === undefined) continue;
    const endIdx = match.index + match[0].length;
    const after = normalizedText.slice(endIdx, endIdx + 12);
    const m = after.match(/^\D{0,3}(\d{1,3})\D{1,3}(\d{1,3})/);
    if (!m) continue;
    const chapter = parseInt(m[1], 10);
    const verse = parseInt(m[2], 10);
    if (Number.isNaN(chapter) || Number.isNaN(verse)) continue;

    const tailStart = endIdx + (m.index ?? 0) + m[0].length;
    const tail = normalizedText.slice(tailStart, tailStart + 40);
    const versionMatch = tail.match(/\(([^)]{1,24})\)/);
    const versionLabel = versionMatch ? versionMatch[1].trim() : null;

    return { book, chapter, verse, versionLabel };
  }
  return null;
}

function levenshtein(a: string, b: string): number {
  const rows = a.length + 1;
  const cols = b.length + 1;
  const d: number[][] = Array.from({ length: rows }, (_, i) => [i, ...Array(cols - 1).fill(0)]);
  for (let j = 0; j < cols; j++) d[0][j] = j;
  for (let i = 1; i < rows; i++) {
    for (let j = 1; j < cols; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
    }
  }
  return d[rows - 1][cols - 1];
}

// Resolves a parsed reference against one version's verses: an exact
// match first, and — since single-digit OCR slips (5/8, 1/7, a dropped
// digit...) are the main source of remaining misses once the right book
// and roughly the right numbers are already identified — a fuzzy fallback
// within the same book, corrected only when exactly one existing verse is
// unambiguously the closest match to what was read (never guessed between
// two equally-likely candidates, and never off by more than one edit).
export function resolveReference(parsed: ParsedOcrReference, verses: ImportedVerse[]): DetectedVerse | null {
  const exactTarget = normalizeForSearch(referenceFor(parsed.book, parsed.chapter, parsed.verse));
  const exact = verses.find((v) => normalizeForSearch(v.reference) === exactTarget);
  if (exact) return { reference: exact.reference, text: exact.text };

  const normalizedBook = normalizeForSearch(parsed.book);
  const candidates: { ref: ImportedVerse; tail: string }[] = [];
  for (const v of verses) {
    const m = v.reference.match(/^(.+?)\s+(\d+):(\d+)$/);
    if (!m || normalizeForSearch(m[1]) !== normalizedBook) continue;
    candidates.push({ ref: v, tail: `${m[2]}:${m[3]}` });
  }
  if (candidates.length === 0) return null;

  const ocrTail = `${parsed.chapter}:${parsed.verse}`;
  let best: (typeof candidates)[number] | null = null;
  let bestDist = Infinity;
  let tieCount = 0;
  for (const c of candidates) {
    const dist = levenshtein(ocrTail, c.tail);
    if (dist < bestDist) {
      best = c;
      bestDist = dist;
      tieCount = 1;
    } else if (dist === bestDist) {
      tieCount++;
    }
  }
  if (best && bestDist <= 1 && tieCount === 1) {
    return { reference: best.ref.reference, text: best.ref.text };
  }
  return null;
}

// Tries to resolve one OCR read into a verse that actually exists in the
// given version. Returns null if nothing recognizable was found.
export function matchDetectedReference(ocrText: string, verses: ImportedVerse[]): DetectedVerse | null {
  if (verses.length === 0) return null;
  const bookNames = extractBookNames(verses);
  const parsed = parseOcrReference(ocrText, bookNames);
  if (!parsed) return null;
  return resolveReference(parsed, verses);
}

// Picks whichever imported version name best matches a label OCR'd from
// the parentheses next to a reference (e.g. "LSG", "Martin 1744"),
// tolerating a partial read either way ("Martin" matching an imported
// "Martin 1744", or the reverse). Returns null rather than guessing when
// nothing matches, so the caller can fall back to its default version.
export function matchVersionLabel(label: string, importedNames: string[]): string | null {
  const normalizedLabel = normalizeForSearch(label).trim();
  if (!normalizedLabel) return null;
  let best: string | null = null;
  for (const name of importedNames) {
    const normalizedName = normalizeForSearch(name);
    if (
      normalizedName === normalizedLabel ||
      normalizedName.includes(normalizedLabel) ||
      normalizedLabel.includes(normalizedName)
    ) {
      if (!best || normalizedName.length > normalizeForSearch(best).length) best = name;
    }
  }
  return best;
}

// OCR reads the same frame slightly differently from one poll to the
// next, so a single read is never trusted on its own. A detection only
// fires once the same reference has come back on `requiredStableReads`
// consecutive reads, and only once per *new* reference — repeated reads
// of a reference already acted on are silently ignored, so the verse
// isn't re-projected (and doesn't reset the déroulé selection) every poll
// for as long as it stays on screen.
export class StableDetector {
  private lastFired: string | null = null;
  private pendingReference: string | null = null;
  private pendingCount = 0;

  constructor(private readonly requiredStableReads = 2) {}

  feed(detected: DetectedVerse | null): DetectedVerse | null {
    if (!detected) {
      this.pendingReference = null;
      this.pendingCount = 0;
      return null;
    }
    if (detected.reference === this.pendingReference) {
      this.pendingCount++;
    } else {
      this.pendingReference = detected.reference;
      this.pendingCount = 1;
    }
    if (this.pendingCount >= this.requiredStableReads && detected.reference !== this.lastFired) {
      this.lastFired = detected.reference;
      return detected;
    }
    return null;
  }

  // Lets the same reference fire again later (e.g. the operator moved
  // away and came back to it).
  reset() {
    this.lastFired = null;
    this.pendingReference = null;
    this.pendingCount = 0;
  }
}
