package ca.danielpower.podcast.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Delete
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CheckboxDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.SnackbarDuration
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.SnackbarResult
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch

private enum class DownloadFilter(val label: String) {
    OUT_OF_QUEUE("Out of queue"),
    IN_QUEUE("In queue"),
    ALL("All");

    fun matches(d: DownloadedEpisode) = when (this) {
        OUT_OF_QUEUE -> d.queueIndex == null
        IN_QUEUE -> d.queueIndex != null
        ALL -> true
    }
}

/** Deleting episodes from the queue, which the dialog asks about first. */
private class Confirm(val ids: Set<Long>, val bytes: Long, val includesPlaying: Boolean)

/**
 * Every episode downloaded to the phone, largest first, to delete some and free space. Opens on the
 * ones out of the queue, which go with an Undo; deleting from the queue asks first.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
fun DownloadsScreen(
    downloads: List<DownloadedEpisode>?,
    keepDays: Int,
    playingId: Long?,
    onOpen: (Long) -> Unit,
    onBack: () -> Unit,
    onDelete: (Set<Long>) -> Unit,
    onDeleteLater: (Set<Long>) -> Unit,
    onUndo: (Set<Long>) -> Unit,
    onCommit: (Set<Long>) -> Unit,
) {
    var filter by rememberSaveable { mutableStateOf(DownloadFilter.OUT_OF_QUEUE) }
    var selecting by remember { mutableStateOf(false) }
    var selected by remember { mutableStateOf(emptySet<Long>()) }
    var confirm by remember { mutableStateOf<Confirm?>(null) }
    val snackbar = remember { SnackbarHostState() }
    val scope = rememberCoroutineScope()
    val all = downloads.orEmpty()
    val shown = all.filter { filter.matches(it) }

    fun endSelecting() {
        selecting = false
        selected = emptySet()
    }

    fun delete(items: List<DownloadedEpisode>) {
        if (items.isEmpty()) return
        val ids = items.map { it.item.episode.id }.toSet()
        val bytes = items.sumOf { it.bytes }
        endSelecting()
        if (items.any { it.queueIndex != null }) {
            confirm = Confirm(ids, bytes, playingId in ids)
            return
        }
        onDeleteLater(ids)
        scope.launch {
            snackbar.currentSnackbarData?.dismiss()
            val result = snackbar.showSnackbar(
                "Deleted · ${formatBytes(bytes)} freed",
                actionLabel = "Undo",
                duration = SnackbarDuration.Short,
            )
            if (result == SnackbarResult.ActionPerformed) onUndo(ids) else onCommit(ids)
        }
    }

    BackHandler(enabled = selecting) { endSelecting() }

    Column(Modifier.fillMaxSize()) {
        if (selecting) {
            PageHeader(
                onBack = { endSelecting() },
                actions = {
                    TextButton(onClick = { selected = shown.map { it.item.episode.id }.toSet() }) {
                        Text("Select all", color = MaterialTheme.colorScheme.primary, fontWeight = FontWeight.Bold)
                    }
                },
            ) { PageTitle("${selected.size} selected") }
        } else {
            PageHeader(
                onBack = onBack,
                actions = {
                    if (all.isNotEmpty()) {
                        TextButton(onClick = { selecting = true }) {
                            Text("Select", color = MaterialTheme.colorScheme.primary, fontWeight = FontWeight.Bold)
                        }
                    }
                },
            ) {
                Column {
                    PageTitle("Downloads")
                    if (all.isNotEmpty()) {
                        Text(
                            "${formatBytes(all.sumOf { it.bytes })} · ${episodeCount(all.size)} · largest first",
                            style = MaterialTheme.typography.labelMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.padding(start = 4.dp),
                        )
                    }
                }
            }
        }
        Row(
            Modifier.fillMaxWidth().padding(horizontal = SideMargin, vertical = 4.dp),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            for (f in DownloadFilter.entries) {
                PaperChip(
                    selected = f == filter,
                    onClick = {
                        filter = f
                        selected = emptySet()
                    },
                    label = "${f.label} ${all.count { f.matches(it) }}",
                )
            }
        }
        Box(Modifier.weight(1f)) {
            when {
                downloads == null -> Unit
                shown.isEmpty() -> EmptyMessage(
                    when (filter) {
                        DownloadFilter.OUT_OF_QUEUE -> "Nothing out of the queue is on the phone.\nEpisodes you finish or swipe away are listed here until they're deleted."
                        DownloadFilter.IN_QUEUE -> "Nothing in the queue is downloaded yet."
                        DownloadFilter.ALL -> "No episodes are downloaded."
                    },
                )
                else -> LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(bottom = if (selecting) 80.dp else 72.dp)) {
                    if (filter == DownloadFilter.OUT_OF_QUEUE && !selecting) {
                        item(key = "delete-all") {
                            OutlinedButton(
                                onClick = { delete(shown) },
                                shape = PaperShape,
                                border = BorderStroke(1.dp, MaterialTheme.colorScheme.primary),
                                colors = ButtonDefaults.outlinedButtonColors(contentColor = MaterialTheme.colorScheme.primary),
                                modifier = Modifier.fillMaxWidth().padding(horizontal = SideMargin, vertical = 8.dp),
                            ) {
                                Text(
                                    "Delete all ${shown.size} out of queue · ${formatBytes(shown.sumOf { it.bytes })}",
                                    fontWeight = FontWeight.Bold,
                                )
                            }
                        }
                    }
                    items(shown, key = { it.item.episode.id }) { d ->
                        val id = d.item.episode.id
                        val isSelected = id in selected
                        HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                        DownloadRow(
                            d,
                            keepDays = keepDays,
                            playing = id == playingId,
                            selecting = selecting,
                            selected = isSelected,
                            modifier = Modifier
                                .background(if (isSelected) MaterialTheme.podcastColors.raised else MaterialTheme.colorScheme.surface)
                                .combinedClickable(
                                    onClick = {
                                        when {
                                            !selecting -> onOpen(id)
                                            isSelected -> selected = selected - id
                                            else -> selected = selected + id
                                        }
                                    },
                                    onLongClick = {
                                        selecting = true
                                        selected = selected + id
                                    },
                                ),
                            onDelete = { delete(listOf(d)) },
                        )
                    }
                }
            }
            if (selecting) {
                val chosen = all.filter { it.item.episode.id in selected }
                Column(Modifier.align(Alignment.BottomCenter).fillMaxWidth().background(MaterialTheme.podcastColors.raised)) {
                    HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                    Button(
                        onClick = { delete(chosen) },
                        enabled = chosen.isNotEmpty(),
                        shape = PaperShape,
                        colors = ButtonDefaults.buttonColors(
                            containerColor = MaterialTheme.colorScheme.primary,
                            contentColor = MaterialTheme.colorScheme.onPrimary,
                        ),
                        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp).height(48.dp),
                    ) {
                        Text(
                            if (chosen.isEmpty()) "Delete" else "Delete ${chosen.size} · ${formatBytes(chosen.sumOf { it.bytes })}",
                            fontWeight = FontWeight.Bold,
                        )
                    }
                }
            } else {
                SnackbarHost(snackbar, Modifier.align(Alignment.BottomCenter))
            }
        }
    }

    confirm?.let { c ->
        val count = c.ids.size
        AlertDialog(
            onDismissRequest = { confirm = null },
            title = { Text(if (count == 1) "Delete this download?" else "Delete $count downloads?") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    Text("Frees ${formatBytes(c.bytes)}. ${if (count == 1) "It'll" else "They'll"} also leave your queue.")
                    if (c.includesPlaying) {
                        Text(
                            "${if (count == 1) "It's" else "One is"} playing now. Playback stops and the next episode in the queue is loaded, paused.",
                            modifier = Modifier
                                .fillMaxWidth()
                                .background(MaterialTheme.colorScheme.surface, PaperShape)
                                .padding(horizontal = 10.dp, vertical = 8.dp),
                        )
                    }
                    Text(
                        "Your place in each is kept. Download them again from the podcast page.",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            },
            confirmButton = {
                TextButton(onClick = {
                    confirm = null
                    onDelete(c.ids)
                }) { Text("Delete", color = MaterialTheme.colorScheme.primary, fontWeight = FontWeight.Bold) }
            },
            dismissButton = {
                TextButton(onClick = { confirm = null }) { Text("Cancel") }
            },
        )
    }
}

@Composable
private fun DownloadRow(
    d: DownloadedEpisode,
    keepDays: Int,
    playing: Boolean,
    selecting: Boolean,
    selected: Boolean,
    modifier: Modifier,
    onDelete: () -> Unit,
) {
    val episode = d.item.episode
    val colors = MaterialTheme.colorScheme
    Row(
        modifier.fillMaxWidth().padding(start = if (selecting) 8.dp else SideMargin, end = 4.dp, top = 8.dp, bottom = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (selecting) {
            Checkbox(
                checked = selected,
                onCheckedChange = null,
                colors = CheckboxDefaults.colors(checkedColor = colors.primary),
                modifier = Modifier.padding(horizontal = 8.dp),
            )
        }
        Artwork(d.item.artworkUrl, 44.dp)
        Spacer(Modifier.width(12.dp))
        Column(Modifier.weight(1f)) {
            Text(episode.title, style = MaterialTheme.typography.bodyMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(
                "${d.item.podcast.title} · ${formatBytes(d.bytes)}",
                style = MaterialTheme.typography.labelMedium,
                color = colors.onSurfaceVariant,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            val queued = d.queueIndex != null
            Text(
                when {
                    playing -> "Playing"
                    queued -> "Queue #${d.queueIndex!! + 1}"
                    else -> leftQueueLabel(episode.played, episode.removedFromQueueAt, keepDays)
                },
                style = MaterialTheme.typography.labelSmall,
                fontWeight = if (queued) FontWeight.Bold else FontWeight.Normal,
                color = if (playing) colors.primary else colors.onSurfaceVariant,
            )
        }
        if (!selecting) {
            IconButton(onClick = onDelete) {
                Icon(Icons.Outlined.Delete, contentDescription = "Delete download", tint = colors.onSurfaceVariant)
            }
        }
    }
}

/** "Removed 3 days ago · goes in 4 days": when it left the queue, and when it'd be deleted anyway. */
internal fun leftQueueLabel(played: Boolean, removedAt: Long?, keepDays: Int, now: Long = System.currentTimeMillis()): String {
    if (removedAt == null) return "Not in the queue"
    val day = 24L * 60 * 60 * 1000
    val ago = ((now - removedAt) / day).toInt()
    val left = ((removedAt + keepDays * day - now + day - 1) / day).toInt()
    val verb = if (played) "Finished" else "Removed"
    val whenLeft = when (ago) {
        0 -> "today"
        1 -> "yesterday"
        else -> "$ago days ago"
    }
    val goes = when {
        left <= 0 -> "goes soon"
        left == 1 -> "goes tomorrow"
        else -> "goes in $left days"
    }
    return "$verb $whenLeft · $goes"
}
