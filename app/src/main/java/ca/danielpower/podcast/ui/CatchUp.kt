package ca.danielpower.podcast.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.FastForward
import androidx.compose.material.icons.filled.FormatListNumbered
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.OutlinedButton
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import ca.danielpower.podcast.data.CatchUpProgress
import ca.danielpower.podcast.data.Podcast

/** Marks catching up wherever it shows: on the podcast page and on the queue row. */
val CatchUpIcon: ImageVector get() = Icons.Default.FormatListNumbered

/** Asked on Subscribe: start with the newest episode, or catch up from the first. */
@Composable
fun SubscribeDialog(onSubscribe: (catchUp: Boolean) -> Unit, onDismiss: () -> Unit) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("Start with") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                SubscribeChoice(
                    "Latest episode",
                    "Queue the newest, then each new release as it comes out.",
                    onClick = { onSubscribe(false) },
                )
                SubscribeChoice(
                    "From the beginning",
                    "Queue the first episode. When you finish one, the next joins the end of the queue.",
                    onClick = { onSubscribe(true) },
                )
            }
        },
        confirmButton = {
            TextButton(onClick = onDismiss) { Text("Cancel", color = MaterialTheme.colorScheme.onSurfaceVariant) }
        },
        shape = RoundedCornerShape(8.dp),
        containerColor = MaterialTheme.podcastColors.raised,
    )
}

@Composable
private fun SubscribeChoice(title: String, description: String, onClick: () -> Unit) {
    val shape = RoundedCornerShape(6.dp)
    Column(
        Modifier
            .fillMaxWidth()
            .heightIn(min = 56.dp)
            .clip(shape)
            .border(1.dp, MaterialTheme.colorScheme.outlineVariant, shape)
            .background(MaterialTheme.colorScheme.surface)
            .clickable(role = Role.Button, onClick = onClick)
            .padding(horizontal = 14.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        Text(title, style = MaterialTheme.typography.titleSmall)
        Text(description, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

/** Shown on the page of a podcast catching up: how far it has got, and a way to stop. */
@Composable
fun CatchUpBanner(
    progress: CatchUpProgress,
    bingeing: Boolean,
    onBinge: () -> Unit,
    onStop: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = MaterialTheme.colorScheme
    Row(
        modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(6.dp))
            .background(colors.primaryContainer)
            .padding(start = 14.dp, end = 4.dp, top = 6.dp, bottom = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(CatchUpIcon, contentDescription = null, tint = colors.onPrimaryContainer, modifier = Modifier.size(20.dp))
        Spacer(Modifier.width(10.dp))
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(
                "${if (bingeing) "Bingeing" else "Catching up"} · ${progress.number} of ${progress.total}",
                style = MaterialTheme.typography.titleSmall,
                color = colors.onPrimaryContainer,
            )
            ThinBar(
                progress.number.toFloat() / progress.total.coerceAtLeast(1),
                colors.primary,
                Modifier.fillMaxWidth(),
                height = 4.dp,
                trackColor = colors.onPrimaryContainer.copy(alpha = 0.18f),
            )
        }
        if (!bingeing) {
            Spacer(Modifier.width(8.dp))
            Button(
                onClick = onBinge,
                shape = RoundedCornerShape(4.dp),
                colors = ButtonDefaults.buttonColors(containerColor = colors.onPrimaryContainer, contentColor = colors.primaryContainer),
                contentPadding = PaddingValues(horizontal = 12.dp),
                modifier = Modifier.heightIn(min = 36.dp),
            ) {
                Icon(BingeIcon, contentDescription = null, modifier = Modifier.size(16.dp))
                Spacer(Modifier.width(6.dp))
                Text("Binge")
            }
        }
        TextButton(onClick = onStop) { Text("Stop", color = colors.onPrimaryContainer) }
    }
}

val BingeIcon: ImageVector get() = Icons.Default.FastForward

/** Heads the queue page while bingeing: what's on, how far it has got, and the way back to the queue. */
@Composable
fun BingeBanner(podcast: Podcast, progress: CatchUpProgress?, onExit: () -> Unit, modifier: Modifier = Modifier) {
    val colors = MaterialTheme.colorScheme
    Row(
        modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(6.dp))
            .background(colors.primaryContainer)
            .padding(start = 10.dp, end = 10.dp, top = 10.dp, bottom = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Artwork(podcast.artworkUrl, 40.dp)
        Spacer(Modifier.width(12.dp))
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Text(
                "Bingeing ${podcast.title}",
                style = MaterialTheme.typography.titleSmall,
                color = colors.onPrimaryContainer,
                maxLines = 1,
                overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis,
            )
            if (progress != null) {
                Text(
                    "${progress.number} of ${progress.total}",
                    style = MaterialTheme.typography.labelMedium,
                    color = colors.onPrimaryContainer,
                )
                ThinBar(
                    progress.number.toFloat() / progress.total.coerceAtLeast(1),
                    colors.primary,
                    Modifier.fillMaxWidth(),
                    height = 4.dp,
                    trackColor = colors.onPrimaryContainer.copy(alpha = 0.18f),
                )
            }
        }
        Spacer(Modifier.width(10.dp))
        OutlinedButton(
            onClick = onExit,
            shape = RoundedCornerShape(4.dp),
            border = BorderStroke(1.dp, colors.onPrimaryContainer),
            colors = ButtonDefaults.outlinedButtonColors(contentColor = colors.onPrimaryContainer),
            contentPadding = PaddingValues(horizontal = 14.dp),
            modifier = Modifier.heightIn(min = 36.dp),
        ) { Text("Exit") }
    }
}

/** What would end the binge: playing another episode now, or queuing one after the binge's. */
enum class BingeInterruption { PLAY, QUEUE }

/** Asked before Play or Queue on an episode outside the binge, as either ends it. */
@Composable
fun EndBingeDialog(
    kind: BingeInterruption,
    episodeTitle: String,
    bingeTitle: String,
    playingTitle: String?,
    onConfirm: () -> Unit,
    onDismiss: () -> Unit,
) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("End your binge?") },
        text = {
            Text(
                when (kind) {
                    BingeInterruption.PLAY ->
                        "\u201c$episodeTitle\u201d plays now, and your queue comes back after it. $bingeTitle keeps catching up in your queue."
                    BingeInterruption.QUEUE ->
                        "${playingTitle?.let { "\u201c$it\u201d" } ?: bingeTitle} keeps playing, with \u201c$episodeTitle\u201d next, then your queue."
                },
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        },
        confirmButton = {
            TextButton(onClick = onConfirm) {
                Text(if (kind == BingeInterruption.PLAY) "Play now" else "Queue it", color = MaterialTheme.colorScheme.primary)
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text("Cancel", color = MaterialTheme.colorScheme.onSurfaceVariant) }
        },
        shape = RoundedCornerShape(8.dp),
        containerColor = MaterialTheme.podcastColors.raised,
    )
}

/** For a subscribed podcast that isn't catching up: start working through its back catalogue. */
@Composable
fun StartCatchUpButton(onClick: () -> Unit, modifier: Modifier = Modifier) {
    SecondaryButton(onClick = onClick, modifier = modifier) {
        Icon(CatchUpIcon, contentDescription = null, modifier = Modifier.size(18.dp))
        Spacer(Modifier.width(8.dp))
        Text("Catch up from the beginning")
    }
}
