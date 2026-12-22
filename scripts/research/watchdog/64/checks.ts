/**
 * A bounded check ledger. A scenario records facts instead of throwing on the
 * first mismatch, so one run reports every observable gap it reached.
 */

export interface CheckEntry {
  readonly name: string
  readonly ok: boolean
  readonly detail: string | null
}

const detailOf = (value: unknown): string | null => {
  if (value === undefined) return null
  try {
    const text = JSON.stringify(value)
    return text.length <= 400 ? text : `${text.slice(0, 400)}...`
  } catch {
    return String(value).slice(0, 400)
  }
}

export class Checks {
  readonly entries: CheckEntry[] = []

  add(name: string, ok: boolean, detail?: unknown): boolean {
    this.entries.push({ name, ok, detail: detailOf(detail) })
    return ok
  }

  equal(name: string, actual: unknown, expected: unknown): boolean {
    const ok = JSON.stringify(actual) === JSON.stringify(expected)
    this.entries.push({
      name,
      ok,
      detail: ok ? null : `actual ${detailOf(actual)} expected ${detailOf(expected)}`,
    })
    return ok
  }

  fail(name: string, detail: unknown): boolean {
    return this.add(name, false, detail)
  }

  get failed(): readonly CheckEntry[] {
    return this.entries.filter((entry) => !entry.ok)
  }
}
