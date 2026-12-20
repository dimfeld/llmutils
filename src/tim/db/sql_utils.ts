/** SQL expression for generating ISO-8601 UTC timestamps in SQLite */
export const SQL_NOW_ISO_UTC = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";

/** Returns one `?` for each value, for use in an IN (...) list. */
export function sqlPlaceholders(values: readonly unknown[]): string {
  return values.map(() => '?').join(', ');
}
