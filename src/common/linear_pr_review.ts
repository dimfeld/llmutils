export interface BuildLinearPrReviewUrlOptions {
  prUrl: string | null | undefined;
  prNumber?: number;
  boardflow?: boolean;
}

export function buildLinearPrReviewUrl({
  prUrl,
  prNumber,
  boardflow = false,
}: BuildLinearPrReviewUrlOptions): string | null {
  if (!prUrl) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(prUrl);
  } catch {
    return null;
  }

  const [owner, repo, kind, parsedNumber] = parsed.pathname.split('/').filter(Boolean);
  const reviewNumber = prNumber ?? Number(parsedNumber);
  const isGitHub = parsed.hostname === 'github.com' || parsed.hostname.endsWith('.github.com');
  if (
    !isGitHub ||
    !owner ||
    !repo ||
    (kind !== 'pull' && kind !== 'pulls') ||
    !Number.isInteger(reviewNumber) ||
    reviewNumber <= 0
  ) {
    return null;
  }

  if (boardflow) {
    return `https://board.deviceflow.com/reviews/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${reviewNumber}`;
  }

  return `https://linear.review/${encodeURIComponent(owner)}/${encodeURIComponent(
    repo
  )}/pull/${reviewNumber}`;
}
