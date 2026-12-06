package ca.danielpower.podcast.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowLeft
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.BarChart
import androidx.compose.material.icons.outlined.PhoneAndroid
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import ca.danielpower.podcast.data.PodcastStats

/** The four numbers the tab shows. Each can be broken down by podcast. */
enum class StatsMetric(val label: String, val breakdown: String) {
    LISTENED("Listened", "by time listened"),
    SAVED("Time saved", "by time saved"),
    FINISHED("Episodes finished", "by episodes finished"),
    DOWNLOADED("Downloaded", "by size downloaded"),
    ;

    fun of(stats: PodcastStats): Long = when (this) {
        LISTENED -> stats.listenedMs
        SAVED -> stats.silenceSavedMs + stats.sponsorSavedMs
        FINISHED -> stats.finished.toLong()
        DOWNLOADED -> stats.downloadedBytes
    }

    fun format(value: Long): String = when (this) {
        LISTENED, SAVED -> formatStatTime(value)
        FINISHED -> value.toString()
        DOWNLOADED -> if (value == 0L) "0 MB" else formatBytes(value)
    }
}

/**
 * Time listened, time saved by skip silence, episodes finished and size downloaded, over a week,
 * month, year or all time. Tapping one of the four shows it per podcast below.
 */
@Composable
fun StatisticsScreen(
    ui: StatsUi?,
    onRange: (StatsRange) -> Unit,
    onPrevious: () -> Unit,
    onNext: () -> Unit,
    onManageDownloads: () -> Unit,
) {
    var metric by rememberSaveable { mutableStateOf(StatsMetric.LISTENED) }
    Column(Modifier.fillMaxSize()) {
        ScreenHeader("Statistics", Icons.Default.BarChart)
        LazyColumn(Modifier.weight(1f).fillMaxWidth()) {
            if (ui == null) return@LazyColumn
            item {
                Row(
                    Modifier.fillMaxWidth().padding(horizontal = SideMargin, vertical = 4.dp),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    for (range in StatsRange.entries) {
                        PaperChip(selected = range == ui.period.range, onClick = { onRange(range) }, label = range.label)
                    }
                }
            }
            item { PeriodStepper(ui, onPrevious, onNext) }
            item { Tiles(ui, metric, onSelect = { metric = it }) }
            // About now rather than the chosen period, so it sits apart from the tiles.
            if (metric == StatsMetric.DOWNLOADED) {
                item { OnPhoneCard(ui.onPhone, onManageDownloads) }
            }
            item {
                SectionLabel(
                    "By podcast",
                    Modifier.padding(start = SideMargin, end = SideMargin, top = 20.dp, bottom = 6.dp),
                    trailing = metric.breakdown,
                )
            }
            if (metric == StatsMetric.SAVED && ui.byPodcast.any { it.sponsorSavedMs > 0 }) {
                item { SavedLegend() }
            }
            val rows = ui.byPodcast.filter { metric.of(it) > 0 }.sortedByDescending { metric.of(it) }
            if (rows.isEmpty()) {
                item {
                    Text(
                        emptyText(ui, metric),
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        textAlign = TextAlign.Center,
                        modifier = Modifier.fillMaxWidth().padding(horizontal = SideMargin, vertical = 24.dp),
                    )
                }
            } else {
                val max = metric.of(rows.first()).toFloat()
                items(rows, key = { it.podcastId }) { stats ->
                    // Time saved splits each bar into silence (accent) and sponsors (ochre).
                    val sponsorFraction = if (metric == StatsMetric.SAVED) stats.sponsorSavedMs / max else 0f
                    BreakdownRow(stats, metric.format(metric.of(stats)), metric.of(stats) / max, sponsorFraction)
                }
            }
            item { Spacer(Modifier.height(16.dp)) }
        }
    }
}

@Composable
private fun PeriodStepper(ui: StatsUi, onPrevious: () -> Unit, onNext: () -> Unit) {
    val period = ui.period
    Row(
        Modifier.fillMaxWidth().padding(horizontal = 12.dp).height(48.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (period.range == StatsRange.ALL) {
            Text(
                period.label(ui.firstDay),
                style = MaterialTheme.typography.titleSmall,
                textAlign = TextAlign.Center,
                modifier = Modifier.weight(1f),
            )
        } else {
            IconButton(onClick = onPrevious, enabled = period.canGoBack(ui.firstDay)) {
                Icon(Icons.AutoMirrored.Filled.KeyboardArrowLeft, contentDescription = "Previous ${period.range.label.lowercase()}")
            }
            Text(
                period.label(ui.firstDay),
                style = MaterialTheme.typography.titleSmall,
                textAlign = TextAlign.Center,
                modifier = Modifier.weight(1f),
            )
            IconButton(onClick = onNext, enabled = period.canGoForward) {
                Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, contentDescription = "Next ${period.range.label.lowercase()}")
            }
        }
    }
}

@Composable
private fun Tiles(ui: StatsUi, selected: StatsMetric, onSelect: (StatsMetric) -> Unit) {
    val listened = ui.byPodcast.sumOf { it.listenedMs }
    val silence = ui.byPodcast.sumOf { it.silenceSavedMs }
    val sponsors = ui.byPodcast.sumOf { it.sponsorSavedMs }
    val saved = silence + sponsors
    val finished = ui.byPodcast.sumOf { it.finished }
    val downloaded = ui.byPodcast.sumOf { it.downloadedBytes }
    val days = ui.period.daysCounted(ui.today, ui.firstDay)
    val finishedFrom = ui.byPodcast.count { it.finished > 0 }

    val tiles = listOf(
        Triple(StatsMetric.LISTENED, formatStatTime(listened), if (days > 1) "about ${formatStatTime(listened / days)} a day" else ""),
        Triple(
            StatsMetric.SAVED,
            formatStatTime(saved),
            when {
                sponsors > 0 -> "Silence ${formatStatTime(silence)}\nSponsors ${formatStatTime(sponsors)}"
                listened > 0 -> "${saved * 100 / listened}% of listening"
                else -> ""
            },
        ),
        Triple(StatsMetric.FINISHED, finished.toString(), if (finishedFrom > 0) "from $finishedFrom ${if (finishedFrom == 1) "podcast" else "podcasts"}" else ""),
        Triple(StatsMetric.DOWNLOADED, StatsMetric.DOWNLOADED.format(downloaded), "${formatBytes(ui.onPhone.sumOf { it.bytes })} on the phone now"),
    )
    Column(
        Modifier.padding(horizontal = SideMargin, vertical = 4.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        for (pair in tiles.chunked(2)) {
            Row(Modifier.fillMaxWidth().height(IntrinsicSize.Min), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                for ((metric, value, sub) in pair) {
                    Tile(metric.label, value, sub, metric == selected, { onSelect(metric) }, Modifier.weight(1f).fillMaxHeight())
                }
            }
        }
    }
}

/** What's downloaded on the phone now, and the way to the Downloads page to delete some. */
@Composable
private fun OnPhoneCard(onPhone: List<DownloadedEpisode>, onManage: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    val outOfQueue = onPhone.count { it.queueIndex == null }
    Row(
        Modifier
            .padding(start = SideMargin, end = SideMargin, top = 12.dp)
            .fillMaxWidth()
            .clip(PaperShape)
            .background(MaterialTheme.podcastColors.raised)
            .border(1.dp, colors.outlineVariant, PaperShape)
            .padding(start = 12.dp, end = 8.dp, top = 8.dp, bottom = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Icon(Icons.Outlined.PhoneAndroid, contentDescription = null, tint = colors.onSurfaceVariant, modifier = Modifier.size(22.dp))
        Column(Modifier.weight(1f)) {
            Text("On the phone now", style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.Bold)
            Text(
                listOfNotNull(
                    formatBytes(onPhone.sumOf { it.bytes }),
                    episodeCount(onPhone.size),
                    "$outOfQueue out of the queue".takeIf { outOfQueue > 0 },
                ).joinToString(" \u00b7 "),
                style = MaterialTheme.typography.labelMedium,
                color = colors.onSurfaceVariant,
            )
        }
        SecondaryButton(onClick = onManage, enabled = onPhone.isNotEmpty()) {
            Text("Manage", fontWeight = FontWeight.Bold)
        }
    }
}

fun episodeCount(n: Int) = if (n == 1) "1 episode" else "$n episodes"

@Composable
private fun Tile(label: String, value: String, sub: String, selected: Boolean, onClick: () -> Unit, modifier: Modifier) {
    val colors = MaterialTheme.colorScheme
    Column(
        modifier
            .clip(PaperShape)
            .background(MaterialTheme.podcastColors.raised)
            .border(if (selected) 2.dp else 1.dp, if (selected) colors.primary else colors.outlineVariant, PaperShape)
            .selectable(selected = selected, role = Role.Tab, onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        Text(label, style = MaterialTheme.typography.labelMedium, color = colors.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
        Text(value, fontFamily = Gothic, fontSize = 23.sp, lineHeight = 28.sp, fontWeight = FontWeight.Bold)
        Text(sub, style = MaterialTheme.typography.labelSmall, color = colors.onSurfaceVariant, maxLines = 2, overflow = TextOverflow.Ellipsis)
    }
}

@Composable
private fun BreakdownRow(stats: PodcastStats, value: String, fraction: Float, sponsorFraction: Float) {
    Row(
        Modifier.fillMaxWidth().padding(horizontal = SideMargin, vertical = 7.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Artwork(stats.artworkUrl, 36.dp)
        Spacer(Modifier.width(12.dp))
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    stats.title ?: "Removed podcast",
                    style = MaterialTheme.typography.bodyMedium,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                Spacer(Modifier.width(8.dp))
                Text(value, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.Bold)
            }
            if (sponsorFraction > 0f) {
                SplitBar(fraction - sponsorFraction, sponsorFraction)
            } else {
                ThinBar(fraction, MaterialTheme.colorScheme.primary, height = 4.dp)
            }
        }
    }
}

/** A [ThinBar] with two parts: silence saved in the accent, then sponsors in ochre. */
@Composable
private fun SplitBar(first: Float, second: Float) {
    Row(Modifier.fillMaxWidth().height(4.dp).background(MaterialTheme.podcastColors.track)) {
        if (first > 0f) Box(Modifier.weight(first).fillMaxHeight().background(MaterialTheme.colorScheme.primary))
        Box(Modifier.weight(second).fillMaxHeight().background(MaterialTheme.colorScheme.tertiary))
        val rest = 1f - first - second
        if (rest > 0.001f) Spacer(Modifier.weight(rest))
    }
}

@Composable
private fun SavedLegend() {
    Row(
        Modifier.padding(start = SideMargin, end = SideMargin, bottom = 4.dp),
        horizontalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        for ((label, color) in listOf("Silence" to MaterialTheme.colorScheme.primary, "Sponsors" to MaterialTheme.colorScheme.tertiary)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                Box(Modifier.size(10.dp).background(color, RoundedCornerShape(2.dp)))
                Text(label, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
    }
}

private fun emptyText(ui: StatsUi, metric: StatsMetric): String = when {
    ui.firstDay == null -> "Nothing yet. Statistics are kept from now on, so listen to something and it'll show up here."
    metric == StatsMetric.SAVED && ui.byPodcast.any { it.listenedMs > 0 } ->
        "Nothing was skipped in this period. Skip silence is in Settings, and under the speed button."
    else -> "Nothing in this period."
}

/** "41 h 12 m", "52 min", "0 min". Rounded down, so "1 h" means a whole hour. */
fun formatStatTime(ms: Long): String {
    val minutes = ms / 60_000
    return when {
        minutes >= 60 -> "${minutes / 60} h ${minutes % 60} m"
        ms in 1 until 60_000 -> "<1 min"
        else -> "$minutes min"
    }
}
