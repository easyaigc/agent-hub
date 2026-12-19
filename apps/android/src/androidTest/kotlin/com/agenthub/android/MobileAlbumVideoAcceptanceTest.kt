package com.agenthub.android

import android.net.Uri
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.core.content.FileProvider
import kotlinx.coroutines.*
import org.junit.*
import org.junit.Assert.*
import java.io.File
import java.util.UUID

/** Verifies Scheme A video support across album, filters, recommendations, >20MB File Transfers guidance, and streaming intake. */
class MobileAlbumVideoAcceptanceTest {
    @get:Rule(order=0)val foreground: org.junit.rules.TestRule=NativeTestForeground()
    @get:Rule(order=1)val ui=createAndroidComposeRule<MainActivity>()
    private lateinit var acceptance: RecentPhotoHintAcceptance
    private val session get()=acceptance.session
    private val source get()=acceptance.fake!!
    private val library get()=acceptance.library
    private val text get()=NativeL10n(ui.activity,"en")
    private fun waitFor(predicate: ()->Boolean)=ui.waitUntil(15_000,predicate)

    @Before fun setup() {
        ui.waitUntil(30_000) { !ui.activity.session.restoring }
        acceptance=RecentPhotoHintAcceptance(ui.activity,::waitFor)
    }

    @After fun finish() {
        if(::acceptance.isInitialized)acceptance.finish()
    }

    @Test fun albumShowsMixedPhotosAndVideosWithFilterTabsAndStreamingVideoIntake() {
        val smallPayload=ByteArray(8192) { ((it * 13) % 251).toByte() }
        lateinit var img: NativeRecentPhoto
        lateinit var smallVideo: NativeRecentPhoto
        lateinit var bigVideo: NativeRecentPhoto
        acceptance.main {
            val now=System.currentTimeMillis()/1000.0
            img=source.photo(10,now-1200)
            smallVideo=source.video(11,added=now-1100,durationMs=12_000L,sizeBytes=smallPayload.size.toLong(),payload=smallPayload)
            bigVideo=source.video(12,added=now-1000,durationMs=95_000L,sizeBytes=25L*1024L*1024L)
            source.publish(listOf(bigVideo,smallVideo,img))
        }
        waitFor { library.recent.size==3 }

        // Open attachment panel and verify mixed strip with duration + >20MB badges
        ui.onNodeWithTag("composer-add").assertIsEnabled().performClick()
        ui.onNodeWithTag("attachment-panel").assertExists()
        ui.onNodeWithTag("recent-photo-12").assertExists()
        ui.onNodeWithTag("recent-photo-11").assertExists()
        ui.onNodeWithTag("recent-photo-10").assertExists()
        ui.onNodeWithText("0:12",useUnmergedTree=true).assertExists()
        ui.onNodeWithText("1:35",useUnmergedTree=true).assertExists()
        ui.onNodeWithText(">20MB",useUnmergedTree=true).assertExists()

        // Tapping select on >20MB video blocks chat attach and shows File Transfers jump button
        ui.onNodeWithTag("recent-photo-select-12").performClick()
        ui.onNodeWithTag("photo-selection-error").assertTextContains(text.tr(NativePhotoIntake.VIDEO_TOO_LARGE))
        ui.onNodeWithTag("attachment-open-file-transfers").assertIsDisplayed()
        assertTrue(session.attachments.isEmpty())

        // Open full catalog and verify All / Images / Videos filter tabs
        ui.onNodeWithTag("attachment-panel-list").performScrollToNode(hasTestTag("choose-photos"))
        ui.onNodeWithTag("choose-photos").performClick()
        ui.onNodeWithTag("attachment-photo-catalog").assertExists()
        ui.onNodeWithTag("catalog-photo-12").assertExists()
        ui.onNodeWithTag("catalog-photo-11").assertExists()
        ui.onNodeWithTag("catalog-photo-10").assertExists()

        ui.onNodeWithTag("media-filter-images").performClick()
        waitFor { ui.onAllNodesWithTag("catalog-photo-11").fetchSemanticsNodes().isEmpty() }
        ui.onNodeWithTag("catalog-photo-10").assertExists()
        ui.onAllNodesWithTag("catalog-photo-12").assertCountEquals(0)

        ui.onNodeWithTag("media-filter-videos").performClick()
        waitFor { ui.onAllNodesWithTag("catalog-photo-10").fetchSemanticsNodes().isEmpty() }
        ui.onNodeWithTag("catalog-photo-11").assertExists()
        ui.onNodeWithTag("catalog-photo-12").assertExists()

        // Select small <=20MB video and add to draft via streaming file intake
        ui.onNodeWithTag("catalog-photo-select-11").performClick()
        ui.onNodeWithTag("photo-catalog-add").assertIsEnabled().performClick()
        waitFor { !session.importing&&session.attachments.size==1&&ui.onAllNodesWithTag("attachment-panel").fetchSemanticsNodes().isEmpty() }

        val saved=session.attachments.single()
        assertEquals("clip-11.mp4",saved.manifest.name)
        assertEquals("video/mp4",saved.manifest.mediaType)
        assertEquals(smallVideo.id,saved.photoSourceId)
        assertArrayEquals(smallPayload,runBlocking { NativeDraftFiles(acceptance.owned.storage).bytes(saved.manifest) })
    }

    @Test fun oversizedVideoIsSkippedFromSuggestionWhileSmallVideoIsSuggestedAndAdded() {
        val smallPayload=ByteArray(4096) { ((it * 7) % 251).toByte() }
        lateinit var bigVideo: NativeRecentPhoto
        lateinit var smallVideo: NativeRecentPhoto

        // Oversized video >20MB must NOT trigger chat suggestion banner
        acceptance.main {
            val now=System.currentTimeMillis()/1000.0
            bigVideo=source.video(21,added=now,durationMs=60_000L,sizeBytes=30L*1024L*1024L)
            source.publish(listOf(bigVideo)+source.rows)
        }
        waitFor { library.recent.any { it.id==bigVideo.id } }
        assertNull("Oversized >20MB video must not appear in chat recommendation bar",library.suggestion)
        ui.onAllNodesWithTag("recent-attachment-hint").assertCountEquals(0)

        // Small <=20MB video triggers recommendation banner with video copy and duration
        acceptance.main {
            val now=System.currentTimeMillis()/1000.0
            smallVideo=source.video(22,added=now,durationMs=8_000L,sizeBytes=smallPayload.size.toLong(),payload=smallPayload)
            source.publish(listOf(smallVideo)+source.rows)
        }
        waitFor { library.suggestion?.photo?.id==smallVideo.id }
        ui.onNodeWithTag("recent-attachment-hint").assertIsDisplayed()
        ui.onNodeWithText(text.tr("要添加这段视频吗？")).assertIsDisplayed()
        ui.onNodeWithText(text.tr("最近新增的视频")+" · 0:08").assertIsDisplayed()

        // Tap Add -> adds byte-exact video to draft and dismisses recommendation
        ui.onNodeWithTag("recent-attachment-add").performClick()
        waitFor { !session.importing&&session.attachments.size==1&&library.suggestion==null }
        val saved=session.attachments.single()
        assertEquals("clip-22.mp4",saved.manifest.name)
        assertEquals("video/mp4",saved.manifest.mediaType)
        assertEquals(smallVideo.id,saved.photoSourceId)
        assertArrayEquals(smallPayload,runBlocking { NativeDraftFiles(acceptance.owned.storage).bytes(saved.manifest) })
    }

    @Test fun oversizedVideoJumpOpensFileTransfersPageWithMediaPickerButton() {
        lateinit var bigVideo: NativeRecentPhoto
        acceptance.main {
            val now=System.currentTimeMillis()/1000.0
            bigVideo=source.video(31,added=now-1200,durationMs=75_000L,sizeBytes=28L*1024L*1024L)
            source.publish(listOf(bigVideo)+source.rows)
        }
        waitFor { library.recent.any { it.id==bigVideo.id } }

        ui.onNodeWithTag("composer-add").performClick()
        ui.onNodeWithTag("attachment-panel").assertExists()
        ui.onNodeWithTag("recent-photo-select-31").performClick()
        ui.onNodeWithTag("attachment-open-file-transfers").assertIsDisplayed().performClick()

        // Attachment panel closes and File Transfers sheet opens with album media picker button
        waitFor { ui.onAllNodesWithTag("attachment-panel").fetchSemanticsNodes().isEmpty() }
        ui.onNodeWithTag("file-transfers").assertExists()
        ui.onNodeWithTag("choose-transfer-files").assertExists()
        ui.onNodeWithTag("choose-transfer-media").assertExists()
    }

    @Test fun videoOriginValidationAndOversizedStreamingGuard() {
        assertTrue(NativePhotoOrigins.valid("content://media/external/images/media/42"))
        assertTrue(NativePhotoOrigins.valid("content://media/external/video/media/42"))
        assertFalse(NativePhotoOrigins.valid("content://media/external/audio/media/42"))
        assertEquals("0:08",NativeMediaFormat.durationText(8_000L))
        assertEquals("1:05",NativeMediaFormat.durationText(65_000L))
        assertEquals("1:01:05",NativeMediaFormat.durationText(3_665_000L))

        val dir=File(ui.activity.cacheDir,"resources/video-limit-${UUID.randomUUID()}").apply { mkdirs() }
        val file=File(dir,"too-big.mp4")
        try {
            // Create a 21 MiB sparse/zero file to verify streaming readVideo aborts with VIDEO_TOO_LARGE
            java.io.RandomAccessFile(file,"rw").use { it.setLength(21L*1024L*1024L) }
            val uri: Uri=FileProvider.getUriForFile(ui.activity,ui.activity.packageName+".resources",file)
            val thrown=try {
                runBlocking { NativePhotoIntake.readVideo(ui.activity.contentResolver,uri,"video/mp4",ui.activity.cacheDir) }
                null
            } catch(error: NativeFileIntakeFailure) { error }
            assertNotNull("Expected >20MB video to be rejected",thrown)
            assertEquals(NativePhotoIntake.VIDEO_TOO_LARGE,thrown!!.key)
        } finally {
            file.delete();dir.delete()
        }
    }

    @Test fun realMediaStoreQueriesMixedImagesAndVideosAndFiltersWithRealVideoThumbnail() = runBlocking {
        val context=ui.activity
        val resolver=context.contentResolver
        val realSource=NativeRecentPhotos(context)
        assertEquals("Physical/emulator acceptance expects FULL media access",NativePhotoAccess.FULL,realSource.access())
        assertFalse("READ_MEDIA_VIDEO must be granted",realSource.videoAccessMissing())

        val nonce=UUID.randomUUID().toString().take(8)
        var createdImage: Uri?=null
        var createdVideo: Uri?=null
        try {
            // 1. Insert real PNG into MediaStore.Images
            val bmp=android.graphics.Bitmap.createBitmap(16,16,android.graphics.Bitmap.Config.ARGB_8888).apply { eraseColor(android.graphics.Color.BLUE) }
            val pngBytes=java.io.ByteArrayOutputStream().also { bmp.compress(android.graphics.Bitmap.CompressFormat.PNG,100,it) }.toByteArray()
            bmp.recycle()
            val imgValues=android.content.ContentValues().apply {
                put(android.provider.MediaStore.Images.Media.DISPLAY_NAME,"ah-video-accept-$nonce.png")
                put(android.provider.MediaStore.Images.Media.MIME_TYPE,"image/png")
                if(android.os.Build.VERSION.SDK_INT>=29) {
                    put(android.provider.MediaStore.Images.Media.RELATIVE_PATH,"Pictures/AgentHubAccept")
                    put(android.provider.MediaStore.Images.Media.IS_PENDING,1)
                }
            }
            createdImage=checkNotNull(resolver.insert(android.provider.MediaStore.Images.Media.EXTERNAL_CONTENT_URI,imgValues))
            resolver.openOutputStream(createdImage)!!.use { it.write(pngBytes) }
            if(android.os.Build.VERSION.SDK_INT>=29) {
                resolver.update(createdImage,android.content.ContentValues().apply { put(android.provider.MediaStore.Images.Media.IS_PENDING,0) },null,null)
            }

            // 2. Generate a valid real H.264 MP4 via MediaCodec/MediaMuxer or copy bundled minimal MP4 bytes and insert into MediaStore.Video
            val videoFile=File(context.cacheDir,"accept-real-$nonce.mp4")
            try {
                createMinimalValidMp4(videoFile)
                val mp4Bytes=videoFile.readBytes()
                assertTrue("Generated valid MP4 must be non-empty",mp4Bytes.size>512)
                val vidValues=android.content.ContentValues().apply {
                    put(android.provider.MediaStore.Video.Media.DISPLAY_NAME,"ah-video-accept-$nonce.mp4")
                    put(android.provider.MediaStore.Video.Media.MIME_TYPE,"video/mp4")
                    if(android.os.Build.VERSION.SDK_INT>=29) {
                        put(android.provider.MediaStore.Video.Media.RELATIVE_PATH,"Movies/AgentHubAccept")
                        put(android.provider.MediaStore.Video.Media.IS_PENDING,1)
                    }
                }
                createdVideo=checkNotNull(resolver.insert(android.provider.MediaStore.Video.Media.EXTERNAL_CONTENT_URI,vidValues))
                resolver.openOutputStream(createdVideo)!!.use { it.write(mp4Bytes) }
                if(android.os.Build.VERSION.SDK_INT>=29) {
                    resolver.update(createdVideo,android.content.ContentValues().apply { put(android.provider.MediaStore.Video.Media.IS_PENDING,0) },null,null)
                }

                // Wait briefly for MediaProvider scan metadata
                delay(500)

                val allPage=realSource.page(null,60,NativeMediaFilter.ALL)
                val imgRow=allPage.photos.firstOrNull { it.uri==createdImage }
                val vidRow=allPage.photos.firstOrNull { it.uri==createdVideo }
                assertNotNull("ALL filter must include real MediaStore image",imgRow)
                assertNotNull("ALL filter must include real MediaStore video",vidRow)
                assertFalse(imgRow!!.isVideo)
                assertTrue(vidRow!!.isVideo)
                assertEquals(mp4Bytes.size.toLong(),vidRow.sizeBytes)

                val imagesOnly=realSource.page(null,60,NativeMediaFilter.IMAGES)
                assertTrue(imagesOnly.photos.any { it.uri==createdImage })
                assertTrue(imagesOnly.photos.none { it.isVideo })

                val videosOnly=realSource.page(null,60,NativeMediaFilter.VIDEOS)
                assertTrue(videosOnly.photos.any { it.uri==createdVideo })
                assertTrue(videosOnly.photos.all { it.isVideo })

                // Verify real hardware video thumbnail and streaming video intake
                val thumb=realSource.thumbnail(vidRow)
                assertNotNull("Real MediaStore video must produce a thumbnail bitmap",thumb)
                thumb!!.recycle()

                val streamed=realSource.input(vidRow)
                try {
                    assertNotNull("Video intake must stream to temp file rather than heap ByteArray",streamed.sourceFile)
                    assertTrue(streamed.bytes.isEmpty())
                    assertEquals("video/mp4",streamed.mediaType)
                    assertArrayEquals(mp4Bytes,streamed.sourceFile!!.readBytes())
                } finally {
                    if(streamed.deleteSourceFile)streamed.sourceFile?.delete()
                }
            } finally {
                videoFile.delete()
            }
        } finally {
            createdImage?.let { resolver.delete(it,null,null) }
            createdVideo?.let { resolver.delete(it,null,null) }
        }
    }

    private fun createMinimalValidMp4(outFile: File) {
        val width=160;val height=120
        val format=android.media.MediaFormat.createVideoFormat(android.media.MediaFormat.MIMETYPE_VIDEO_AVC,width,height).apply {
            setInteger(android.media.MediaFormat.KEY_COLOR_FORMAT,android.media.MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface)
            setInteger(android.media.MediaFormat.KEY_BIT_RATE,200_000)
            setInteger(android.media.MediaFormat.KEY_FRAME_RATE,15)
            setInteger(android.media.MediaFormat.KEY_I_FRAME_INTERVAL,1)
        }
        val encoder=android.media.MediaCodec.createEncoderByType(android.media.MediaFormat.MIMETYPE_VIDEO_AVC)
        val muxer=android.media.MediaMuxer(outFile.absolutePath,android.media.MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4)
        var trackIndex=-1;var muxerStarted=false
        try {
            encoder.configure(format,null,null,android.media.MediaCodec.CONFIGURE_FLAG_ENCODE)
            val surface=encoder.createInputSurface()
            encoder.start()
            val info=android.media.MediaCodec.BufferInfo()
            fun drain(endOfStream: Boolean) {
                if(endOfStream)encoder.signalEndOfInputStream()
                while(true) {
                    val idx=encoder.dequeueOutputBuffer(info,10_000)
                    when {
                        idx==android.media.MediaCodec.INFO_TRY_AGAIN_LATER -> if(!endOfStream)return
                        idx==android.media.MediaCodec.INFO_OUTPUT_FORMAT_CHANGED -> {
                            trackIndex=muxer.addTrack(encoder.outputFormat);muxer.start();muxerStarted=true
                        }
                        idx>=0 -> {
                            val buf=encoder.getOutputBuffer(idx)!!
                            if((info.flags and android.media.MediaCodec.BUFFER_FLAG_CODEC_CONFIG)!=0)info.size=0
                            if(info.size>0&&muxerStarted) {
                                buf.position(info.offset);buf.limit(info.offset+info.size)
                                muxer.writeSampleData(trackIndex,buf,info)
                            }
                            encoder.releaseOutputBuffer(idx,false)
                            if((info.flags and android.media.MediaCodec.BUFFER_FLAG_END_OF_STREAM)!=0)return
                        }
                    }
                }
            }
            for(frame in 0 until 15) {
                val canvas=surface.lockCanvas(null)
                canvas.drawColor(if(frame%2==0) android.graphics.Color.rgb(30,136,229) else android.graphics.Color.rgb(255,152,0))
                surface.unlockCanvasAndPost(canvas)
                drain(false)
            }
            drain(true)
            surface.release()
        } finally {
            runCatching { encoder.stop() }
            runCatching { encoder.release() }
            if(muxerStarted)runCatching { muxer.stop() }
            runCatching { muxer.release() }
        }
    }
}
