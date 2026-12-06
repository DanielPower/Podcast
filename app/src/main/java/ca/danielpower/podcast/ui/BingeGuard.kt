package ca.danielpower.podcast.ui

import androidx.compose.runtime.Composable
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import ca.danielpower.podcast.data.Podcast
import ca.danielpower.podcast.data.PodcastRepository
import ca.danielpower.podcast.playback.PlayerConnection
import ca.danielpower.podcast.repository
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch

/**
 * Stands between Play or Queue on an episode and a binge: playing anything outside the binge's
 * order, or queuing anything, ends it, so the user is asked first.
 */
class BingeGuard internal constructor(
    private val repository: PodcastRepository,
    private val scope: CoroutineScope,
    private val connection: () -> PlayerConnection?,
) {
    internal var binge by mutableStateOf<Podcast?>(null)
    internal var pending by mutableStateOf<Pending?>(null)

    internal data class Pending(
        val kind: BingeInterruption,
        val episodeId: Long,
        val startMs: Long?,
        val episodeTitle: String,
        val bingeTitle: String,
        val playingTitle: String?,
    )

    /** Plays the episode with [play], unless that would end a binge: then only once the user agrees. */
    fun play(episodeId: Long, startMs: Long? = null, play: () -> Unit) {
        val binge = binge
        // The episode the binge is on plays as part of it.
        if (binge == null || episodeId == binge.catchUpEpisodeId) return play()
        ask(binge, BingeInterruption.PLAY, episodeId, startMs)
    }

    /** Queues the episode with [queue], unless a binge is on: then the user is asked to end it first. */
    fun queue(episodeId: Long, queue: () -> Unit) {
        val binge = binge ?: return queue()
        ask(binge, BingeInterruption.QUEUE, episodeId, null)
    }

    private fun ask(binge: Podcast, kind: BingeInterruption, episodeId: Long, startMs: Long?) {
        scope.launch {
            val title = repository.getEpisode(episodeId)?.episode?.title ?: return@launch
            val playing = binge.catchUpEpisodeId?.let { repository.getEpisode(it)?.episode?.title }
            pending = Pending(kind, episodeId, startMs, title, binge.title, playing)
        }
    }

    internal fun confirm() {
        val asked = pending ?: return
        pending = null
        scope.launch {
            repository.endBinge()
            when (asked.kind) {
                // Queued first, so the player finds it in the queue once it's moved to the front.
                BingeInterruption.PLAY -> {
                    repository.addToQueue(asked.episodeId)
                    connection()?.play(asked.episodeId, asked.startMs)
                }
                // The binge's episode, now at the top of the queue, keeps playing; this one is next.
                BingeInterruption.QUEUE -> repository.playNext(asked.episodeId)
            }
        }
    }
}

/** One guard for the whole app; its dialog is shown where this is called. */
@Composable
fun rememberBingeGuard(connection: PlayerConnection?): BingeGuard {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val currentConnection by rememberUpdatedState(connection)
    val guard = remember { BingeGuard(context.repository, scope) { currentConnection } }
    val binge by remember { context.repository.observeBinge() }.collectAsStateWithLifecycle(null)
    SideEffect { guard.binge = binge }
    guard.pending?.let { asked ->
        EndBingeDialog(
            kind = asked.kind,
            episodeTitle = asked.episodeTitle,
            bingeTitle = asked.bingeTitle,
            playingTitle = asked.playingTitle,
            onConfirm = guard::confirm,
            onDismiss = { guard.pending = null },
        )
    }
    return guard
}
