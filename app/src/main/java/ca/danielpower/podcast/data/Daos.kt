package ca.danielpower.podcast.data

import androidx.room.Dao
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.Query
import androidx.room.Transaction
import kotlinx.coroutines.flow.Flow

@Dao
interface PodcastDao {
    @Query("SELECT * FROM podcasts WHERE subscribed = 1 ORDER BY title COLLATE NOCASE")
    fun observeSubscribed(): Flow<List<Podcast>>

    @Query("SELECT * FROM podcasts WHERE subscribed = 1")
    suspend fun getSubscribed(): List<Podcast>

    @Query("SELECT * FROM podcasts WHERE id = :id")
    fun observe(id: Long): Flow<Podcast?>

    @Query("SELECT * FROM podcasts WHERE id = :id")
    suspend fun get(id: Long): Podcast?

    @Query("SELECT * FROM podcasts WHERE feedUrl = :feedUrl")
    suspend fun getByFeedUrl(feedUrl: String): Podcast?

    @Query("UPDATE podcasts SET subscribed = :subscribed, openedAt = :now WHERE id = :id")
    suspend fun setSubscribed(id: Long, subscribed: Boolean, now: Long)

    /**
     * Deletes unsubscribed podcasts not opened since [cutoff] that have nothing left in use: no
     * episode queued, downloaded or downloading, none started (so listening history survives), and no
     * statistics (so the Statistics tab can still name it).
     */
    @Query(
        """DELETE FROM podcasts WHERE subscribed = 0 AND openedAt < :cutoff AND NOT EXISTS (
        SELECT 1 FROM episodes e WHERE e.podcastId = podcasts.id AND (e.queuePosition IS NOT NULL
        OR e.localPath IS NOT NULL OR e.downloadState IN ('QUEUED', 'DOWNLOADING')
        OR e.played = 1 OR e.positionMs > 0 OR e.lastPlayedAt IS NOT NULL))
        AND NOT EXISTS (SELECT 1 FROM daily_stats s WHERE s.podcastId = podcasts.id)""",
    )
    suspend fun deleteUnused(cutoff: Long)

    @Insert(onConflict = OnConflictStrategy.IGNORE)
    suspend fun insert(podcast: Podcast): Long

    /** Updates what the feed says, leaving the subscription alone. */
    @Query(
        """UPDATE podcasts SET title = :title, author = :author, artworkUrl = COALESCE(:artworkUrl, artworkUrl),
        description = :description, funding = :funding WHERE id = :id""",
    )
    suspend fun updateFeedInfo(
        id: Long,
        title: String,
        author: String?,
        artworkUrl: String?,
        description: String?,
        funding: List<FundingLink>,
    )

    @Query("UPDATE podcasts SET openedAt = :now WHERE id = :id")
    suspend fun markOpened(id: Long, now: Long)

    @Query("UPDATE podcasts SET catchUpEpisodeId = :episodeId WHERE id = :id")
    suspend fun setCatchUp(id: Long, episodeId: Long?)

    /** Only one podcast binges at a time, so this also ends any other binge. */
    @Query("UPDATE podcasts SET bingeing = CASE WHEN id = :id THEN 1 ELSE 0 END")
    suspend fun setBingeing(id: Long?)

    @Query("SELECT * FROM podcasts WHERE bingeing = 1 LIMIT 1")
    fun observeBingeing(): Flow<Podcast?>

    @Query("SELECT * FROM podcasts WHERE bingeing = 1 LIMIT 1")
    suspend fun getBingeing(): Podcast?

    @Query("SELECT * FROM podcasts WHERE catchUpEpisodeId = :episodeId")
    suspend fun getCatchingUpOn(episodeId: Long): Podcast?

    /** Every podcast catching up, with how far it has got. Episodes are counted oldest first. */
    @Query(
        """SELECT p.id AS podcastId, c.id AS episodeId,
        (SELECT COUNT(*) FROM episodes e WHERE e.podcastId = p.id
            AND (e.publishedAt < c.publishedAt OR (e.publishedAt = c.publishedAt AND e.id <= c.id))) AS number,
        (SELECT COUNT(*) FROM episodes e WHERE e.podcastId = p.id) AS total
        FROM podcasts p JOIN episodes c ON c.id = p.catchUpEpisodeId""",
    )
    fun observeCatchUps(): Flow<List<CatchUpProgress>>
}

private const val EPISODE_WITH_PODCAST = """
    SELECT e.*, p.id AS podcast_id, p.title AS podcast_title, p.artworkUrl AS podcast_artworkUrl
    FROM episodes e JOIN podcasts p ON p.id = e.podcastId
"""

/**
 * As [EPISODE_WITH_PODCAST], but leaving out the show notes, for lists. Lists don't show them, and
 * they can run to many KB each: a long back catalogue's page read megabytes of them, and again every
 * few seconds while playing, as each saved position re-runs the open queries.
 */
private const val EPISODE_LIST_ITEM = """
    SELECT e.id, e.podcastId, e.guid, e.title, NULL AS description, e.audioUrl, e.publishedAt, e.durationMs,
    e.artworkUrl, e.downloadState, e.localPath, e.downloadedBytes, e.downloadTotalBytes, e.positionMs, e.played,
    e.queuePosition, e.removedFromQueueAt, e.link, e.seasonNumber, e.episodeNumber, e.chaptersUrl,
    e.chaptersLoaded, e.lastPlayedAt, e.sponsorStatus, e.serverEpisodeId, e.serverRequestedAt, p.id AS podcast_id, p.title AS podcast_title, p.artworkUrl AS podcast_artworkUrl
    FROM episodes e JOIN podcasts p ON p.id = e.podcastId
"""

@Dao
abstract class EpisodeDao {
    @Query("$EPISODE_LIST_ITEM WHERE e.queuePosition IS NOT NULL ORDER BY e.queuePosition")
    abstract fun observeQueue(): Flow<List<EpisodeWithPodcast>>

    @Query("$EPISODE_LIST_ITEM WHERE e.queuePosition IS NOT NULL ORDER BY e.queuePosition")
    abstract suspend fun getQueue(): List<EpisodeWithPodcast>

    /**
     * While bingeing: the episode the podcast is catching up on, then every unplayed episode after
     * it, oldest first.
     */
    @Query(
        """$EPISODE_LIST_ITEM JOIN episodes c ON c.id = p.catchUpEpisodeId WHERE p.bingeing = 1
        AND (e.id = c.id OR (e.played = 0 AND (e.publishedAt > c.publishedAt
            OR (e.publishedAt = c.publishedAt AND e.id > c.id))))
        ORDER BY e.publishedAt, e.id""",
    )
    abstract fun observeBingeList(): Flow<List<EpisodeWithPodcast>>

    @Query(
        """$EPISODE_LIST_ITEM JOIN episodes c ON c.id = p.catchUpEpisodeId WHERE p.bingeing = 1
        AND (e.id = c.id OR (e.played = 0 AND (e.publishedAt > c.publishedAt
            OR (e.publishedAt = c.publishedAt AND e.id > c.id))))
        ORDER BY e.publishedAt, e.id""",
    )
    abstract suspend fun getBingeList(): List<EpisodeWithPodcast>

    /** Every episode that has been played, most recently played first. */
    @Query("$EPISODE_LIST_ITEM WHERE e.lastPlayedAt IS NOT NULL ORDER BY e.lastPlayedAt DESC")
    abstract fun observeHistory(): Flow<List<EpisodeWithPodcast>>

    @Query("$EPISODE_LIST_ITEM WHERE e.podcastId = :podcastId ORDER BY e.publishedAt DESC")
    abstract fun observeForPodcast(podcastId: Long): Flow<List<EpisodeWithPodcast>>

    @Query("$EPISODE_WITH_PODCAST WHERE e.id = :id")
    abstract suspend fun getWithPodcast(id: Long): EpisodeWithPodcast?

    @Query("SELECT * FROM episodes WHERE id = :id")
    abstract suspend fun get(id: Long): Episode?

    @Query("SELECT * FROM episodes WHERE podcastId = :podcastId")
    abstract suspend fun getForPodcast(podcastId: Long): List<Episode>

    /** The oldest unplayed episode after the given one (by date, then id), for catching up. */
    @Query(
        """SELECT * FROM episodes WHERE podcastId = :podcastId AND played = 0
        AND (publishedAt > :publishedAt OR (publishedAt = :publishedAt AND id > :id))
        ORDER BY publishedAt, id LIMIT 1""",
    )
    abstract suspend fun nextUnplayedAfter(podcastId: Long, publishedAt: Long, id: Long): Episode?

    @Query("SELECT guid FROM episodes WHERE podcastId = :podcastId")
    abstract suspend fun getGuids(podcastId: Long): List<String>

    @Insert(onConflict = OnConflictStrategy.IGNORE)
    abstract suspend fun insertAll(episodes: List<Episode>): List<Long>

    /** Every episode downloaded to the phone. */
    @Query("$EPISODE_LIST_ITEM WHERE e.localPath IS NOT NULL")
    abstract fun observeDownloads(): Flow<List<EpisodeWithPodcast>>

    @Query("SELECT MAX(queuePosition) FROM episodes")
    abstract suspend fun maxQueuePosition(): Long?

    @Query("SELECT MIN(queuePosition) FROM episodes")
    abstract suspend fun minQueuePosition(): Long?

    @Query("UPDATE episodes SET queuePosition = :position, removedFromQueueAt = NULL WHERE id = :id")
    abstract suspend fun setQueuePosition(id: Long, position: Long)

    @Query("UPDATE episodes SET queuePosition = NULL, removedFromQueueAt = :now WHERE id = :id")
    abstract suspend fun removeFromQueue(id: Long, now: Long)

    /** Downloaded episodes that left the queue before [cutoff]. */
    @Query(
        """SELECT * FROM episodes WHERE queuePosition IS NULL AND localPath IS NOT NULL
        AND removedFromQueueAt IS NOT NULL AND removedFromQueueAt < :cutoff""",
    )
    abstract suspend fun getExpiredDownloads(cutoff: Long): List<Episode>

    @Query("UPDATE episodes SET downloadState = :state, localPath = :localPath WHERE id = :id")
    abstract suspend fun setDownload(id: Long, state: DownloadState, localPath: String?)

    @Query("UPDATE episodes SET positionMs = :positionMs WHERE id = :id")
    abstract suspend fun setPosition(id: Long, positionMs: Long)

    /** Stores the length the player found, when the feed's is missing or more than a second off. */
    @Query(
        """UPDATE episodes SET durationMs = :durationMs
        WHERE id = :id AND (durationMs IS NULL OR ABS(durationMs - :durationMs) > 1000)""",
    )
    abstract suspend fun setDuration(id: Long, durationMs: Long)

    /** A download that was stopped part way goes back to waiting, unless it was cancelled meanwhile. */
    @Query("UPDATE episodes SET downloadState = 'QUEUED' WHERE id = :id AND downloadState = 'DOWNLOADING'")
    abstract suspend fun markDownloadWaiting(id: Long)

    @Query("SELECT id FROM episodes WHERE downloadState = 'QUEUED'")
    abstract suspend fun getWaitingDownloads(): List<Long>

    @Query("UPDATE episodes SET lastPlayedAt = :now WHERE id = :id")
    abstract suspend fun setLastPlayed(id: Long, now: Long)

    /** Marks an episode skipped in a binge as played (or takes that back), keeping its position. */
    @Query("UPDATE episodes SET played = :played WHERE id = :id")
    abstract suspend fun setPlayed(id: Long, played: Boolean)

    /** Downloads of the podcast's that aren't queued, so they're deleted after the usual week. */
    @Query(
        """UPDATE episodes SET removedFromQueueAt = :now WHERE podcastId = :podcastId
        AND queuePosition IS NULL AND localPath IS NOT NULL AND removedFromQueueAt IS NULL""",
    )
    abstract suspend fun expireUnqueued(podcastId: Long, now: Long)

    @Query(
        """SELECT id FROM episodes WHERE podcastId = :podcastId AND queuePosition IS NULL
        AND downloadState IN ('QUEUED', 'DOWNLOADING')""",
    )
    abstract suspend fun getUnqueuedDownloads(podcastId: Long): List<Long>

    @Query("UPDATE episodes SET played = 1, positionMs = 0 WHERE id = :id")
    abstract suspend fun markPlayed(id: Long)

    /** Appends to the end of the queue, unless the episode is already queued. */
    @Transaction
    open suspend fun appendToQueue(id: Long) {
        val episode = get(id) ?: return
        if (episode.queuePosition != null) return
        setQueuePosition(id, (maxQueuePosition() ?: 0) + 1)
    }

    /** Moves the episode to the front of the queue, adding it if needed. */
    @Transaction
    open suspend fun moveToFront(id: Long) {
        setQueuePosition(id, (minQueuePosition() ?: 0) - 1)
    }

    /** Rewrites queue positions so they follow the given order. */
    @Transaction
    open suspend fun reorderQueue(orderedIds: List<Long>) {
        orderedIds.forEachIndexed { index, id -> setQueuePosition(id, index.toLong()) }
    }

    @Query("SELECT id FROM episodes WHERE podcastId = :podcastId AND guid = :guid")
    abstract suspend fun getId(podcastId: Long, guid: String): Long?

    @Query("$EPISODE_WITH_PODCAST WHERE e.id = :id")
    abstract fun observeWithPodcast(id: Long): Flow<EpisodeWithPodcast?>

    /**
     * Updates an episode already known with what the feed says now, so corrections (a new audio URL,
     * a fixed title) are picked up. The feed's duration is only taken for episodes never played:
     * once one has been, the player has stored its real length.
     *
     * Episodes the feed says nothing new about are left alone: rewriting every one of them, show notes
     * and all, on each hourly refresh wrote megabytes for no change.
     */
    @Query(
        """UPDATE episodes SET title = :title, audioUrl = :audioUrl, artworkUrl = COALESCE(:artworkUrl, artworkUrl),
        publishedAt = CASE WHEN :publishedAt > 0 THEN :publishedAt ELSE publishedAt END,
        durationMs = CASE WHEN lastPlayedAt IS NULL THEN COALESCE(:durationMs, durationMs) ELSE durationMs END,
        link = :link, seasonNumber = :seasonNumber, episodeNumber = :episodeNumber,
        chaptersUrl = :chaptersUrl, description = :description WHERE podcastId = :podcastId AND guid = :guid
        AND (title IS NOT :title OR audioUrl IS NOT :audioUrl
            OR (:artworkUrl IS NOT NULL AND artworkUrl IS NOT :artworkUrl)
            OR (:publishedAt > 0 AND publishedAt != :publishedAt)
            OR (lastPlayedAt IS NULL AND :durationMs IS NOT NULL AND durationMs IS NOT :durationMs)
            OR link IS NOT :link OR seasonNumber IS NOT :seasonNumber OR episodeNumber IS NOT :episodeNumber
            OR chaptersUrl IS NOT :chaptersUrl OR description IS NOT :description)""",
    )
    abstract suspend fun updateMetadata(
        podcastId: Long,
        guid: String,
        title: String,
        audioUrl: String,
        artworkUrl: String?,
        publishedAt: Long,
        durationMs: Long?,
        link: String?,
        seasonNumber: Int?,
        episodeNumber: Int?,
        chaptersUrl: String?,
        description: String?,
    )

    @Transaction
    open suspend fun updateAllMetadata(podcastId: Long, parsed: List<ParsedEpisode>) {
        for (item in parsed) {
            updateMetadata(
                podcastId,
                item.guid,
                item.title,
                item.audioUrl,
                item.artworkUrl,
                item.publishedAt,
                item.durationMs,
                item.link,
                item.seasonNumber,
                item.episodeNumber,
                item.chaptersUrl,
                item.description,
            )
        }
    }

    @Query("UPDATE episodes SET sponsorStatus = :status, serverEpisodeId = COALESCE(:serverId, serverEpisodeId) WHERE id = :id")
    abstract suspend fun setSponsorStatus(id: Long, status: SponsorStatus, serverId: Long?)

    /** Notes when the server was first asked for the episode; later calls keep the first time. */
    @Query("UPDATE episodes SET serverRequestedAt = COALESCE(serverRequestedAt, :now) WHERE id = :id")
    abstract suspend fun markServerRequested(id: Long, now: Long)

    @Query("UPDATE episodes SET sponsorStatus = 'NONE', serverEpisodeId = NULL, serverRequestedAt = NULL WHERE id = :id")
    abstract suspend fun clearSponsor(id: Long)

    /** Downloaded from the server, with sponsor chapters still to come. */
    @Query("SELECT * FROM episodes WHERE sponsorStatus = 'CHECKING' AND serverEpisodeId IS NOT NULL")
    abstract suspend fun getCheckingSponsors(): List<Episode>

    @Query("SELECT COUNT(*) FROM episodes WHERE sponsorStatus = 'WAITING'")
    abstract fun observeWaitingForServer(): Flow<Int>

    @Query("SELECT * FROM chapters WHERE episodeId = :episodeId ORDER BY startMs")
    abstract suspend fun getChapters(episodeId: Long): List<Chapter>

    @Query("SELECT * FROM chapters WHERE episodeId = :episodeId ORDER BY startMs")
    abstract fun observeChapters(episodeId: Long): Flow<List<Chapter>>

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    abstract suspend fun insertChapters(chapters: List<Chapter>)

    @Query("DELETE FROM chapters WHERE episodeId = :episodeId")
    abstract suspend fun deleteChapters(episodeId: Long)

    @Query("UPDATE episodes SET chaptersLoaded = 1 WHERE id = :episodeId")
    abstract suspend fun markChaptersLoaded(episodeId: Long)

    @Transaction
    open suspend fun replaceChapters(episodeId: Long, chapters: List<Chapter>) {
        deleteChapters(episodeId)
        insertChapters(chapters)
        markChaptersLoaded(episodeId)
    }
}

@Dao
abstract class StatsDao {
    /** Each podcast's totals for the days from [fromDay] to [toDay], inclusive. */
    @Query(
        """SELECT s.podcastId, p.title, p.artworkUrl, SUM(s.listenedMs) AS listenedMs,
        SUM(s.silenceSavedMs) AS silenceSavedMs, SUM(s.finished) AS finished, SUM(s.downloadedBytes) AS downloadedBytes,
        SUM(s.sponsorSavedMs) AS sponsorSavedMs
        FROM daily_stats s LEFT JOIN podcasts p ON p.id = s.podcastId
        WHERE s.day BETWEEN :fromDay AND :toDay GROUP BY s.podcastId""",
    )
    abstract fun observeByPodcast(fromDay: Long, toDay: Long): Flow<List<PodcastStats>>

    /** The first day anything was recorded, or null if nothing has been yet. */
    @Query("SELECT MIN(day) FROM daily_stats")
    abstract fun observeFirstDay(): Flow<Long?>

    @Query("INSERT OR IGNORE INTO daily_stats (day, podcastId, listenedMs, silenceSavedMs, finished, downloadedBytes, sponsorSavedMs) VALUES (:day, :podcastId, 0, 0, 0, 0, 0)")
    abstract suspend fun ensureRow(day: Long, podcastId: Long)

    @Query(
        """UPDATE daily_stats SET listenedMs = listenedMs + :listenedMs, silenceSavedMs = silenceSavedMs + :silenceSavedMs,
        finished = finished + :finished, downloadedBytes = downloadedBytes + :downloadedBytes,
        sponsorSavedMs = sponsorSavedMs + :sponsorSavedMs
        WHERE day = :day AND podcastId = :podcastId""",
    )
    abstract suspend fun addTo(day: Long, podcastId: Long, listenedMs: Long, silenceSavedMs: Long, finished: Int, downloadedBytes: Long, sponsorSavedMs: Long)

    /** Adds to the podcast's numbers for the day. */
    @Transaction
    open suspend fun add(
        day: Long,
        podcastId: Long,
        listenedMs: Long = 0,
        silenceSavedMs: Long = 0,
        finished: Int = 0,
        downloadedBytes: Long = 0,
        sponsorSavedMs: Long = 0,
    ) {
        ensureRow(day, podcastId)
        addTo(day, podcastId, listenedMs, silenceSavedMs, finished, downloadedBytes, sponsorSavedMs)
    }
}
