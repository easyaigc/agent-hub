package com.agenthub.android

import org.junit.Assert.assertFalse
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
}
