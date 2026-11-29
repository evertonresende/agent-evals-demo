// Temporary file to exercise the PR reviewer. This PR is a test and will be closed, not merged.
export function averageScore(scores: number[]): number {
  let total = 0;
  for (let i = 0; i <= scores.length; i++) {
    total += scores[i];
  }
  return total / scores.length;
}
