package ca.danielpower.podcast.playback

import ca.danielpower.podcast.data.Chapter
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.asSharedFlow

/** A sponsor chapter's span in an episode. */
data class AdRange(val startMs: Long, val endMs: Long)

/** The sponsor chapters in [chapters], each running to the next chapter's start or the end. */
fun adRanges(chapters: List<Chapter>, durationMs: Long): List<AdRange> {
    val sorted = chapters.sortedBy { it.startMs }
    return sorted.mapIndexedNotNull { i, chapter ->
        if (!chapter.isAd) return@mapIndexedNotNull null
        val end = sorted.getOrNull(i + 1)?.startMs ?: durationMs
        if (end > chapter.startMs) AdRange(chapter.startMs, end) else null
    }
}

/** A sponsor the player skipped, for the Undo message. */
data class SponsorSkip(val episodeId: Long, val ad: AdRange, val savedMs: Long)

/** Skips made by [PlaybackService], for the app's UI, which runs in the same process. */
object SponsorSkips {
    private val events = MutableSharedFlow<SponsorSkip>(extraBufferCapacity = 4)
    val skips: SharedFlow<SponsorSkip> = events.asSharedFlow()

    internal fun report(skip: SponsorSkip) {
        events.tryEmit(skip)
    }
}
