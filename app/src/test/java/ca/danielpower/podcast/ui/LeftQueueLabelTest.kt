package ca.danielpower.podcast.ui

import org.junit.Assert.assertEquals
import org.junit.Test

class LeftQueueLabelTest {
    private val day = 24L * 60 * 60 * 1000
    private val now = 100 * day

    @Test
    fun countsDownToTheAutomaticDelete() {
        assertEquals("Removed today · goes in 7 days", leftQueueLabel(false, now - 1000, 7, now))
        assertEquals("Finished yesterday · goes in 6 days", leftQueueLabel(true, now - day - 1000, 7, now))
        assertEquals("Removed 6 days ago · goes tomorrow", leftQueueLabel(false, now - 6 * day - 1000, 7, now))
        assertEquals("Removed 8 days ago · goes soon", leftQueueLabel(false, now - 8 * day, 7, now))
    }

    @Test
    fun neverQueued() {
        assertEquals("Not in the queue", leftQueueLabel(false, null, 7, now))
    }
}
