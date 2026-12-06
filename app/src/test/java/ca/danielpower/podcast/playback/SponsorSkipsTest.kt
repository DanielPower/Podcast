package ca.danielpower.podcast.playback

import ca.danielpower.podcast.data.Chapter
import org.junit.Assert.assertEquals
import org.junit.Test

class SponsorSkipsTest {
    private fun chapter(startMs: Long, ad: Boolean = false) = Chapter(1, startMs, "", null, null, isAd = ad)

    @Test
    fun anAdRunsToTheNextChapter() {
        val chapters = listOf(chapter(0), chapter(90_000, ad = true), chapter(180_000), chapter(600_000, ad = true))
        assertEquals(
            listOf(AdRange(90_000, 180_000), AdRange(600_000, 1_000_000)),
            adRanges(chapters, 1_000_000),
        )
    }

    @Test
    fun chaptersNeedNotBeSorted() {
        val chapters = listOf(chapter(180_000), chapter(0, ad = true), chapter(60_000))
        assertEquals(listOf(AdRange(0, 60_000)), adRanges(chapters, 1_000_000))
    }

    @Test
    fun anAdAtOrPastTheEndIsDropped() {
        assertEquals(emptyList<AdRange>(), adRanges(listOf(chapter(0), chapter(500, ad = true)), 500))
    }
}
