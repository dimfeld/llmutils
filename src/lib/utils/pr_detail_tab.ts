export type PrDetailTab = 'overview' | 'diff';

/** Read the open tab of the PR detail page from the URL query. */
export function readPrDetailTab(params: Pick<URLSearchParams, 'get'>): PrDetailTab {
  return params.get('tab') === 'diff' ? 'diff' : 'overview';
}
