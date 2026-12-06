package ca.danielpower.podcast.ui

import androidx.compose.material3.SnackbarDuration
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.SnackbarResult
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.platform.LocalContext
import androidx.media3.common.Player
import ca.danielpower.podcast.playback.SponsorSkips
import ca.danielpower.podcast.repository
import kotlinx.coroutines.launch

/**
 * "Skipped sponsor · 1:30" with Undo, each time the player skips one. Undo seeks back to the
 * sponsor's start, which the player takes as choosing to hear it, and takes the time back out of
 * the statistics.
 */
@Composable
fun SponsorSkipMessages(player: Player?, snackbar: SnackbarHostState) {
    val context = LocalContext.current
    LaunchedEffect(player) {
        if (player == null) return@LaunchedEffect
        SponsorSkips.skips.collect { skip ->
            launch {
                snackbar.currentSnackbarData?.dismiss()
                val result = snackbar.showSnackbar(
                    "Skipped sponsor · ${formatDuration(skip.ad.endMs - skip.ad.startMs)}",
                    actionLabel = "Undo",
                    duration = SnackbarDuration.Short,
                )
                if (result != SnackbarResult.ActionPerformed) return@launch
                if (player.currentMediaItem?.mediaId?.toLongOrNull() != skip.episodeId) return@launch
                player.seekTo(skip.ad.startMs)
                context.repository.recordSponsorSkip(skip.episodeId, -skip.savedMs)
            }
        }
    }
}
