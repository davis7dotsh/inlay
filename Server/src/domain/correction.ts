import type { TextProcessingRecord, VerifiedTextRepair } from "../api.ts";
import { caseFold } from "./dictionary.ts";

/** Conservative deterministic validation after a generative proofread. */
export const maxInputCharacters = 6_000;

const segmenter = new Intl.Segmenter("en", { granularity: "grapheme" });
const encoder = new TextEncoder();
const maxAlignmentCells = 16_000_000;
const maxScanComparisons = 16_000_000;
const repairSpanLimit = 8;
const wordPattern = /[\p{L}\p{N}]+(?:['’][\p{L}]+)?/gu;
const cuePattern = /(?:err|erm|er|i\p{White_Space}+mean|correction|sorry)/giu;
const markerPattern = /^[\t ]*(?:[0-9]+[.)]|[-*•])[\t ]+/gm;
const numberPattern =
  /[\p{Sc}+−-]?\p{White_Space}*\p{N}+(?:[.,:/-]\p{N}+)*(?:\p{White_Space}*[%‰])?/gu;
const hesitations = new Set(["um", "uh", "er", "err", "erm"]);
const negatives = new Set([
  "no",
  "not",
  "never",
  "neither",
  "nor",
  "without",
  "nothing",
  "nobody",
  "none",
  "nowhere",
]);
const quantities = new Set(
  "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty thirty forty fifty sixty seventy eighty ninety hundred thousand million billion trillion first second third fourth fifth sixth seventh eighth ninth tenth half quarter percent".split(
    " ",
  ),
);
const contractions: Record<string, string[]> = {
  cannot: ["can", "not"],
  "can't": ["can", "not"],
  "won't": ["will", "not"],
  "shan't": ["shall", "not"],
  "don't": ["do", "not"],
  "doesn't": ["does", "not"],
  "didn't": ["did", "not"],
  "haven't": ["have", "not"],
  "hasn't": ["has", "not"],
  "hadn't": ["had", "not"],
  "isn't": ["is", "not"],
  "aren't": ["are", "not"],
  "wasn't": ["was", "not"],
  "weren't": ["were", "not"],
  "couldn't": ["could", "not"],
  "wouldn't": ["would", "not"],
  "shouldn't": ["should", "not"],
  "mustn't": ["must", "not"],
  "needn't": ["need", "not"],
  "mightn't": ["might", "not"],
};

type Token = { word: string; start: number; end: number };
type Span = { start: number; end: number };

// Lowercase ASCII word tokens have one grapheme per code unit. In particular,
// do not split a Unicode lowercase expansion such as İ → i + combining dot.
const graphemes = (word: string) =>
  /^[a-z0-9']+$/u.test(word) ? word : Array.from(segmenter.segment(word), (part) => part.segment);
type Graphemes = ReturnType<typeof graphemes>;
const same = <T>(left: readonly T[], right: readonly T[]) =>
  left.length === right.length && left.every((value, index) => value === right[index]);
const words = (text: string) => tokens(text).map((token) => token.word);
const isNegative = (word: string) => negatives.has(word) || word.endsWith("n't");
const intersects = (left: Span, right: Span) =>
  Math.min(left.end, right.end) > Math.max(left.start, right.start);
const sameRange = (left: Token, right: Token) =>
  left.start === right.start && left.end === right.end;
const hasSeparator = (text: string) => /[,—–-]/u.test(text);
const hasQuote = (text: string) => /["'‘’“”`]/u.test(text);
const trim = (text: string) =>
  text.replace(/^[\p{White_Space}\u200B]+|[\p{White_Space}\u200B]+$/gu, "");
const lowercase = (text: string) => [...text].map((scalar) => scalar.toLowerCase()).join("");

function characterCount(text: string, limit = Infinity) {
  let count = 0;
  for (const _ of segmenter.segment(text)) {
    if (++count > limit) break;
  }
  return count;
}

function prefixCharacters(text: string, limit: number) {
  let count = 0;
  for (const part of segmenter.segment(text)) {
    if (count++ === limit) return text.slice(0, part.index);
  }
  return text;
}

function matches(pattern: RegExp, text: string) {
  // matchAll clones the expression; each call is independent of lastIndex.
  return Array.from(text.matchAll(pattern));
}

function tokens(text: string): Token[] {
  return matches(wordPattern, text).flatMap((match) => {
    const word = lowercase(match[0]).replaceAll("’", "'");
    const start = match.index;
    return (Object.hasOwn(contractions, word) ? contractions[word]! : [word]).map((value) => ({
      word: value,
      start,
      end: start + match[0].length,
    }));
  });
}

export function modelHints(terms: string[]) {
  let bytes = 0;
  const result: string[] = [];
  for (const term of terms) {
    const length = encoder.encode(term).length;
    if (length > 256 || bytes + length > 4_096) continue;
    bytes += length;
    if (result.length < 80) result.push(term);
  }
  return result;
}

/** Bounds archived model proposals without splitting UTF-16 surrogate pairs. */
export function boundProposedText(text: string) {
  let units = 0;
  for (const scalar of text) {
    if (units + scalar.length > maxInputCharacters * 8) break;
    units += scalar.length;
  }
  return prefixCharacters(text.slice(0, units), maxInputCharacters * 2);
}

export function processingRecord(record: TextProcessingRecord): TextProcessingRecord {
  return {
    ...record,
    ...(record.proposedText === undefined
      ? {}
      : { proposedText: boundProposedText(record.proposedText) }),
    ...(record.verifiedRepairs === undefined
      ? {}
      : { verifiedRepairs: record.verifiedRepairs.slice(0, 8) }),
  };
}

/** Problems with the model's reply itself, before any wording is compared. */
function outputProblem(original: string, output: string) {
  if (!output) return "The text model returned no text.";
  if (
    output.length > maxInputCharacters * 8 ||
    characterCount(output, maxInputCharacters * 2) > maxInputCharacters * 2
  ) {
    return "The rewrite was too long.";
  }
  if (output.includes("<|") || output.includes("<think>") || output.includes("</think>")) {
    return "The text model returned control tokens.";
  }
  for (const prefix of [
    "here is",
    "here's",
    "corrected text:",
    "corrected transcript:",
    "sure,",
    "certainly,",
  ]) {
    if (lowercase(output).startsWith(prefix) && !lowercase(original).startsWith(prefix)) {
      return "The text model added commentary.";
    }
  }
  return undefined;
}

export function evaluateCorrection(
  original: string,
  candidate: string,
  preferredTerms: string[] = [],
) {
  let verifiedRepairs: VerifiedTextRepair[] = [];
  const reject = (rejectionReason?: string) => ({ rejectionReason, verifiedRepairs });
  if (
    original.length > maxInputCharacters * 4 ||
    characterCount(original, maxInputCharacters) > maxInputCharacters
  ) {
    return reject("The source was too long to validate.");
  }
  const output = trim(candidate);
  const problem = outputProblem(original, output);
  if (problem) return reject(problem);
  if (!withinValidationBudget(original, output))
    return reject("The rewrite was too complex to validate.");
  if (!same(listMarkers(original), listMarkers(output)))
    return reject("The rewrite changed the list structure.");

  const repairCheck = verifyRepairs(original, output);
  verifiedRepairs = repairCheck.repairs;
  const protectedSource = repairCheck.protectedSource;
  if (!same(numbers(protectedSource), numbers(output)))
    return reject("The rewrite changed a number.");
  const foldedSource = preferredTerms.length ? foldedIndex(protectedSource) : undefined;
  const foldedOutput = preferredTerms.length ? foldedIndex(output) : undefined;
  for (const term of preferredTerms) {
    const count = countPreferredTerm(protectedSource, foldedSource!, term);
    if (count > 0 && countPreferredTerm(output, foldedOutput!, term) !== count)
      return reject("The rewrite changed a dictionary term.");
  }
  const before = words(protectedSource);
  const after = words(output);
  if (
    !same(
      before.filter((word) => quantities.has(word)),
      after.filter((word) => quantities.has(word)),
    )
  )
    return reject("The rewrite changed a quantity.");
  if (!before.length) return reject(output === original ? undefined : "The rewrite added content.");
  const allowed = new Set(preferredTerms.flatMap(words));
  const comparedBefore = recognizedTerms(protectedSource, intersection(allowed, after)).map(
    (token) => token.word,
  );
  const ratio = after.length / comparedBefore.length;
  if (ratio < 0.75 || ratio > 1.35) return reject("The rewrite changed too much text.");
  if (
    orderedOverlap(comparedBefore, after, allowed) / Math.max(comparedBefore.length, after.length) <
    0.72
  ) {
    return reject("The rewrite changed too much wording.");
  }
  const reason = preservationReason(protectedSource, output, allowed);
  if (reason) return reject(reason);
  const originalItems = listItems(protectedSource);
  const rewrittenItems = listItems(output);
  for (let index = 0; index < Math.min(originalItems.length, rewrittenItems.length); index++) {
    const b = words(rewrittenItems[index]!);
    const a = recognizedTerms(originalItems[index]!, intersection(allowed, b)).map(
      (token) => token.word,
    );
    if (orderedOverlap(a, b, allowed) / Math.max(1, a.length, b.length) < 0.72)
      return reject("The rewrite changed a list item.");
  }
  return reject();
}

function intersection(left: Set<string>, right: string[]) {
  return new Set(right.filter((word) => left.has(word)));
}

function numbers(text: string) {
  return matches(numberPattern, text).map((match) => match[0].replace(/\p{White_Space}/gu, ""));
}

function listMarkers(text: string) {
  return matches(/^\p{White_Space}*(?:[0-9]+[.)]|[-*•])(?=\p{White_Space})/gmu, text).map((match) =>
    trim(match[0]),
  );
}

function previousScalar(text: string, index: number) {
  if (index === 0) return "";
  const unit = text.charCodeAt(index - 1);
  return text.slice(index - (unit >= 0xdc00 && unit <= 0xdfff ? 2 : 1), index);
}

function nextScalar(text: string, index: number) {
  const scalar = text.codePointAt(index);
  return scalar === undefined ? "" : String.fromCodePoint(scalar);
}

// Foundation/ICU's default boundary skips preceding nonspacing marks and
// format controls, and never starts a boundary immediately before either.
function wordBoundary(text: string, index: number) {
  const next = nextScalar(text, index);
  if (/[\p{Mn}\p{Me}\p{Cf}]/u.test(next)) return false;
  let previous = previousScalar(text, index);
  while (/[\p{Mn}\p{Me}\p{Cf}]/u.test(previous)) {
    index -= previous.length;
    previous = previousScalar(text, index);
  }
  const word = /[\p{Alphabetic}\p{M}\p{Nd}\p{Pc}\u200C\u200D]/u;
  return word.test(previous) !== word.test(next);
}

function repairCues(text: string) {
  return matches(cuePattern, text).filter(
    (match) => wordBoundary(text, match.index) && wordBoundary(text, match.index + match[0].length),
  );
}

function foldedIndex(text: string) {
  const parts: string[] = [];
  const boundaries = new Map<number, number>([[0, 0]]);
  let sourceOffset = 0;
  let foldedOffset = 0;
  for (const scalar of text) {
    const folded = caseFold(scalar);
    parts.push(folded);
    sourceOffset += scalar.length;
    foldedOffset += folded.length;
    boundaries.set(foldedOffset, sourceOffset);
  }
  return { text: parts.join(""), boundaries };
}

function countPreferredTerm(source: string, folded: ReturnType<typeof foldedIndex>, term: string) {
  const escaped = caseFold(term).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(escaped, "gu");
  const adjacentWord = /[\p{L}\p{N}\p{M}\p{Pc}\u200C\u200D]/u;
  let count = 0;
  for (const match of matches(pattern, folded.text)) {
    const start = folded.boundaries.get(match.index);
    const end = folded.boundaries.get(match.index + match[0].length);
    // A full case fold may expand a scalar; ICU does not match half of it.
    if (
      start === undefined ||
      end === undefined ||
      adjacentWord.test(previousScalar(source, start)) ||
      adjacentWord.test(nextScalar(source, end))
    )
      continue;
    count++;
  }
  return count;
}

function listItems(text: string) {
  return matches(/^[\t ]*(?:[0-9]+[.)]|[-*•])[\t ]+[^\n]*/gm, text).map((match) => match[0]);
}

function withinValidationBudget(original: string, candidate: string) {
  const input = tokens(original);
  const width = tokens(candidate).length + 1;
  if (input.length + 1 > Math.floor(maxAlignmentCells / width)) return false;
  const cueCount = repairCues(original).length;
  const hesitationCount = input.filter((token) => hesitations.has(token.word)).length;
  const comparisons =
    cueCount * repairSpanLimit * repairSpanLimit * (repairSpanLimit + 4) + hesitationCount * 4;
  return comparisons <= Math.floor(maxScanComparisons / width);
}

function wordSegments() {
  const cache = new Map<string, Graphemes>();
  return (word: string) => {
    const cached = cache.get(word);
    if (cached !== undefined) return cached;
    const parts = graphemes(word);
    cache.set(word, parts);
    return parts;
  };
}

function preferredWords(candidates: Iterable<string>) {
  const result: { word: string; parts: Graphemes }[] = [];
  for (const word of candidates) {
    const parts = graphemes(word);
    if (parts.length >= 4) result.push({ word, parts });
  }
  return result;
}

function withinEdits(a: Graphemes, b: Graphemes, radius: 1 | 2) {
  if (Math.abs(a.length - b.length) > radius) return false;
  const row = new Uint32Array(b.length + 1);
  for (let j = 0; j < row.length; j++) row[j] = j;
  for (let i = 1; i <= a.length; i++) {
    // Outside this band the length difference alone exceeds the radius.
    const start = Math.max(1, i - radius);
    const end = Math.min(b.length, i + radius);
    let diagonal = row[start - 1]!;
    row[start - 1] = start === 1 ? i : radius + 1;
    let minimum = row[start - 1]!;
    for (let j = start; j <= end; j++) {
      const old = row[j]!;
      row[j] = Math.min(row[j - 1]! + 1, old + 1, diagonal + (a[i - 1] === b[j - 1] ? 0 : 1));
      minimum = Math.min(minimum, row[j]!);
      diagonal = old;
    }
    if (minimum > radius) return false;
  }
  return row[b.length]! <= radius;
}

function equivalence(preferred: Set<string>) {
  const cache = new Map<string, Map<string, boolean>>();
  const segments = wordSegments();
  return (left: string, right: string) => {
    if (left === right) return true;
    if (!preferred.has(right)) return false;
    let matches = cache.get(left);
    if (!matches) {
      matches = new Map();
      cache.set(left, matches);
    }
    const cached = matches.get(right);
    if (cached !== undefined) return cached;
    const a = segments(left);
    const b = segments(right);
    const equivalent = a.length >= 4 && b.length >= 4 && withinEdits(a, b, 2);
    matches.set(right, equivalent);
    return equivalent;
  };
}

function orderedOverlap(before: string[], after: string[], preferred: Set<string>) {
  const row = new Uint32Array(after.length + 1);
  const equivalent = equivalence(preferred);
  for (const word of before) {
    let diagonal = 0;
    for (let index = 0; index < after.length; index++) {
      const old = row[index + 1]!;
      row[index + 1] = equivalent(word, after[index]!) ? diagonal + 1 : Math.max(row[index]!, old);
      diagonal = old;
    }
  }
  return row[after.length]!;
}

function alignment(before: Token[], after: Token[], preferred: Set<string>) {
  const width = after.length + 1;
  const scores = new Uint32Array((before.length + 1) * width);
  const equivalent = equivalence(preferred);
  const weight = (i: number, j: number) =>
    8 +
    (i > 0 && j > 0 && equivalent(before[i - 1]!.word, after[j - 1]!.word) ? 2 : 0) +
    (i + 1 < before.length &&
    j + 1 < after.length &&
    equivalent(before[i + 1]!.word, after[j + 1]!.word)
      ? 2
      : 0);
  for (let i = 1; i <= before.length; i++) {
    for (let j = 1; j <= after.length; j++) {
      const skip = Math.max(scores[(i - 1) * width + j]!, scores[i * width + j - 1]!);
      scores[i * width + j] = equivalent(before[i - 1]!.word, after[j - 1]!.word)
        ? Math.max(skip, scores[(i - 1) * width + j - 1]! + weight(i - 1, j - 1))
        : skip;
    }
  }
  let i = before.length;
  let j = after.length;
  const result: [number, number][] = [];
  while (i > 0 && j > 0) {
    if (
      equivalent(before[i - 1]!.word, after[j - 1]!.word) &&
      scores[i * width + j] === scores[(i - 1) * width + j - 1]! + weight(i - 1, j - 1)
    ) {
      result.push([--i, --j]);
    } else if (scores[(i - 1) * width + j]! >= scores[i * width + j - 1]!) i--;
    else j--;
  }
  return result.reverse();
}

function preservationReason(original: string, candidate: string, preferred: Set<string>) {
  const output = tokens(candidate);
  const input = recognizedTerms(
    original,
    intersection(
      preferred,
      output.map((token) => token.word),
    ),
  );
  const inputNegatives = input.flatMap((token, index) => (isNegative(token.word) ? [index] : []));
  const outputNegatives = output.flatMap((token, index) => (isNegative(token.word) ? [index] : []));
  if (
    !same(
      inputNegatives.map((index) => input[index]!.word),
      outputNegatives.map((index) => output[index]!.word),
    )
  )
    return "The rewrite changed a negation.";
  const aligned = alignment(input, output, preferred);
  const matchedOutput = new Set(aligned.map((pair) => pair[1]));
  if (output.some((token, index) => preferred.has(token.word) && !matchedOutput.has(index)))
    return "The rewrite introduced an unsupported dictionary term.";
  const positiveInput = input.flatMap((token, index) => (!isNegative(token.word) ? [index] : []));
  const positiveOutput = output.flatMap((token, index) => (!isNegative(token.word) ? [index] : []));
  const positiveAlignment = alignment(
    positiveInput.map((index) => input[index]!),
    positiveOutput.map((index) => output[index]!),
    preferred,
  ).map(([i, j]): [number, number] => [positiveInput[i]!, positiveOutput[j]!]);
  for (let index = 0; index < inputNegatives.length; index++) {
    const sourceNegative = inputNegatives[index]!;
    const outputNegative = outputNegatives[index]!;
    const left = positiveAlignment.findLast((pair) => pair[0] < sourceNegative)?.[1] ?? -1;
    const right = positiveAlignment.find((pair) => pair[0] > sourceNegative)?.[1] ?? output.length;
    if (!(left < outputNegative && outputNegative < right))
      return "The rewrite moved a negation to different wording.";
  }
  const retained = new Set(aligned.map((pair) => pair[0]));
  for (const unit of answerUnits(original, input)) {
    if (!unit.length) continue;
    const minimum = unit.length <= 4 ? unit.length : Math.max(1, Math.ceil(unit.length * 0.5));
    if (unit.filter((index) => retained.has(index)).length < minimum)
      return "The rewrite removed an answer or sentence.";
  }
  return undefined;
}

function answerUnits(text: string, input: Token[]) {
  const markers = matches(markerPattern, text).map((match) => ({
    start: match.index,
    end: match.index + match[0].length,
  }));
  const result: number[][] = [];
  let current: number[] = [];
  for (let index = 0; index < input.length; index++) {
    const token = input[index]!;
    if (markers.some((marker) => intersects(marker, token))) continue;
    const previous = current.at(-1);
    if (previous !== undefined && token.start >= input[previous]!.end) {
      const gap = text.slice(input[previous]!.end, token.start);
      if (gap.includes("\n") || /[.!?](?:\p{White_Space}|["'’”])/u.test(gap)) {
        result.push(current);
        current = [];
      }
    }
    current.push(index);
  }
  if (current.length) result.push(current);
  return result;
}

function occurrenceStarts(phrase: string[], output: string[]) {
  if (!phrase.length || phrase.length > output.length) return [];
  const result: number[] = [];
  for (let index = 0; index <= output.length - phrase.length; index++) {
    if (phrase.every((word, offset) => word === output[index + offset]!)) result.push(index);
  }
  return result;
}

function touchesHyphen(range: Span, source: string) {
  return (
    (range.start > 0 && source[range.start - 1] === "-") ||
    (range.end < source.length && source[range.end] === "-")
  );
}

function isLocalizedRepair(
  abandoned: string[],
  replacement: string[],
  anchoredWordReplacement: boolean,
) {
  if (same(abandoned, replacement)) return false;
  if (anchoredWordReplacement && abandoned.length === 1 && replacement.length === 1) return true;
  const isQuantity = (word: string) => quantities.has(word) || /^\p{Nd}+$/u.test(word);
  if (abandoned.every(isQuantity) && replacement.every(isQuantity)) return true;
  const repeated = abandoned.filter((word) => !isNegative(word));
  return (
    repeated.length > 0 &&
    same(
      repeated,
      replacement.filter((word) => !isNegative(word)),
    ) &&
    !same(abandoned.filter(isNegative), replacement.filter(isNegative))
  );
}

function repairSpan(range: Span, source: string) {
  return {
    locationUTF16: range.start,
    lengthUTF16: range.end - range.start,
    text: prefixCharacters(source.slice(range.start, range.end), 512),
  };
}

function verifyRepairs(original: string, candidate: string) {
  const input = tokens(original);
  const output = words(candidate);
  const units = answerUnits(original, input);
  const removals: Span[] = [];
  const repairs: VerifiedTextRepair[] = [];
  const repairedUnits = new Set<number>();
  for (const match of repairCues(original)) {
    if (repairs.length >= 8) break;
    const cue = { start: match.index, end: match.index + match[0].length };
    if (touchesHyphen(cue, original)) continue;
    const firstCue = input.findIndex((token) => intersects(token, cue));
    const lastCue = input.findLastIndex((token) => intersects(token, cue));
    if (firstCue <= 0 || lastCue + 1 >= input.length) continue;
    const unitIndex = units.findIndex((unit) => unit.includes(firstCue));
    if (unitIndex < 0 || repairedUnits.has(unitIndex)) continue;
    const unit = units[unitIndex]!;
    const unitStart = unit[0]!;
    const unitEnd = unit[unit.length - 1]!;
    if (firstCue <= unitStart || lastCue >= unitEnd) continue;
    const beforeGap = original.slice(input[firstCue - 1]!.end, cue.start);
    const afterGap = original.slice(cue.end, input[lastCue + 1]!.start);
    if (!hasSeparator(beforeGap) || hasQuote(beforeGap) || hasQuote(afterGap)) continue;
    const cueWords = input.slice(firstCue, lastCue + 1).map((token) => token.word);
    if (!same(cueWords, ["i", "mean"]) && !hasSeparator(afterGap)) continue;
    let verified: [number, number] | undefined;
    for (
      let start = firstCue - 1;
      start >= Math.max(unitStart, firstCue - repairSpanLimit);
      start--
    ) {
      if (start > 0 && sameRange(input[start]!, input[start - 1]!)) continue;
      for (let end = lastCue + 1; end <= Math.min(unitEnd, lastCue + repairSpanLimit); end++) {
        if (end + 1 < input.length && sameRange(input[end]!, input[end + 1]!)) continue;
        const left = input.slice(Math.max(unitStart, start - 2), start).map((token) => token.word);
        const replacement = input.slice(lastCue + 1, end + 1).map((token) => token.word);
        const right = input
          .slice(end + 1, Math.min(unitEnd + 1, end + 3))
          .map((token) => token.word);
        if (
          !same(cueWords, ["i", "mean"]) &&
          !same(cueWords, ["correction"]) &&
          !isLocalizedRepair(
            input.slice(start, firstCue).map((token) => token.word),
            replacement,
            start > unitStart || end === unitEnd,
          )
        )
          continue;
        const expected = [...left, ...replacement, ...right];
        const positions = occurrenceStarts(expected, output).filter(
          (position) =>
            (start !== 0 || position === 0) &&
            (end + 1 !== input.length || position + expected.length === output.length),
        );
        if (positions.length !== 1) continue;
        verified = [start, end];
        break;
      }
      if (verified) break;
    }
    if (!verified) continue;
    const [start, end] = verified;
    const abandonedRange = { start: input[start]!.start, end: input[firstCue - 1]!.end };
    const replacementRange = { start: input[lastCue + 1]!.start, end: input[end]!.end };
    const removal = { start: abandonedRange.start, end: input[lastCue + 1]!.start };
    if (removals.some((range) => intersects(range, removal))) continue;
    removals.push(removal);
    repairs.push({
      abandoned: repairSpan(abandonedRange, original),
      cue: repairSpan(cue, original),
      replacement: repairSpan(replacementRange, original),
    });
    repairedUnits.add(unitIndex);
  }
  let protectedSource = original;
  for (const removal of removals.sort((a, b) => b.start - a.start)) {
    protectedSource = protectedSource.slice(0, removal.start) + protectedSource.slice(removal.end);
  }
  return { protectedSource: omittingVerifiedHesitations(protectedSource, candidate), repairs };
}

function omittingVerifiedHesitations(original: string, candidate: string) {
  const input = tokens(original);
  const output = words(candidate);
  const removals: Span[] = [];
  for (let index = 0; index < input.length; index++) {
    const token = input[index]!;
    if (!hesitations.has(token.word) || touchesHyphen(token, original)) continue;
    const start = index === 0 ? 0 : input[index - 1]!.end;
    const end = index + 1 === input.length ? original.length : input[index + 1]!.start;
    const before = original.slice(start, token.start);
    const after = original.slice(token.end, end);
    if (
      hasQuote(before) ||
      hasQuote(after) ||
      (index !== 0 && !hasSeparator(before)) ||
      (index !== 0 && index + 1 !== input.length && !hasSeparator(after))
    )
      continue;
    const left = input.slice(Math.max(0, index - 2), index).map((token) => token.word);
    const right = input
      .slice(index + 1, Math.min(input.length, index + 3))
      .map((token) => token.word);
    const expected = [...left, ...right];
    const occurrences = occurrenceStarts(expected, output).filter(
      (position) =>
        (index !== 0 || position === 0) &&
        (index + 1 !== input.length || position + expected.length === output.length),
    );
    if (occurrences.length === 1) removals.push(token);
  }
  let result = original;
  for (const range of removals.reverse())
    result = result.slice(0, range.start) + result.slice(range.end);
  return result;
}

function recognizedTerms(text: string, candidates: Set<string>) {
  const input = tokens(text);
  const preferred = preferredWords([...candidates].sort());
  if (!preferred.length) return input;
  const segments = wordSegments();
  const result: Token[] = [];
  let index = 0;
  while (index < input.length) {
    let joined = false;
    for (const width of [3, 2]) {
      if (index + width > input.length) continue;
      const fragments = input.slice(index, index + width);
      if (!fragments.every((token) => segments(token.word).length >= 2)) continue;
      if (
        !fragments.slice(1).every((right, offset) => {
          const left = fragments[offset]!;
          return right.start > left.end && /^[\t ]+$/u.test(text.slice(left.end, right.start));
        })
      )
        continue;
      const phrase = graphemes(fragments.map((token) => token.word).join(""));
      const term = preferred.find(({ parts }) => withinEdits(phrase, parts, 1));
      if (term === undefined) continue;
      result.push({
        word: term.word,
        start: input[index]!.start,
        end: input[index + width - 1]!.end,
      });
      index += width;
      joined = true;
      break;
    }
    if (!joined) result.push(input[index++]!);
  }
  return result;
}

// Words the cleanup model may delete on its own. Everything else it removes
// must be a restart of what follows or a verified spoken correction.
const fillerWords = new Set([...hesitations, "hmm", "like", "basically", "kinda", "sorta"]);
const split = (list: string) => new Set(list.split(" "));
// "like" after these words is a verb or a comparison, never a filler.
const likeIsContent = split(
  "i you we they would really don't didn't doesn't not look looks looked feel feels felt seem seems sound sounds something anything nothing stuff things more",
);
// A filler phrase is part of the sentence after, or before, these words:
// "the kind of work", "do you know", "you know what", "what I mean".
const categoryWords = split(
  "the a an this that these those what which some any every each same other another one no all many few different certain right wrong whatever",
);
const fillerPhrases: Record<string, { after: Set<string>; before: Set<string> }> = {
  "kind of": { after: categoryWords, before: new Set() },
  "sort of": { after: categoryWords, before: new Set() },
  "you know": {
    after: split(
      "do did does don't didn't doesn't if as when what how that let once unless until because should would could might may will can",
    ),
    before: split("what how that if when where why who whether"),
  },
  "i mean": {
    after: split(
      "what that how when where why if do did does know see understand everything whatever",
    ),
    before: split("it this by"),
  },
};
// Real words too short or too common to be read as a cut-off fragment.
const commonWords = split(
  "a i an as at be by do go he if in is it me my no of oh ok on or so to up us we am hi the and for you can not but all any her his our out one she was who how new now see way may day get got let put too use had has him its off old own per set yes yet are",
);
const maxDeletedWords = 5;
const restartLookahead = 6;

/** A stretch the model changed, with the source words on either side of it. */
type Edit = { removed: Token[]; added: Token[]; preceding: Token[]; following: Token[] };

/** One token per written word; contractions stay whole so text can be rebuilt. */
function surfaceTokens(text: string): Token[] {
  return matches(wordPattern, text).map((match) => ({
    word: lowercase(match[0]).replaceAll("’", "'"),
    start: match.index,
    end: match.index + match[0].length,
  }));
}

const wordsOf = (input: Token[]) => input.map((token) => token.word);
const isSensitive = (word: string) =>
  isNegative(word) || quantities.has(word) || /\p{N}/u.test(word);
/**
 * Where the lowercase one- or two-letter scraps such as "s" or "cl" start.
 * Tied to each written word, so "PR" stays a word even if "pr" also appears.
 */
const cutOffs = (text: string, input: Token[]) =>
  new Set(
    input
      .filter((token) => {
        const surface = text.slice(token.start, token.end);
        return /^\p{Ll}{1,2}$/u.test(surface) && !commonWords.has(surface);
      })
      .map((token) => token.start),
  );
const beginsLike = (fragment: string, word: string | undefined) =>
  word !== undefined &&
  (fragment === word || (word.startsWith(fragment) && !commonWords.has(fragment)));

/**
 * Whether every word is a filler where it stands. `previous` and `next` are
 * the words on either side of the stretch.
 */
function areFillers(
  wordsToCheck: string[],
  previous: string | undefined,
  next: string | undefined,
) {
  for (let index = 0; index < wordsToCheck.length; index++) {
    const word = wordsToCheck[index]!;
    const before = index === 0 ? previous : wordsToCheck[index - 1];
    const phrase = fillerPhrases[`${word} ${wordsToCheck[index + 1]}`];
    if (phrase) {
      const after = index + 2 < wordsToCheck.length ? wordsToCheck[index + 2] : next;
      if (before !== undefined && phrase.after.has(before)) return false;
      if (after !== undefined && phrase.before.has(after)) return false;
      index++;
      continue;
    }
    if (!fillerWords.has(word)) return false;
    if (word === "like" && before !== undefined && likeIsContent.has(before)) return false;
  }
  return wordsToCheck.length > 0;
}

/**
 * A false start repeats the words the speaker then said properly: "is a this
 * is a test", "sending notific sending me". Only the word where they broke
 * off may differ, and it must be a cut-off or begin like its replacement.
 */
function isRestart(edit: Edit, fragments: Set<number>) {
  const removed = wordsOf(edit.removed);
  const preceding = wordsOf(edit.preceding);
  const following = wordsOf(edit.following);
  const isScrap = (token: Token) => fragments.has(token.start) || hesitations.has(token.word);
  // Cut-offs, alone or mixed with fillers ("s basically"); a filler on its
  // own is judged by areFillers, which knows when it is content.
  if (
    edit.removed.some(isScrap) &&
    edit.removed.every((token) => isScrap(token) || fillerWords.has(token.word))
  )
    return true;
  const last = removed.length - 1;
  const repeatsFollowing =
    removed.slice(0, last).every((word, index) => beginsLike(word, following[index])) &&
    (beginsLike(removed[last]!, following[last]) ||
      (last > 0 &&
        (isScrap(edit.removed[last]!) ||
          (following[last] !== undefined && removed[last]![0] === following[last]![0]))));
  if (repeatsFollowing) return true;
  // "and make it and make a PR": the tail repeats the words just before it.
  const tail = removed.slice(1);
  return (
    tail.length > 0 &&
    (tail.length > 1 || isScrap(edit.removed[0]!) || fillerWords.has(removed[0]!)) &&
    same(tail, preceding.slice(-tail.length))
  );
}

function acceptsEdit(edit: Edit, termSpellings: Set<string>, fragments: Set<number>) {
  const removed = wordsOf(edit.removed);
  const added = wordsOf(edit.added);
  if (!removed.length || [...removed, ...added].some(isSensitive)) return false;
  if (added.length) {
    const from = removed.join("");
    const to = added.join("");
    // Spacing and hyphenation ("in to" → "into"), or a dictionary spelling.
    if (from === to) return true;
    if (!termSpellings.has(to)) return false;
    const target = graphemes(to);
    return target.length >= 4 && withinEdits(graphemes(from), target, 2);
  }
  if (removed.length > maxDeletedWords) return false;
  // Deleting one of two repeated stretches can be described at several
  // offsets ("that is [uh that is]" or "that [is uh that] is"); try each.
  const placements = [edit];
  for (let last = edit; last.removed[0]!.word === last.following[0]?.word;) {
    last = {
      added: [],
      removed: [...last.removed.slice(1), last.following[0]!],
      preceding: [...last.preceding, last.removed[0]!],
      following: last.following.slice(1),
    };
    if (placements.push(last) > restartLookahead) break;
  }
  for (let first = edit; first.removed.at(-1)!.word === first.preceding.at(-1)?.word;) {
    first = {
      added: [],
      removed: [first.preceding.at(-1)!, ...first.removed.slice(0, -1)],
      preceding: first.preceding.slice(0, -1),
      following: [first.removed.at(-1)!, ...first.following],
    };
    if (placements.push(first) > 2 * restartLookahead) break;
  }
  const fillers = (removed: Token[], before: Token[], after: Token[]) =>
    areFillers(wordsOf(removed), before.at(-1)?.word, after[0]?.word);
  return placements.some(({ removed, preceding, following }) => {
    if (fillers(removed, preceding, following)) return true;
    if (isRestart({ removed, added: [], preceding, following }, fragments)) return true;
    // Fillers on one side of a false start: "I mean, the s [the server]".
    for (let cut = 1; cut < removed.length; cut++) {
      const head = removed.slice(0, cut);
      const tail = removed.slice(cut);
      const restartOf = (part: Token[], before: Token[]) =>
        isRestart({ removed: part, added: [], preceding: before, following }, fragments);
      if (fillers(head, preceding, tail) && restartOf(tail, [...preceding, ...head])) return true;
      if (restartOf(head, preceding) && fillers(tail, head, following)) return true;
    }
    return false;
  });
}

/**
 * Rebuild the candidate keeping only edits that cannot change what was said:
 * punctuation and casing, filler and false-start deletions, spacing,
 * dictionary spellings, and verified spoken corrections. Any other word
 * change reverts to the original wording.
 */
function keepSafeEdits(original: string, candidate: string, preferredTerms: string[]) {
  const before = surfaceTokens(original);
  const after = surfaceTokens(candidate);
  if (
    !before.length ||
    !after.length ||
    before.length + 1 > Math.floor(maxAlignmentCells / (after.length + 1))
  )
    return { text: candidate, dropped: 0 };
  const termSpellings = new Set(preferredTerms.map((term) => words(term).join("")));
  const fragments = cutOffs(original, before);
  const repairs = verifyRepairs(original, candidate).repairs.map((repair) => ({
    start: repair.abandoned.locationUTF16,
    end: repair.replacement.locationUTF16,
  }));
  const anchors: [number, number][] = [
    ...alignment(before, after, new Set()),
    [before.length, after.length],
  ];
  let text = "";
  let dropped = 0;
  let previous: [number, number] = [-1, -1];
  for (const anchor of anchors) {
    const [i0, j0] = previous;
    const [i1, j1] = anchor;
    const removed = before.slice(i0 + 1, i1);
    const added = after.slice(j0 + 1, j1);
    const originalGap = original.slice(
      i0 < 0 ? 0 : before[i0]!.end,
      i1 < before.length ? before[i1]!.start : original.length,
    );
    const candidateGap = candidate.slice(
      j0 < 0 ? 0 : after[j0]!.end,
      j1 < after.length ? after[j1]!.start : candidate.length,
    );
    const unchanged = !removed.length && !added.length;
    const repaired =
      !added.length &&
      removed.length > 0 &&
      repairs.some(
        (repair) => removed[0]!.start >= repair.start && removed.at(-1)!.end <= repair.end,
      );
    const accepted =
      unchanged ||
      repaired ||
      acceptsEdit(
        {
          removed,
          added,
          preceding: before.slice(Math.max(0, i0 + 1 - restartLookahead), i0 + 1),
          following: before.slice(i1, i1 + restartLookahead),
        },
        termSpellings,
        fragments,
      );
    if (!accepted) dropped++;
    text += accepted ? candidateGap : originalGap;
    // After reverted wording, keep the original casing of the word that follows.
    if (i1 < before.length)
      text += accepted
        ? candidate.slice(after[j1]!.start, after[j1]!.end)
        : original.slice(before[i1]!.start, before[i1]!.end);
    previous = anchor;
  }
  return { text, dropped };
}

/**
 * Accept the model's safe edits one by one, then apply the whole-text guards
 * to what is left. `text` is the cleanup to use when there is no rejection.
 */
export function reviewCorrection(
  original: string,
  candidate: string,
  preferredTerms: string[] = [],
) {
  const output = trim(candidate);
  const problem = outputProblem(original, output);
  if (problem)
    return { rejectionReason: problem, verifiedRepairs: [], text: original, droppedEdits: 0 };
  const kept = keepSafeEdits(original, output, preferredTerms);
  return {
    ...evaluateCorrection(original, kept.text, preferredTerms),
    text: kept.text,
    droppedEdits: kept.dropped,
  };
}

const sentenceEnd = /[.!?]["'’”)\]]*$/u;
const unpunctuatedRun = 60;

/**
 * Whether the cleanup model is likely to make an edit that review would keep.
 * Punctuated text with no fillers, restarts, cut-offs or correction cues
 * skips the model. A lone "like" does not count: the model keeps most of
 * them, so it is removed only when something else already calls for cleanup.
 */
export function worthProofreading(text: string, preferredTerms: string[] = []) {
  const source = trim(text);
  const input = surfaceTokens(source);
  if (!input.length) return false;
  if (!sentenceEnd.test(source) || /(?:^|[.!?]\p{White_Space}+)\p{Ll}/u.test(source)) return true;
  if (repairCues(source).length) return true;
  const checked = new Set(preferredTerms.flatMap(words));
  const termWords = preferredWords(checked);
  const fragments = cutOffs(source, input);
  let sinceSentenceEnd = 0;
  for (let index = 0; index < input.length; index++) {
    const word = input[index]!.word;
    const previous = input[index - 1]?.word;
    const next = input[index + 1]?.word;
    if (fragments.has(input[index]!.start)) return true;
    if (word !== "like" && areFillers([word], previous, next)) return true;
    if (next !== undefined && areFillers([word, next], previous, input[index + 2]?.word))
      return true;
    if (next !== undefined && beginsLike(word, next)) return true;
    if (next !== undefined && word === input[index + 2]?.word && next === input[index + 3]?.word)
      return true;
    // A near miss of a dictionary term is something the model can respell.
    // Exact spellings suppress near misses. A missed word need only be checked
    // once, but the context-dependent checks above still run for every token.
    if (termWords.length && !checked.has(word)) {
      checked.add(word);
      const parts = graphemes(word);
      if (
        parts.length >= 4 &&
        termWords.some((term) => withinEdits(parts, term.parts, term.parts.length >= 7 ? 2 : 1))
      )
        return true;
    }
    const gap = source.slice(input[index]!.end, input[index + 1]?.start ?? source.length);
    sinceSentenceEnd = /[.!?\n]/u.test(gap) ? 0 : sinceSentenceEnd + 1;
    if (sinceSentenceEnd >= unpunctuatedRun) return true;
  }
  return false;
}
