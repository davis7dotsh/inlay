const graphemes = new Intl.Segmenter("en", { granularity: "grapheme" });
const trim = (text: string) =>
  text.replace(/^[\p{White_Space}\u200B]+|[\p{White_Space}\u200B]+$/gu, "");

export function cleanTranscript(raw: string) {
  let text = trim(raw);
  const silenceMarkers = [
    "[BLANK_AUDIO]",
    "[NO_SPEECH]",
    "[SILENCE]",
    "(silence)",
    "[Music]",
    "[MUSIC]",
  ];
  text = text.replace(/<\|[^|]*\|>/g, "").replace(/[\t ]+/g, " ");
  text = trim(text);
  if (silenceMarkers.some((marker) => text.toLowerCase() === marker.toLowerCase())) return "";
  return text;
}

// Only unquoted, standalone English pauses. Leave acronyms, identifiers,
// compounds (uh-huh), and explicit correction cues (er, erm) alone.
const pause = /^([Uu](?:m+|h+))([,!.?]?)$/u;

export function removeEnglishHesitations(text: string, terms: string[]) {
  if (!/[Uu][mh]/u.test(text)) return text;
  const protectedWords = new Set(terms.flatMap((term) => term.toLowerCase().split(/\s+/u)));
  return text
    .split("\n")
    .map((line) => {
      const words = line.split(" ");
      const kept: string[] = [];
      let capitalize = false;
      for (const [index, word] of words.entries()) {
        const match = pause.exec(word);
        const previous = kept.at(-1);
        const interjection =
          /^[Uu]h$/u.test(word) && /^(?:oh|huh)\b/iu.test(words[index + 1] ?? "");
        if (
          match &&
          !protectedWords.has(match[1]!.toLowerCase()) &&
          !interjection &&
          !/^(?:word|spell|type|say|literal)$/iu.test(previous ?? "")
        ) {
          const end = match[2]!;
          const startsSentence = !previous || /[.!?]$/u.test(previous);
          if (startsSentence) capitalize = true;
          else if (end && end !== ",") {
            kept[kept.length - 1] = previous.replace(/,$/u, "") + end;
          } else if (!end && previous.endsWith(",") && index + 1 === words.length) {
            kept[kept.length - 1] = previous.slice(0, -1);
          }
          continue;
        }
        kept.push(capitalize ? word.replace(/^[a-z]/u, (letter) => letter.toUpperCase()) : word);
        capitalize = false;
      }
      const result = kept.join(" ");
      // Never leave a bare numbered or bulleted list marker.
      return /^\s*(?:\d+[.)]|[-*•])\s*$/u.test(result) ? line : result;
    })
    .join("\n");
}

export function vocabularyPrompt(vocabulary: string) {
  const prompt = vocabulary.split(/[\n,]/u).map(trim).filter(Boolean).slice(0, 80).join(", ");
  return [...graphemes.segment(prompt)]
    .slice(0, 1024)
    .map((segment) => segment.segment)
    .join("");
}
