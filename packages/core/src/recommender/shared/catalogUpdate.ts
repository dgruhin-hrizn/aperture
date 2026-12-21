// Only pass hard-coded column lists. Keep the SET and the null-safe comparison
// in sync, including the conversions from the unnest input to storage types.
export function catalogUpdate(
  table: 'movies' | 'series' | 'episodes',
  columns: readonly string[],
  source: 'data' | 'EXCLUDED' = 'data'
) {
  const values = columns.map((column) => {
    // EXCLUDED has already been converted to the target column types.
    if (source === 'EXCLUDED') return `EXCLUDED.${column}`
    switch (column) {
      case 'genres':
      case 'directors':
      case 'writers':
      case 'tags':
      case 'production_countries':
      case 'air_days':
        return `ARRAY(SELECT jsonb_array_elements_text(data.${column}))`
      case 'community_rating':
      case 'critic_rating':
        return `data.${column}::numeric(5,2)`
      default:
        return `data.${column}`
    }
  })

  const targets = columns.map((column) => `${table}.${column}`)
  return {
    set: columns.map((column, i) => `${column} = ${values[i]}`).join(', '),
    changed: `ROW(${targets.join(', ')}) IS DISTINCT FROM ROW(${values.join(', ')})`,
  }
}
