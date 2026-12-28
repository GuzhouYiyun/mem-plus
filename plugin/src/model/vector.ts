/** Match the binary64 sum of squares used by both cosine implementations. */
export function usableVector(value: unknown, dimensions?: number): value is number[] {
  // A single coordinate reduces cosine to a sign test, even on an empty index.
  if (!Array.isArray(value) || value.length < 2) return false;
  if (dimensions !== undefined && value.length !== dimensions) return false;
  let squared = 0;
  for (const coordinate of value) {
    if (!Number.isFinite(coordinate)) return false;
    squared += coordinate * coordinate;
  }
  return squared > 0 && Number.isFinite(squared);
}

export function requireVector(value: unknown, dimensions?: number): number[] {
  if (!usableVector(value, dimensions)) throw new Error("invalid vector for cosine similarity");
  return value;
}
