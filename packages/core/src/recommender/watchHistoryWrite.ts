import { query } from '../lib/db.js'
import type { WatchHistorySyncRow } from './watchHistorySyncRows.js'

export interface WatchHistoryCounts {
  added: number
  updated: number
  unchanged: number
  removed: number
}

export interface WatchHistoryJobResult extends WatchHistoryCounts {
  success: number
  failed: number
  totalItems: number
  jobId: string
}

const fields = [
  'play_count',
  'last_played_at',
  'is_favorite',
  'played',
  'playback_position_ticks',
  'runtime_ticks',
]

function values(alias: string) {
  return `ROW(${fields.map((field) => `${alias}.${field}`).join(', ')})`
}

export async function writeWatchHistory(
  userId: string,
  media: 'movie' | 'episode',
  items: ReadonlyMap<string, WatchHistorySyncRow>
) {
  if (!items.size) return { added: 0, updated: 0, unchanged: 0 }

  const id = media === 'movie' ? 'movie_id' : 'episode_id'
  const rows = [...items.values()]
  // Filtering before ON CONFLICT also avoids locking every unchanged row.
  // Check again on conflict in case another writer committed in the meantime.
  const result = await query<{ added: number; updated: number }>(
    `WITH written AS (
       INSERT INTO watch_history (user_id, ${id}, media_type, ${fields.join(', ')})
       SELECT $1, t.${id}, $9::text, ${fields.join(', ')}
       FROM unnest($2::uuid[], $3::int[], $4::timestamptz[], $5::boolean[], $6::boolean[], $7::bigint[], $8::bigint[])
         AS t(${id}, ${fields.join(', ')})
       WHERE NOT EXISTS (
         SELECT 1 FROM watch_history h
         WHERE h.user_id = $1 AND h.${id} = t.${id}
           AND ${values('h')} IS NOT DISTINCT FROM ${values('t')}
       )
       ON CONFLICT (user_id, ${id}) WHERE ${id} IS NOT NULL DO UPDATE SET
         ${fields.map((field) => `${field} = EXCLUDED.${field}`).join(', ')},
         updated_at = NOW()
       WHERE ${values('watch_history')} IS DISTINCT FROM ${values('EXCLUDED')}
       RETURNING xmax = 0 AS inserted
     )
     SELECT count(*) FILTER (WHERE inserted)::int AS added,
            count(*) FILTER (WHERE NOT inserted)::int AS updated
     FROM written`,
    [
      userId,
      [...items.keys()],
      rows.map((t) => t.playCount),
      rows.map((t) => t.lastPlayedAt),
      rows.map((t) => t.isFavorite),
      rows.map((t) => t.played),
      rows.map((t) => t.playbackPositionTicks),
      rows.map((t) => t.runtimeTicks),
      media,
    ]
  )
  const { added, updated } = result.rows[0]
  return { added, updated, unchanged: items.size - added - updated }
}
