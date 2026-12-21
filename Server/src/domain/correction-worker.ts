import { reviewCorrection } from "./correction.ts";

self.onmessage = (
  event: MessageEvent<{ original: string; candidate: string; preferredTerms: string[] }>,
) => {
  const { original, candidate, preferredTerms } = event.data;
  self.postMessage(reviewCorrection(original, candidate, preferredTerms));
};
