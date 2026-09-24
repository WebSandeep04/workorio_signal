// Free, rule-based duplicate detection — no AI, no cost. Compares a
// newly-flagged task's wording against other currently-open tasks in the
// same chat, using simple word-overlap (Jaccard similarity). This is
// pattern matching, not understanding: it catches close rewordings and
// exact repeats well, but won't catch a duplicate phrased completely
// differently. Deliberately conservative — flags a possible duplicate for
// human review, never merges or blocks anything automatically.

const STOPWORDS = new Set([
  "the", "a", "an", "is", "are", "was", "were", "to", "for", "of", "in", "on", "at", "by",
  "and", "or", "this", "that", "it", "you", "can", "will", "i", "we", "he", "she", "they",
  "please", "kindly", "with", "from", "be", "as", "your", "my", "me", "us",
  // Hinglish
  "kar", "hai", "ka", "ki", "ke", "ko", "se", "hi", "ho", "toh", "bhi", "aur", "yeh", "woh",
]);

function tokenize(text) {
  return (text || "")
    .toLowerCase()
    .replace(/[^\w\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 2 && !STOPWORDS.has(w));
}

function jaccardSimilarity(setA, setB) {
  if (!setA.size || !setB.size) return 0;
  let intersection = 0;
  for (const w of setA) {
    if (setB.has(w)) intersection++;
  }
  const union = setA.size + setB.size - intersection;
  return union ? intersection / union : 0;
}

// candidates: array of { message_text, created_at, id, ... } — typically
// other open tasks in the same chat. Returns the best match above the
// threshold, or null.
export function findPossibleDuplicate(newText, candidates, { similarityThreshold = 0.4, windowDays = 7 } = {}) {
  const newWords = new Set(tokenize(newText));
  if (!newWords.size || !candidates?.length) return null;

  const cutoff = Date.now() - windowDays * 86400000;
  let best = null;
  let bestScore = 0;

  for (const c of candidates) {
    if (new Date(c.created_at).getTime() < cutoff) continue;
    const cWords = new Set(tokenize(c.message_text));
    const score = jaccardSimilarity(newWords, cWords);
    if (score >= similarityThreshold && score > bestScore) {
      bestScore = score;
      best = c;
    }
  }

  return best ? { task: best, similarity: bestScore } : null;
}
