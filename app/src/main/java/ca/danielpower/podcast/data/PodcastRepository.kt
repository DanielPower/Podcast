package ca.danielpower.podcast.data

import android.content.Context
import android.net.Uri
import android.util.Log
import ca.danielpower.podcast.work.Downloads
import ca.danielpower.podcast.work.SponsorCheck
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import okhttp3.Cache
import okhttp3.CacheControl
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.File
import java.io.IOException
import java.time.LocalDate
import java.util.concurrent.TimeUnit

data class RefreshResult(val newEpisodes: Int, val failedFeeds: Int, val feeds: Int)

/** Where an episode's audio should come from, according to the sponsor server. */
sealed interface ServerAudio {
    /** The server has it: download [path] from there. */
    data class Ready(val path: String, val serverId: Long, val chaptersPath: String?, val analysisFailed: Boolean) : ServerAudio
    /** The server is still fetching it; ask again in a while. */
    data object Wait : ServerAudio
    /** The server can't get it. */
    data object Failed : ServerAudio
}

/** Progress of importing subscriptions from an OPML file. */
data class OpmlImport(
    /** The file is still being read, so [total] isn't known yet. */
    val reading: Boolean = false,
    val total: Int = 0,
    val done: Int = 0,
    val added: Int = 0,
    val failed: Int = 0,
    /** Set when the file couldn't be read at all. */
    val unreadable: Boolean = false,
) {
    val running get() = reading || (!unreadable && done < total)
}

class PodcastRepository(
    private val context: Context,
    private val db: AppDatabase,
    private val client: OkHttpClient,
    private val settings: SettingsStore,
    val sponsorServer: SponsorServer,
) {
    private val podcasts = db.podcastDao()
    private val episodes = db.episodeDao()
    private val stats = db.statsDao()

    val directory = DirectorySearch(client)

    /**
     * Fetches feeds with a cache, so a refresh asks the server whether the feed changed (ETag or
     * Last-Modified) and an unchanged one answers 304 with no body. Only feeds use it: Coil keeps
     * its own cache of the artwork.
     */
    private val feedClient = client.newBuilder()
        .cache(Cache(File(context.cacheDir, "feeds"), 50L * 1024 * 1024))
        .build()

    /** For work that should finish even if the screen that started it is closed. */
    private val appScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    /** One sponsor check at a time, so two callers don't load the same chapters twice. */
    private val sponsorCheckLock = Mutex()

    fun observePodcasts() = podcasts.observeSubscribed()
    fun observePodcast(id: Long) = podcasts.observe(id)
    fun observeQueue() = episodes.observeQueue()
    fun observeEpisodes(podcastId: Long) = episodes.observeForPodcast(podcastId)
    fun observeHistory() = episodes.observeHistory()
    fun observeCatchUps() = podcasts.observeCatchUps()
    fun observeBinge() = podcasts.observeBingeing()

    /** What plays: the queue, or while bingeing, the binged podcast's episodes in order. */
    @OptIn(ExperimentalCoroutinesApi::class)
    fun observePlayQueue(): Flow<PlayQueue> = podcasts.observeBingeing()
        .distinctUntilChanged()
        .flatMapLatest { binge ->
            if (binge == null) {
                episodes.observeQueue().map { PlayQueue(it, null) }
            } else {
                episodes.observeBingeList().map { PlayQueue(it, binge) }
            }
        }

    suspend fun getPlayQueue(): PlayQueue {
        val binge = podcasts.getBingeing()
        return PlayQueue(if (binge == null) episodes.getQueue() else episodes.getBingeList(), binge)
    }

    private val _messages = MutableSharedFlow<String>(extraBufferCapacity = 4)

    /** Things to tell the user about the queue that happened on their own, like a binge ending. */
    val messages = _messages.asSharedFlow()

    suspend fun getQueue() = episodes.getQueue()
    suspend fun getEpisode(id: Long) = episodes.getWithPodcast(id)

    /** The id of the podcast with this feed, if it's in the database already. */
    suspend fun findPodcastId(feedUrl: String) = podcasts.getByFeedUrl(feedUrl)?.id

    /**
     * Loads a feed so its page can be shown, and its episodes queued, without subscribing.
     * Returns the podcast's id.
     */
    suspend fun open(feedUrl: String): Long {
        val existing = podcasts.getByFeedUrl(feedUrl) ?: return addFeed(feedUrl)
        if (!existing.subscribed) {
            podcasts.markOpened(existing.id, System.currentTimeMillis())
            // A page opened before shows what it had if the feed can't be fetched now.
            try {
                refresh(existing)
            } catch (e: Exception) {
                Log.w(TAG, "Refresh failed for $feedUrl", e)
            }
        }
        return existing.id
    }

    /** Subscribes to a feed from search, without opening its page first. */
    suspend fun subscribe(feedUrl: String, catchUp: Boolean) {
        subscribe(podcasts.getByFeedUrl(feedUrl)?.id ?: addFeed(feedUrl), catchUp)
    }

    /**
     * Subscribes to a podcast whose feed is already loaded. Its back catalogue isn't downloaded,
     * except for the newest episode so there is something to listen to right away, or, to [catchUp],
     * the oldest.
     */
    suspend fun subscribe(podcastId: Long, catchUp: Boolean) {
        val podcast = podcasts.get(podcastId) ?: return
        if (podcast.subscribed) return
        podcasts.setSubscribed(podcastId, true, System.currentTimeMillis())
        syncSubscriptionsSoon()
        if (catchUp) return startCatchingUp(podcastId)
        val newest = episodes.getForPodcast(podcastId).maxByOrNull { it.publishedAt } ?: return
        if (!newest.played && newest.queuePosition == null && newest.downloadState != DownloadState.DOWNLOADED) {
            startDownload(newest.id)
        }
    }

    /**
     * Unsubscribes: the podcast's episodes leave the queue and their downloads are deleted. It stays
     * in the database, unsubscribed, so its page can still be shown.
     */
    suspend fun unsubscribe(podcastId: Long) {
        if (podcasts.getBingeing()?.id == podcastId) endBinge()
        val now = System.currentTimeMillis()
        for (episode in episodes.getForPodcast(podcastId)) {
            if (episode.queuePosition != null) episodes.removeFromQueue(episode.id, now)
            if (episode.downloadState != DownloadState.NONE || episode.localPath != null) {
                episodes.setDownload(episode.id, DownloadState.NONE, null)
                Downloads.cancel(context, episode.id)
                episode.localPath?.let { File(it).delete() }
                partialFile(episode.id).delete()
            }
        }
        podcasts.setSubscribed(podcastId, false, now)
        podcasts.setCatchUp(podcastId, null)
        syncSubscriptionsSoon()
    }

    /**
     * Starts working through the podcast's back catalogue: its oldest unplayed episode is queued, and
     * each time that one finishes or is dismissed the next is queued at the end. New episodes wait
     * their turn instead of being queued as they come out.
     */
    suspend fun startCatchingUp(podcastId: Long) {
        val first = episodes.nextUnplayedAfter(podcastId, Long.MIN_VALUE, Long.MIN_VALUE)
        podcasts.setCatchUp(podcastId, first?.id)
        first?.let { addToQueue(it.id) }
    }

    /**
     * Stops catching up. The episode it was up to stays queued, and new episodes are queued again.
     * A binge on it ends first.
     */
    suspend fun stopCatchingUp(podcastId: Long) {
        if (podcasts.getBingeing()?.id == podcastId) endBinge()
        podcasts.setCatchUp(podcastId, null)
    }

    /**
     * Replaces the queue with the podcast's episodes from the one it's catching up on, oldest first,
     * until [endBinge]. The queue itself is left as it is underneath. A binge on another podcast ends.
     */
    suspend fun startBinge(podcastId: Long) {
        val podcast = podcasts.get(podcastId) ?: return
        if (podcast.catchUpEpisodeId == null || podcast.bingeing) return
        endBinge()
        podcasts.setBingeing(podcastId)
        prefetchBinge()
    }

    /**
     * Brings the queue back. The episode the binge was on goes to the top of it, so it carries on
     * playing, and catching up carries on from there. Downloads of later episodes the binge started
     * are stopped, and finished ones are deleted after the usual week.
     */
    suspend fun endBinge(message: String? = null) {
        val podcast = podcasts.getBingeing() ?: return
        // Queued before the binge ends, so the player finds it in the queue and keeps playing it.
        podcast.catchUpEpisodeId?.let { id ->
            episodes.moveToFront(id)
            downloadIfNeeded(id)
        }
        podcasts.setBingeing(null)
        for (id in episodes.getUnqueuedDownloads(podcast.id)) cancelDownload(id)
        episodes.expireUnqueued(podcast.id, System.currentTimeMillis())
        message?.let { _messages.tryEmit(it) }
    }

    /** Exit on the queue page. */
    suspend fun exitBinge() {
        val podcast = podcasts.getBingeing() ?: return
        endBinge("Binge ended \u00b7 ${podcast.title} is still catching up")
    }

    /** Keeps the binge's next few episodes downloaded, without downloading the whole back catalogue. */
    private suspend fun prefetchBinge() {
        for (item in episodes.getBingeList().take(BINGE_DOWNLOADS)) downloadIfNeeded(item.episode.id)
    }

    /** Starts downloading an episode that hasn't been, without queuing it. */
    private suspend fun downloadIfNeeded(episodeId: Long) {
        val episode = episodes.get(episodeId) ?: return
        if (episode.downloadState != DownloadState.NONE) return
        episodes.setDownload(episodeId, DownloadState.QUEUED, null)
        Downloads.enqueue(context, episodeId)
    }

    /** What a step of catching up did, so undoing the dismissal that caused it can take it back. */
    private data class CatchUpStep(val podcastId: Long, val from: Long, val next: Long?, val nextWasQueued: Boolean)

    private var lastCatchUpStep: CatchUpStep? = null

    /**
     * Called when an episode leaves the queue by finishing or being dismissed. If a podcast was
     * catching up on it, the next unplayed episode is queued; after the newest, catching up ends.
     */
    private suspend fun catchUpAfter(episode: Episode): CatchUpStep? {
        val podcast = podcasts.getCatchingUpOn(episode.id) ?: return null
        val next = episodes.nextUnplayedAfter(podcast.id, episode.publishedAt, episode.id)
        podcasts.setCatchUp(podcast.id, next?.id)
        if (podcast.bingeing) {
            // The binge already lists the next episode, and the queue gets it when the binge ends.
            if (next == null) endBinge("Caught up on ${podcast.title}")
            return CatchUpStep(podcast.id, episode.id, next?.id, nextWasQueued = true)
        }
        next?.let { addToQueue(it.id) }
        return CatchUpStep(podcast.id, episode.id, next?.id, next?.queuePosition != null)
    }

    private val _opmlImport = MutableStateFlow<OpmlImport?>(null)
    val opmlImport = _opmlImport.asStateFlow()

    /**
     * Subscribes to every feed in an OPML file, in the background. Unlike subscribing from search,
     * nothing is downloaded: a long list would otherwise fill the queue at once.
     */
    fun importOpml(uri: Uri) {
        if (_opmlImport.value?.running == true) return
        _opmlImport.value = OpmlImport(reading = true)
        appScope.launch {
            val urls = try {
                withContext(Dispatchers.IO) {
                    context.contentResolver.openInputStream(uri)!!.use { Opml.parseFeedUrls(it) }
                }
            } catch (e: Exception) {
                Log.w(TAG, "Couldn't read OPML file", e)
                _opmlImport.value = OpmlImport(unreadable = true)
                return@launch
            }
            var progress = OpmlImport(total = urls.size)
            _opmlImport.value = progress
            for (url in urls) {
                progress = try {
                    val existing = podcasts.getByFeedUrl(url)
                    if (existing?.subscribed == true) {
                        progress.copy(done = progress.done + 1)
                    } else {
                        podcasts.setSubscribed(existing?.id ?: addFeed(url), true, System.currentTimeMillis())
                        progress.copy(done = progress.done + 1, added = progress.added + 1)
                    }
                } catch (e: Exception) {
                    Log.w(TAG, "Couldn't import $url", e)
                    progress.copy(done = progress.done + 1, failed = progress.failed + 1)
                }
                _opmlImport.value = progress
            }
            syncSubscriptionsSoon()
        }
    }

    /** Writes the subscriptions to an OPML file, and returns how many there were. */
    suspend fun exportOpml(uri: Uri): Int {
        val subscribed = podcasts.getSubscribed()
        withContext(Dispatchers.IO) {
            context.contentResolver.openOutputStream(uri, "wt")!!.use { Opml.write(subscribed.sortedBy { p -> p.title.lowercase() }, it) }
        }
        return subscribed.size
    }

    /** Adds a feed's podcast and episodes, unsubscribed, and returns the podcast's id. */
    private suspend fun addFeed(feedUrl: String): Long {
        val feed = fetchFeed(feedUrl)
        val podcastId = podcasts.insert(
            Podcast(
                feedUrl = feedUrl,
                title = feed.title,
                author = feed.author,
                artworkUrl = feed.artworkUrl,
                description = feed.description,
                funding = feed.funding,
                subscribed = false,
                openedAt = System.currentTimeMillis(),
            ),
        )
        // Added meanwhile by another call.
        if (podcastId <= 0) return podcasts.getByFeedUrl(feedUrl)!!.id
        episodes.insertAll(feed.episodes.map { it.toEntity(podcastId) })
        saveInlineChapters(podcastId, feed.episodes)
        return podcastId
    }

    /** Checks every subscribed feed for new episodes and, if auto-download is on, starts downloading them. */
    suspend fun refreshAll(): RefreshResult {
        val subscribed = podcasts.getSubscribed()
        var newEpisodes = 0
        var failed = 0
        for (podcast in subscribed) {
            try {
                newEpisodes += refresh(podcast)
            } catch (e: Exception) {
                Log.w(TAG, "Refresh failed for ${podcast.feedUrl}", e)
                failed++
            }
        }
        return RefreshResult(newEpisodes, failed, subscribed.size)
    }

    /** Returns how many new episodes the feed had. */
    private suspend fun refresh(podcast: Podcast): Int {
        // Unchanged since the last refresh: nothing new to store.
        val feed = fetchFeed(podcast.feedUrl, skipIfUnchanged = true) ?: return 0
        podcasts.updateFeedInfo(podcast.id, feed.title, feed.author, feed.artworkUrl, feed.description, feed.funding)
        val known = episodes.getGuids(podcast.id).toHashSet()
        val (old, fresh) = feed.episodes.distinctBy { it.guid }.partition { it.guid in known }
        episodes.updateAllMetadata(podcast.id, old)
        val ids = episodes.insertAll(fresh.map { it.toEntity(podcast.id) })
        saveInlineChapters(podcast.id, feed.episodes)
        val added = ids.filter { it > 0 }
        // A podcast catching up gets to new episodes in turn.
        if (podcast.subscribed && podcast.catchUpEpisodeId == null && settings.current.autoDownload) {
            added.forEach { startDownload(it) }
        }
        return added.size
    }

    /** Stores chapters given inline in the feed, for episodes whose chapters aren't loaded yet. */
    private suspend fun saveInlineChapters(podcastId: Long, parsed: List<ParsedEpisode>) {
        val withChapters = parsed.filter { it.inlineChapters.isNotEmpty() }
        if (withChapters.isEmpty()) return
        val byGuid = episodes.getForPodcast(podcastId).associateBy { it.guid }
        for (item in withChapters) {
            val episode = byGuid[item.guid] ?: continue
            if (episode.chaptersLoaded) continue
            episodes.replaceChapters(episode.id, item.inlineChapters.map { it.toEntity(episode.id) })
        }
    }

    // Sponsor server.

    fun observeWaitingForServer() = episodes.observeWaitingForServer()

    /** Checks a token with the server and, if it's good, keeps it and sends the subscriptions. */
    suspend fun connectSponsorServer(token: String) {
        sponsorServer.connect(token)
        // The token is good; a failed first sync is retried with the next refresh.
        syncSponsorServer()
    }

    /** Forgets the token. Episodes waiting on the server download from their feeds instead. */
    suspend fun disconnectSponsorServer() {
        sponsorServer.disconnect()
        for (id in episodes.getWaitingDownloads()) Downloads.enqueue(context, id, replace = true)
    }

    /** Sends the subscriptions to the server in the background, if there is one. */
    private fun syncSubscriptionsSoon() {
        if (!sponsorServer.enabled) return
        appScope.launch {
            try {
                syncSubscriptions()
            } catch (e: Exception) {
                Log.w(TAG, "Couldn't send subscriptions to the sponsor server", e)
            }
        }
    }

    private suspend fun syncSubscriptions() {
        sponsorServer.syncSubscriptions(podcasts.getSubscribed().map { it.feedUrl })
    }

    /**
     * Run with each refresh: sends the subscriptions and picks up sponsor chapters that are ready.
     * Errors are logged, not thrown, so a server that's down doesn't fail the refresh.
     */
    suspend fun syncSponsorServer() {
        if (!sponsorServer.enabled) return
        try {
            syncSubscriptions()
            if (checkSponsors()) SponsorCheck.schedule(context)
        } catch (e: Exception) {
            Log.w(TAG, "Sponsor server sync failed", e)
        }
    }

    /** Asks the server for an episode's audio, for [ca.danielpower.podcast.work.DownloadWorker]. */
    suspend fun serverAudio(episode: Episode): ServerAudio {
        val podcast = podcasts.get(episode.podcastId) ?: return ServerAudio.Failed
        val now = System.currentTimeMillis()
        episodes.markServerRequested(episode.id, now)
        val waitingSince = episode.serverRequestedAt ?: now
        val result = try {
            sponsorServer.request(podcast.feedUrl, episode.guid)
        } catch (e: UnauthorizedException) {
            return ServerAudio.Failed
        } catch (e: IOException) {
            // Server down or unreachable: keep waiting, for a while.
            return if (now - waitingSince > SERVER_GIVE_UP_MS) ServerAudio.Failed else ServerAudio.Wait
        }
        return when {
            result == null || result.failed || result.id == null -> ServerAudio.Failed
            result.audioReady -> ServerAudio.Ready(result.audioPath!!, result.id, result.chaptersPath, result.analysisFailed)
            now - waitingSince > SERVER_GIVE_UP_MS -> ServerAudio.Failed
            else -> ServerAudio.Wait
        }
    }

    suspend fun setSponsorStatus(episodeId: Long, status: SponsorStatus, serverId: Long? = null) =
        episodes.setSponsorStatus(episodeId, status, serverId)

    suspend fun clearSponsor(episodeId: Long) = episodes.clearSponsor(episodeId)

    /** Replaces the episode's chapters with the server's, which mark the sponsors. */
    suspend fun loadServerChapters(episodeId: Long, path: String) {
        val chapters = sponsorServer.chapters(path)
            .distinctBy { it.startMs }
            // Older server results cover a chapterless, ad-free episode with one untitled chapter: that's no chapters.
            .takeUnless { list -> list.none { it.isAd || it.title.isNotBlank() } }
            .orEmpty()
            .map { Chapter(episodeId, it.startMs, it.title, it.url, it.imageUrl, isAd = it.isAd) }
        episodes.replaceChapters(episodeId, chapters)
        episodes.setSponsorStatus(episodeId, SponsorStatus.READY, null)
    }

    /**
     * Picks up sponsor chapters for episodes downloaded from the server while it was still looking.
     * Returns whether any are still being checked.
     */
    suspend fun checkSponsors(): Boolean = sponsorCheckLock.withLock { checkSponsorsLocked() }

    /**
     * Checks now, if anything is waiting on the server: [episodeId] only, or any episode when null.
     * For the app in the foreground, and when an episode still being checked is opened or played. Never throws.
     */
    suspend fun checkSponsorsSoon(episodeId: Long? = null) {
        if (!sponsorServer.enabled) return
        try {
            val waiting = if (episodeId != null) episodes.get(episodeId)?.sponsorStatus == SponsorStatus.CHECKING
            else episodes.getCheckingSponsors().isNotEmpty()
            if (waiting) checkSponsors()
        } catch (e: Exception) {
            Log.w(TAG, "Sponsor check failed", e)
        }
    }

    private suspend fun checkSponsorsLocked(): Boolean {
        val checking = episodes.getCheckingSponsors()
        if (checking.isEmpty()) return false
        val feeds = checking.map { it.podcastId }.distinct().associateWith { podcasts.get(it)?.feedUrl }
        val items = checking.mapNotNull { e -> feeds[e.podcastId]?.let { it to e.guid } }
        val results = sponsorServer.lookup(items).associateBy { it.id }
        val now = System.currentTimeMillis()
        var stillChecking = false
        for (episode in checking) {
            val result = results[episode.serverEpisodeId]
            when {
                result?.chaptersPath != null -> loadServerChapters(episode.id, result.chaptersPath)
                result == null || result.analysisFailed || now - (episode.serverRequestedAt ?: now) > CHECK_GIVE_UP_MS ->
                    episodes.setSponsorStatus(episode.id, SponsorStatus.UNCHECKED, null)
                else -> stillChecking = true
            }
        }
        return stillChecking
    }

    /** After a download from the server: sponsor chapters now if they're ready, else check back later. */
    suspend fun afterServerDownload(episodeId: Long, audio: ServerAudio.Ready) {
        when {
            audio.chaptersPath != null -> try {
                loadServerChapters(episodeId, audio.chaptersPath)
            } catch (e: Exception) {
                Log.w(TAG, "Couldn't load sponsor chapters", e)
                episodes.setSponsorStatus(episodeId, SponsorStatus.CHECKING, null)
                SponsorCheck.schedule(context)
            }
            audio.analysisFailed -> episodes.setSponsorStatus(episodeId, SponsorStatus.UNCHECKED, null)
            else -> SponsorCheck.schedule(context)
        }
    }

    fun observeEpisode(id: Long) = episodes.observeWithPodcast(id)
    fun observeChapters(episodeId: Long) = episodes.observeChapters(episodeId)

    /** Fetches the episode's Podcasting 2.0 chapters file the first time the episode is opened. */
    suspend fun loadChapters(episodeId: Long) {
        val episode = episodes.get(episodeId) ?: return
        if (episode.chaptersLoaded) return
        val url = episode.chaptersUrl ?: return
        val chapters = withContext(Dispatchers.IO) {
            client.newCall(Request.Builder().url(url).build()).execute().use { response ->
                if (!response.isSuccessful) throw IOException("HTTP ${response.code} for $url")
                FeedParser.parseJsonChapters(response.body!!.string())
            }
        }
        episodes.replaceChapters(episodeId, chapters.map { it.toEntity(episodeId) })
    }

    /**
     * Appends an episode to the queue. If it isn't downloaded yet it waits in the queue as a
     * placeholder, and the player skips over it until the download finishes.
     */
    suspend fun addToQueue(episodeId: Long) {
        val episode = episodes.get(episodeId) ?: return
        episodes.appendToQueue(episodeId)
        if (episode.downloadState != DownloadState.DOWNLOADED && episode.downloadState != DownloadState.DOWNLOADING) {
            startDownload(episodeId)
        }
    }

    /** Restarts a failed download, keeping the episode's place in the queue. */
    suspend fun retryDownload(episodeId: Long) = restartDownload(episodeId)

    /** Downloads again, queuing the episode only if it was queued (a binge's aren't). */
    private suspend fun restartDownload(episodeId: Long) {
        val episode = episodes.get(episodeId) ?: return
        if (episode.queuePosition != null) return startDownload(episodeId)
        episodes.setDownload(episodeId, DownloadState.QUEUED, null)
        Downloads.enqueue(context, episodeId)
    }

    /** Deletes a download that won't play and fetches it again, keeping the episode's place in the queue. */
    suspend fun redownload(episodeId: Long) {
        val episode = episodes.get(episodeId) ?: return
        episode.localPath?.let { File(it).delete() }
        partialFile(episodeId).delete()
        restartDownload(episodeId)
    }

    suspend fun moveToFront(episodeId: Long) = episodes.moveToFront(episodeId)

    /** Puts the episode second in the queue, right after the one playing (downloading it if needed). */
    suspend fun playNext(episodeId: Long) {
        addToQueue(episodeId)
        val queue = episodes.getQueue().map { it.episode.id }
        if (queue.firstOrNull() == episodeId) return
        val ids = queue.filter { it != episodeId }
        if (ids.isEmpty()) return
        episodes.reorderQueue(listOf(ids.first(), episodeId) + ids.drop(1))
    }

    suspend fun reorderQueue(orderedIds: List<Long>) = episodes.reorderQueue(orderedIds)

    /**
     * Removes an episode from the queue without marking it played. A finished download is kept
     * for a while; one still in progress is cancelled. If its podcast is catching up, the next
     * episode is queued, as dismissing counts as skipping.
     */
    suspend fun dismiss(episodeId: Long) = leaveQueue(episodeId, undoable = true)

    /** [dismiss], and with [undoable] remembers what it did so [restoreToQueue] can take it back. */
    private suspend fun leaveQueue(episodeId: Long, undoable: Boolean) {
        val binge = podcasts.getBingeing()
        val inBinge = binge != null && episodes.get(episodeId)?.podcastId == binge.id
        // Skipping in a binge marks the episode played, so neither the binge nor catching up comes
        // back to it. Undo takes that back.
        if (inBinge) episodes.setPlayed(episodeId, true)
        if (undoable) bingeSkip = episodeId.takeIf { inBinge }
        val episode = removeFromQueue(episodeId) ?: return
        val step = catchUpAfter(episode)
        if (undoable) lastCatchUpStep = step
        if (inBinge) prefetchBinge()
    }

    /**
     * Deletes downloaded episodes to free space. One still in the queue (or a binge) leaves it as if
     * dismissed, so a podcast catching up moves on to its next episode; if it was playing, the
     * player moves on too. Where each was left off and the history are kept, so downloading it
     * again from its podcast's page carries on from there.
     */
    suspend fun deleteDownloads(ids: Collection<Long>) {
        val queued = getPlayQueue().items.map { it.episode.id }.toSet()
        for (id in ids) {
            if (id in queued) leaveQueue(id, undoable = false)
            val episode = episodes.get(id) ?: continue
            if (episode.localPath == null) continue
            episodes.setDownload(id, DownloadState.NONE, null)
            withContext(Dispatchers.IO) { File(episode.localPath).delete() }
        }
    }

    /** [deleteDownloads], carried on to the end even if the screen that asked is closed. */
    fun deleteDownloadsInBackground(ids: Collection<Long>) = appScope.launch {
        try {
            deleteDownloads(ids)
        } catch (e: Exception) {
            Log.w(TAG, "Couldn't delete downloads", e)
        }
    }

    /** An episode skipped in a binge by the last [dismiss], so undoing it can mark it unplayed again. */
    private var bingeSkip: Long? = null

    private suspend fun removeFromQueue(episodeId: Long): Episode? {
        episodes.removeFromQueue(episodeId, System.currentTimeMillis())
        val episode = episodes.get(episodeId) ?: return null
        if (episode.downloadState != DownloadState.DOWNLOADED) cancelDownload(episodeId)
        return episode
    }

    private suspend fun cancelDownload(episodeId: Long) {
        // State first, so the cancelled download doesn't put itself back to waiting.
        episodes.setDownload(episodeId, DownloadState.NONE, null)
        Downloads.cancel(context, episodeId)
        partialFile(episodeId).delete()
    }

    /**
     * Undoes [dismiss]: puts the episode back where it was, restarting its download if that was
     * cancelled. A podcast catching up goes back to it, taking back the next episode it queued.
     */
    suspend fun restoreToQueue(episodeId: Long, queuePosition: Long?) {
        lastCatchUpStep?.takeIf { it.from == episodeId }?.let { step ->
            lastCatchUpStep = null
            if (step.next != null && !step.nextWasQueued) removeFromQueue(step.next)
            podcasts.setCatchUp(step.podcastId, episodeId)
        }
        if (bingeSkip == episodeId) {
            bingeSkip = null
            episodes.setPlayed(episodeId, false)
        }
        // A binge episode that wasn't in the queue isn't put in it.
        if (queuePosition != null) episodes.setQueuePosition(episodeId, queuePosition)
        val episode = episodes.get(episodeId) ?: return
        if (episode.downloadState != DownloadState.DOWNLOADED) restartDownload(episodeId)
    }

    /** Called when an episode plays to the end. A podcast catching up on it queues its next episode. */
    suspend fun markFinished(episodeId: Long) {
        episodes.markPlayed(episodeId)
        val episode = episodes.get(episodeId) ?: return
        stats.add(today(), episode.podcastId, finished = 1)
        episodes.removeFromQueue(episodeId, System.currentTimeMillis())
        catchUpAfter(episode)
        if (podcasts.getBingeing() != null) prefetchBinge()
    }

    /** Deletes the files of episodes that have been out of the queue for longer than the "keep" setting. */
    suspend fun deleteExpiredDownloads() {
        val cutoff = System.currentTimeMillis() - settings.current.keepDays * DAY_MS
        for (episode in episodes.getExpiredDownloads(cutoff)) {
            episode.localPath?.let { File(it).delete() }
            episodes.setDownload(episode.id, DownloadState.NONE, null)
        }
    }

    /** Forgets podcasts opened from search (or unsubscribed from) that nothing uses any more. */
    suspend fun deleteUnusedPodcasts() = podcasts.deleteUnused(System.currentTimeMillis() - DAY_MS)

    suspend fun savePosition(episodeId: Long, positionMs: Long) = episodes.setPosition(episodeId, positionMs)

    /** Called with the length the player found, which feeds often leave out or get wrong. */
    suspend fun saveDuration(episodeId: Long, durationMs: Long) = episodes.setDuration(episodeId, durationMs)

    /** Called whenever an episode starts playing, so it moves to the top of the history. */
    suspend fun markPlaying(episodeId: Long) = episodes.setLastPlayed(episodeId, System.currentTimeMillis())

    // Statistics.

    fun observeStats(fromDay: Long, toDay: Long) = stats.observeByPodcast(fromDay, toDay)
    fun observeFirstStatsDay() = stats.observeFirstDay()
    fun observeDownloads() = episodes.observeDownloads()

    /** Called by the player every few seconds while it plays, and when it stops. */
    suspend fun recordListening(episodeId: Long, listenedMs: Long, silenceSavedMs: Long) {
        if (listenedMs <= 0 && silenceSavedMs <= 0) return
        val episode = episodes.get(episodeId) ?: return
        stats.add(today(), episode.podcastId, listenedMs = listenedMs, silenceSavedMs = silenceSavedMs)
    }

    /**
     * Adds real time saved by skipping a sponsor (after playback speed) to the day's statistics. An
     * undone skip passes the same time negated.
     */
    suspend fun recordSponsorSkip(episodeId: Long, savedMs: Long) {
        if (savedMs == 0L) return
        val episode = episodes.get(episodeId) ?: return
        stats.add(today(), episode.podcastId, sponsorSavedMs = savedMs)
    }

    private fun today() = LocalDate.now().toEpochDay()

    // Download bookkeeping, used by DownloadWorker.

    fun downloadFile(episodeId: Long): File {
        val dir = context.getExternalFilesDir("episodes") ?: File(context.filesDir, "episodes")
        dir.mkdirs()
        return File(dir, "$episodeId.audio")
    }

    /** Where a download in progress is written; kept between attempts so it can resume. */
    fun partialFile(episodeId: Long) = File(downloadFile(episodeId).path + ".part")

    suspend fun markDownloadWaiting(episodeId: Long) = episodes.markDownloadWaiting(episodeId)

    /**
     * Re-enqueues downloads that are waiting, so they pick up a changed Wi-Fi only setting. One
     * already running carries on.
     */
    suspend fun requeueWaitingDownloads() {
        for (id in episodes.getWaitingDownloads()) Downloads.enqueue(context, id, replace = true)
    }

    suspend fun getEpisodeEntity(id: Long) = episodes.get(id)

    suspend fun setDownloadState(episodeId: Long, state: DownloadState, localPath: String? = null) =
        episodes.setDownload(episodeId, state, localPath)

    suspend fun onDownloadComplete(episodeId: Long, file: File) =
        episodes.setDownload(episodeId, DownloadState.DOWNLOADED, file.absolutePath)

    /** Counts a finished download towards the day's statistics. */
    suspend fun recordDownload(episodeId: Long, bytes: Long) {
        val episode = episodes.get(episodeId) ?: return
        stats.add(today(), episode.podcastId, downloadedBytes = bytes)
    }

    /** Starts downloading an episode and gives it its place at the end of the queue. */
    private suspend fun startDownload(episodeId: Long) {
        episodes.setDownload(episodeId, DownloadState.QUEUED, null)
        episodes.appendToQueue(episodeId)
        Downloads.enqueue(context, episodeId)
    }

    private suspend fun fetchFeed(url: String): ParsedFeed = fetchFeed(url, skipIfUnchanged = false)!!

    /** The feed, or with [skipIfUnchanged], null when the server says it hasn't changed since last fetched. */
    private suspend fun fetchFeed(url: String, skipIfUnchanged: Boolean): ParsedFeed? = withContext(Dispatchers.IO) {
        // Always checked with the server, never answered from the cache alone, so new episodes
        // show up even when a feed says it can be cached for an hour.
        val request = Request.Builder().url(url).cacheControl(REVALIDATE).build()
        feedClient.newCall(request).execute().use { response ->
            if (!response.isSuccessful) throw IOException("HTTP ${response.code} for $url")
            if (skipIfUnchanged && response.networkResponse?.code == 304) {
                null
            } else {
                FeedParser.parse(response.body!!.byteStream())
            }
        }
    }

    private fun ParsedChapter.toEntity(episodeId: Long) = Chapter(
        episodeId = episodeId,
        startMs = startMs,
        title = title,
        url = url,
        imageUrl = imageUrl,
    )

    private fun ParsedEpisode.toEntity(podcastId: Long) = Episode(
        podcastId = podcastId,
        guid = guid,
        title = title,
        description = description,
        audioUrl = audioUrl,
        publishedAt = publishedAt,
        durationMs = durationMs,
        artworkUrl = artworkUrl,
        link = link,
        seasonNumber = seasonNumber,
        episodeNumber = episodeNumber,
        chaptersUrl = chaptersUrl,
    )

    companion object {
        private const val TAG = "PodcastRepository"
        private const val DAY_MS = 24L * 60 * 60 * 1000

        /** How many of a binge's episodes are kept downloaded: the one playing and the next two. */
        private const val BINGE_DOWNLOADS = 3

        /** How long to wait for the sponsor server to fetch an episode before giving up on it. */
        private const val SERVER_GIVE_UP_MS = 12 * 60 * 60 * 1000L

        /** How long to keep checking for an episode's sponsor chapters after its download. */
        private const val CHECK_GIVE_UP_MS = 24 * 60 * 60 * 1000L
        private val REVALIDATE = CacheControl.Builder().maxAge(0, TimeUnit.SECONDS).build()
    }
}
