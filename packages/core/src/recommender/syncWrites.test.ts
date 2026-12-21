import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { closePool, getPool } from '../lib/db.js'
import { EmbyProvider } from '../media/emby/EmbyProvider.js'
import { syncMovies, syncWatchHistoryForUser } from './movies/sync.js'
import { processEpisodeBatch } from './series/episodeBatch.js'
import { syncSeries } from './series/syncLibrary.js'
import { syncSeriesWatchHistoryForUser } from './series/watchHistorySync.js'

const database = process.env.APERTURE_TEST_DATABASE_URL

test(
  'repeat sync preserves catalog and history tuples while advancing checkpoints',
  { skip: !database },
  async (t) => {
    const fixture = new URL(database!)
    assert.ok(
      ['localhost', '127.0.0.1'].includes(fixture.hostname) &&
        fixture.pathname.startsWith('/aperture_test')
    )
    process.env.DATABASE_URL = fixture.toString()
    const pool = getPool()
    const db = await pool.connect()
    try {
      // Isolate the real tables, indexes and triggers without requiring pgvector.
      const schema = 'sync_' + randomUUID().replaceAll('-', '')
      await db.query(`BEGIN; CREATE SCHEMA ${schema}; SET LOCAL search_path TO ${schema}`)
      await db.query(`CREATE TABLE users (id uuid PRIMARY KEY, updated_at timestamptz,
      watch_history_synced_at timestamptz, series_watch_history_synced_at timestamptz)`)
      for (const name of [
        '0005_updated_at_trigger',
        '0006_movies',
        '0008_watch_history',
        '0014_fix_rating_columns',
        '0016_movie_library_id',
        '0022_expanded_movie_metadata',
        '0028_series_table',
        '0029_episodes_table',
        '0032_watch_history_episodes',
        '0045_watch_history_unique_indexes',
        '0048_studio_jsonb',
        '0114_watch_history_playback_progress',
      ]) {
        await db.query(
          await readFile(new URL(`../../../../db/migrations/${name}.sql`, import.meta.url), 'utf8')
        )
      }
      const user = randomUUID()
      await db.query('INSERT INTO users (id) VALUES ($1)', [user])
      const settings: Record<string, string> = {
        media_server_type: 'emby',
        media_server_base_url: 'http://emby.test',
        media_server_api_key: 'fixture',
      }
      t.mock.timers.enable({ apis: ['setTimeout'] })
      t.mock.method(pool, 'query', async (sql: string, args: unknown[] = []) => {
        if (sql.includes('FROM system_settings'))
          return { rows: [{ value: settings[String(args[0])] }] }
        if (sql.includes('FROM library_config'))
          return { rows: [{ provider_library_id: 'library' }] }
        if (
          sql.includes('FROM user_preferences') ||
          sql.includes('INSERT INTO job_runs') ||
          sql.includes('UPDATE job_config')
        )
          return { rows: [] }
        return db.query(sql, args)
      })

      const common = { year: 2024, communityRating: 8.456, directors: ['One', 'Two'] }
      const movie = { ...common, id: 'movie', name: 'Film', genres: ['Mystery'] }
      const series = { ...common, id: 'series', name: 'Show', airDays: ['Monday'] }
      const episode = {
        ...common,
        id: 'episode',
        name: 'Pilot',
        seriesId: 'series',
        seriesName: 'Show',
        seasonNumber: 1,
        episodeNumber: 1,
      }
      const history = {
        movieId: movie.id,
        episodeId: episode.id,
        playCount: 1,
        isFavorite: false,
        playbackPositionTicks: null as number | null,
      }
      const watched = [history]
      const provider = EmbyProvider.prototype
      t.mock.method(provider, 'getMovies', async () => ({ items: [movie], totalRecordCount: 1 }))
      t.mock.method(provider, 'getSeries', async () => ({ items: [series], totalRecordCount: 1 }))
      t.mock.method(provider, 'getEpisodes', async () => ({
        items: [episode],
        totalRecordCount: 1,
      }))
      t.mock.method(provider, 'getWatchHistory', async () => watched)
      t.mock.method(provider, 'getSeriesWatchHistory', async () => watched)
      const syncHistory = async () => [
        await syncWatchHistoryForUser(user, 'provider', true),
        await syncSeriesWatchHistoryForUser(user, 'provider', true),
      ]
      // ctid changes on every UPDATE, even when NOW() is constant inside the transaction.
      const tuples = async () =>
        (
          await db.query(`
      SELECT id, ctid FROM movies UNION ALL SELECT id, ctid FROM series
      UNION ALL SELECT id, ctid FROM episodes UNION ALL SELECT id, ctid FROM watch_history ORDER BY id
    `)
        ).rows

      assert.equal((await syncMovies()).added, 1)
      const initial = await syncSeries()
      assert.equal(initial.seriesAdded, 1)
      assert.equal(initial.episodesAdded, 1)
      for (const result of await syncHistory()) assert.equal(result.added, 1)
      const before = await tuples()
      assert.equal(before.length, 5)
      await db.query(
        'UPDATE users SET watch_history_synced_at = NULL, series_watch_history_synced_at = NULL'
      )

      const movies = await syncMovies()
      assert.equal(movies.updated, 0)
      assert.equal(movies.unchanged, 1)
      const tv = await syncSeries()
      assert.equal(tv.seriesUpdated + tv.episodesUpdated, 0)
      assert.equal(tv.seriesUnchanged, 1)
      assert.equal(tv.episodesUnchanged, 1)
      for (const result of await syncHistory()) {
        assert.deepEqual(result, { synced: 1, added: 0, updated: 0, unchanged: 1, removed: 0 })
      }
      assert.deepEqual(await tuples(), before)
      const checkpoints = await db.query(
        'SELECT watch_history_synced_at, series_watch_history_synced_at FROM users'
      )
      assert.ok(
        checkpoints.rows[0].watch_history_synced_at &&
          checkpoints.rows[0].series_watch_history_synced_at
      )

      // Simulate discovery of an existing episode after the initial ID lookup.
      const seriesDbId = (await db.query('SELECT id FROM series')).rows[0].id
      const prepared = { episode, seriesDbId, posterUrl: null, runtimeMinutes: null }
      assert.deepEqual(await processEpisodeBatch([prepared, prepared], new Set(), new Set()), {
        added: 0,
        updated: 0,
        unchanged: 1,
      })
      assert.deepEqual(await tuples(), before)

      movie.genres.push('Drama')
      series.airDays = []
      episode.directors = ['Three']
      history.playbackPositionTicks = 6_000_000_000
      assert.equal((await syncMovies()).updated, 1)
      const changed = await syncSeries()
      assert.equal(changed.seriesUpdated, 1)
      assert.equal(changed.episodesUpdated, 1)
      for (const result of await syncHistory()) assert.equal(result.updated, 1)
      history.playbackPositionTicks = null
      for (const result of await syncHistory()) assert.equal(result.updated, 1)

      movie.id = 'replacement-movie'
      series.id = episode.seriesId = 'replacement-series'
      assert.equal((await syncMovies()).updated, 1)
      assert.equal((await syncSeries()).seriesUpdated, 1)
      assert.equal((await tuples()).length, 5)

      watched.length = 0
      for (const sync of [syncWatchHistoryForUser, syncSeriesWatchHistoryForUser]) {
        assert.equal((await sync(user, 'provider', false)).removed, 0)
        assert.equal((await sync(user, 'provider', true)).removed, 1)
      }
      assert.equal((await tuples()).length, 3)
    } finally {
      await db.query('ROLLBACK')
      db.release()
      await closePool()
    }
  }
)
