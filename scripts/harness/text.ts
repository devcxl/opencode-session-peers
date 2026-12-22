/** Collapse whitespace and truncate a value for a report's `observed` field. */
export function oneLine(text: string, limit: number): string {
  const flat = text.replace(/\s+/g, " ").trim()
  return flat.length <= limit ? flat : `${flat.slice(0, limit)}...`
}
