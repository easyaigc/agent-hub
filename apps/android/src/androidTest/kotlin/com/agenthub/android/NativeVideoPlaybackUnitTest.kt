package com.agenthub.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class NativeVideoPlaybackUnitTest {
    @Test
    fun recognizesSupportedVideoFormatsAndRejectsNonVideo() {
        assertTrue(MediaPlaybackFormat.accepts("demo.mp4", "video/mp4"))
        assertTrue(MediaPlaybackFormat.accepts("clip.MOV", "application/octet-stream"))
        assertTrue(MediaPlaybackFormat.accepts("stream.m4v", "video/x-m4v"))
        assertTrue(MediaPlaybackFormat.accepts("recording.webm", "video/webm"))
        assertFalse(MediaPlaybackFormat.accepts("notes.md", "text/markdown"))
        assertFalse(MediaPlaybackFormat.accepts("photo.png", "image/png"))
        assertFalse(MediaPlaybackFormat.accepts("audio.wav", "audio/wav"))
    }

    @Test
    fun recognizesExternalVideoUrlsWithoutCredentials() {
        assertTrue(MediaPlaybackFormat.external("https://example.com/media/demo.mp4"))
        assertTrue(MediaPlaybackFormat.external("https://example.com/live/index.m3u8"))
        assertFalse(MediaPlaybackFormat.external("https://user:pass@example.com/demo.mp4"))
        assertFalse(MediaPlaybackFormat.external("file:///tmp/demo.mp4"))
        assertFalse(MediaPlaybackFormat.external("https://example.com/page.html"))
    }

    @Test
    fun videoPreviewQualityMapsWireAndLabelsCleanly() {
        assertEquals(VideoPreviewQuality.ORIGINAL, VideoPreviewQuality.fromWire("original"))
        assertEquals(VideoPreviewQuality.SMOOTH, VideoPreviewQuality.fromWire("smooth"))
        assertNull(VideoPreviewQuality.fromWire("ultra"))
        assertNull(VideoPreviewQuality.fromWire(null))
        assertEquals("原画质", VideoPreviewQuality.ORIGINAL.labelKey)
        assertEquals("流畅", VideoPreviewQuality.SMOOTH.labelKey)

        val descriptor = MediaReadDescriptor(
            readId = "read-1",
            etag = "\"abc\"",
            file = MobileFile(
                id = "f1",
                name = "clip.mp4",
                mediaType = "video/mp4",
                sizeBytes = 1024L,
                hostId = "h1",
                threadId = "t1",
                sha256 = "0".repeat(64),
            ),
            renewAfterNanos = 100L,
            quality = VideoPreviewQuality.SMOOTH,
            supportsSmooth = true,
        )
        assertEquals(VideoPreviewQuality.SMOOTH, descriptor.quality)
        assertTrue(descriptor.supportsSmooth)
    }
}
