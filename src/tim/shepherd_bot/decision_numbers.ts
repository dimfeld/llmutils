/**
 * Give each open decision a number that stays correct when the list changes. The number of an item
 * is its position in the result, from 1. The items of `known` keep their numbers, also when some of
 * them are closed now. Thus, the list can have gaps. New items get the next numbers.
 */
export function numberDecisions(
  known: readonly number[],
  current: readonly number[]
): Map<number, number> {
  return new Map([...new Set([...known, ...current])].map((id, index) => [id, index + 1]));
}
