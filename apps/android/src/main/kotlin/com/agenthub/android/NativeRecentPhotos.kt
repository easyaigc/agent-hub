package com.agenthub.android

import android.Manifest
import android.content.ContentResolver
import android.content.ContentUris
import android.content.Context
import android.content.pm.PackageManager
import android.database.ContentObserver
import android.graphics.Bitmap
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.CancellationSignal
import android.os.Handler
import android.os.Looper
import android.provider.MediaStore
import android.util.Size
import kotlinx.coroutines.*

internal enum class NativeMediaKind { IMAGE, VIDEO }
internal enum class NativeMediaFilter { ALL, IMAGES, VIDEOS }

internal object NativeMediaFormat {
    fun durationText(durationMs: Long): String {
        if(durationMs<=0L)return "0:00"
        val total=((durationMs+500L)/1000L).coerceAtLeast(0L)
        val hours=total/3600L
        val minutes=(total%3600L)/60L
        val seconds=total%60L
        return if(hours>0L)String.format(java.util.Locale.US,"%d:%02d:%02d",hours,minutes,seconds)
        else String.format(java.util.Locale.US,"%d:%02d",minutes,seconds)
    }
}

internal data class NativeRecentPhoto(
    val uri: Uri,
    val addedAtSeconds: Double?=null,
    val name: String?=null,
    val sortAddedSeconds: Long?=addedAtSeconds?.toLong(),
    val kind: NativeMediaKind=NativeMediaKind.IMAGE,
    val durationMs: Long=0L,
    val sizeBytes: Long?=null,
) {
    val id get()=uri.toString()
    val isVideo get()=kind==NativeMediaKind.VIDEO
    val isOversizedForChat get()=isVideo&&(sizeBytes?.let {it>NativeFileIntake.MAXIMUM_BYTES.toLong()}==true)
    val cursor get()=NativePhotoCursor(sortAddedSeconds,requireNotNull(uri.lastPathSegment?.toLongOrNull()))
}
internal interface NativeRecentPhotoSource {
    fun access(): NativePhotoAccess
    fun permissions(): Array<String>
    fun videoAccessMissing(): Boolean=false
    fun videoPermissions(): Array<String> = permissions()
    fun observe(changed: ()->Unit): ()->Unit
    suspend fun snapshot(limit: Int=30): List<NativeRecentPhoto>
    suspend fun page(after: NativePhotoCursor?,limit: Int=60): NativePhotoPage {
        check(after==null) {"Photo catalogue paging is unavailable for this source"}
        val values=snapshot(limit)
        return NativePhotoPage(values,if(values.size==limit)values.last().cursor else null)
    }
    suspend fun page(after: NativePhotoCursor?,limit: Int=60,filter: NativeMediaFilter): NativePhotoPage = page(after,limit)
    suspend fun thumbnail(photo: NativeRecentPhoto): Bitmap?
    suspend fun preview(photo: NativeRecentPhoto): Bitmap?=thumbnail(photo)
    suspend fun input(photo: NativeRecentPhoto): LocalAttachmentInput
}
internal enum class NativePhotoAccess { NONE, LIMITED, FULL }

/** Photo and video library metadata/thumbnails only. Original bytes are read after an explicit tap. */
internal class NativeRecentPhotos(context: Context): NativeRecentPhotoSource {
    private val context=context.applicationContext
    private val resolver=this.context.contentResolver
    private fun hasImages(): Boolean =
        context.checkSelfPermission(if(Build.VERSION.SDK_INT>=33)Manifest.permission.READ_MEDIA_IMAGES else Manifest.permission.READ_EXTERNAL_STORAGE)==PackageManager.PERMISSION_GRANTED
    private fun hasVideos(): Boolean =
        context.checkSelfPermission(if(Build.VERSION.SDK_INT>=33)Manifest.permission.READ_MEDIA_VIDEO else Manifest.permission.READ_EXTERNAL_STORAGE)==PackageManager.PERMISSION_GRANTED
    private fun hasLimited(): Boolean =
        Build.VERSION.SDK_INT>=34&&context.checkSelfPermission(Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED)==PackageManager.PERMISSION_GRANTED
    override fun access(): NativePhotoAccess = when {
        hasImages()||hasVideos() -> NativePhotoAccess.FULL
        hasLimited() -> NativePhotoAccess.LIMITED
        else -> NativePhotoAccess.NONE
    }
    override fun videoAccessMissing(): Boolean = Build.VERSION.SDK_INT>=33&&hasImages()&&!hasVideos()
    override fun permissions(): Array<String> = when {
        Build.VERSION.SDK_INT>=34 -> arrayOf(Manifest.permission.READ_MEDIA_IMAGES,Manifest.permission.READ_MEDIA_VIDEO,Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED)
        Build.VERSION.SDK_INT>=33 -> arrayOf(Manifest.permission.READ_MEDIA_IMAGES,Manifest.permission.READ_MEDIA_VIDEO)
        else -> arrayOf(Manifest.permission.READ_EXTERNAL_STORAGE)
    }
    override fun videoPermissions(): Array<String> = when {
        Build.VERSION.SDK_INT>=34 -> arrayOf(Manifest.permission.READ_MEDIA_VIDEO,Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED)
        Build.VERSION.SDK_INT>=33 -> arrayOf(Manifest.permission.READ_MEDIA_VIDEO)
        else -> arrayOf(Manifest.permission.READ_EXTERNAL_STORAGE)
    }
    override fun observe(changed: ()->Unit): ()->Unit {
        val observer=object: ContentObserver(Handler(Looper.getMainLooper())) { override fun onChange(selfChange: Boolean) { changed() } }
        resolver.registerContentObserver(MediaStore.Images.Media.EXTERNAL_CONTENT_URI,true,observer)
        resolver.registerContentObserver(MediaStore.Video.Media.EXTERNAL_CONTENT_URI,true,observer)
        return { resolver.unregisterContentObserver(observer) }
    }
    override suspend fun snapshot(limit: Int): List<NativeRecentPhoto> = page(null,limit,NativeMediaFilter.ALL).photos
    override suspend fun page(after: NativePhotoCursor?,limit: Int): NativePhotoPage = page(after,limit,NativeMediaFilter.ALL)
    override suspend fun page(after: NativePhotoCursor?,limit: Int,filter: NativeMediaFilter): NativePhotoPage {
        require(limit in 1..64)
        val canReadImages=hasImages()||hasLimited()
        val canReadVideos=hasVideos()||hasLimited()
        val wantImages=canReadImages&&(filter==NativeMediaFilter.ALL||filter==NativeMediaFilter.IMAGES)
        val wantVideos=canReadVideos&&(filter==NativeMediaFilter.ALL||filter==NativeMediaFilter.VIDEOS)
        if(!wantImages&&!wantVideos)return NativePhotoPage(emptyList(),null)
        val result=cancellableRead { signal ->
            val rows=mutableListOf<NativeRecentPhoto>()
            val (contentUri,projection,extraFilter)=when {
                wantImages&&!wantVideos -> Triple(
                    MediaStore.Images.Media.EXTERNAL_CONTENT_URI,
                    arrayOf(MediaStore.Images.Media._ID,MediaStore.Images.Media.DATE_ADDED,MediaStore.Images.Media.DISPLAY_NAME,MediaStore.Images.Media.SIZE),
                    null as String?,
                )
                !wantImages&&wantVideos -> Triple(
                    MediaStore.Video.Media.EXTERNAL_CONTENT_URI,
                    arrayOf(MediaStore.Video.Media._ID,MediaStore.Video.Media.DATE_ADDED,MediaStore.Video.Media.DISPLAY_NAME,MediaStore.Video.Media.DURATION,MediaStore.Video.Media.SIZE),
                    null as String?,
                )
                else -> Triple(
                    MediaStore.Files.getContentUri("external"),
                    arrayOf(MediaStore.Files.FileColumns._ID,MediaStore.Files.FileColumns.DATE_ADDED,MediaStore.Files.FileColumns.DISPLAY_NAME,MediaStore.Files.FileColumns.MEDIA_TYPE,MediaStore.Video.VideoColumns.DURATION,MediaStore.Files.FileColumns.SIZE),
                    "${MediaStore.Files.FileColumns.MEDIA_TYPE} IN (${MediaStore.Files.FileColumns.MEDIA_TYPE_IMAGE},${MediaStore.Files.FileColumns.MEDIA_TYPE_VIDEO})",
                )
            }
            val selection=NativePhotoQuery.selection(after,Build.VERSION.SDK_INT,extraFilter)
            val query=Bundle().apply {
                putString(ContentResolver.QUERY_ARG_SQL_SORT_ORDER,NativePhotoQuery.ORDER)
                putInt(ContentResolver.QUERY_ARG_LIMIT,limit+1)
                selection.first?.let {putString(ContentResolver.QUERY_ARG_SQL_SELECTION,it)}
                if(selection.second.isNotEmpty())putStringArray(ContentResolver.QUERY_ARG_SQL_SELECTION_ARGS,selection.second)
            }
            resolver.query(contentUri,projection,query,signal)?.use { cursor ->
                val idCol=cursor.getColumnIndexOrThrow(MediaStore.MediaColumns._ID)
                val addedCol=cursor.getColumnIndexOrThrow(MediaStore.MediaColumns.DATE_ADDED)
                val nameCol=cursor.getColumnIndexOrThrow(MediaStore.MediaColumns.DISPLAY_NAME)
                val typeCol=cursor.getColumnIndex(MediaStore.Files.FileColumns.MEDIA_TYPE)
                val durationCol=cursor.getColumnIndex(MediaStore.Video.VideoColumns.DURATION)
                val sizeCol=cursor.getColumnIndex(MediaStore.MediaColumns.SIZE)
                while(rows.size<limit+1&&cursor.moveToNext()) {
                    signal.throwIfCanceled()
                    val rowId=cursor.getLong(idCol)
                    val rawAdded=if(cursor.isNull(addedCol))null else cursor.getLong(addedCol)
                    val rowName=if(cursor.isNull(nameCol))null else cursor.getString(nameCol)
                    val isVideo=when {
                        !wantImages&&wantVideos -> true
                        wantImages&&!wantVideos -> false
                        else -> typeCol>=0&&!cursor.isNull(typeCol)&&cursor.getInt(typeCol)==MediaStore.Files.FileColumns.MEDIA_TYPE_VIDEO
                    }
                    val duration=if(isVideo&&durationCol>=0&&!cursor.isNull(durationCol))cursor.getLong(durationCol).coerceAtLeast(0L) else 0L
                    val size=if(sizeCol>=0&&!cursor.isNull(sizeCol))cursor.getLong(sizeCol).takeIf {it>=0L} else null
                    val itemUri=ContentUris.withAppendedId(if(isVideo)MediaStore.Video.Media.EXTERNAL_CONTENT_URI else MediaStore.Images.Media.EXTERNAL_CONTENT_URI,rowId)
                    rows.add(NativeRecentPhoto(
                        uri=itemUri,
                        addedAtSeconds=rawAdded?.takeIf {it>0}?.toDouble(),
                        name=rowName,
                        sortAddedSeconds=rawAdded,
                        kind=if(isVideo)NativeMediaKind.VIDEO else NativeMediaKind.IMAGE,
                        durationMs=duration,
                        sizeBytes=size,
                    ))
                }
            }
            val visible=rows.take(limit)
            NativePhotoPage(visible,if(rows.size>limit)visible.last().cursor else null)
        }
        return if(access()==NativePhotoAccess.NONE)NativePhotoPage(emptyList(),null) else result
    }
    override suspend fun thumbnail(photo: NativeRecentPhoto): Bitmap? {
        if(access()==NativePhotoAccess.NONE)return null
        requireOwnedMediaUri(photo)
        return cancellableRead { signal ->
            val image=if(Build.VERSION.SDK_INT>=29)resolver.loadThumbnail(photo.uri,Size(THUMBNAIL_EDGE,THUMBNAIL_EDGE),signal)
                else if(photo.isVideo)@Suppress("DEPRECATION") MediaStore.Video.Thumbnails.getThumbnail(resolver,ContentUris.parseId(photo.uri),MediaStore.Video.Thumbnails.MINI_KIND,null)
                else @Suppress("DEPRECATION") MediaStore.Images.Thumbnails.getThumbnail(resolver,ContentUris.parseId(photo.uri),MediaStore.Images.Thumbnails.MINI_KIND,null)
            if(image==null)null else {
                val scale=minOf(1f,THUMBNAIL_EDGE.toFloat()/maxOf(image.width,image.height))
                if(scale>=1f)image else Bitmap.createScaledBitmap(image,maxOf(1,(image.width*scale).toInt()),maxOf(1,(image.height*scale).toInt()),true).also { image.recycle() }
            }
        }
    }
    override suspend fun preview(photo: NativeRecentPhoto): Bitmap? {
        requireOwnedMediaUri(photo)
        if(access()==NativePhotoAccess.NONE)return null
        if(photo.isVideo)return thumbnail(photo)
        val bytes=withContext(Dispatchers.IO) {
            resolver.openInputStream(photo.uri)?.use { stream ->
                val out=java.io.ByteArrayOutputStream();val buffer=ByteArray(32*1024)
                while(true) { ensureActive();val n=stream.read(buffer);if(n<0)break;require(out.size()+n<=20*1024*1024);out.write(buffer,0,n) }
                out.toByteArray()
            }
        } ?: return null
        val image=NativeAttachmentImageDecoder.decode(bytes)
        return if(access()!=NativePhotoAccess.NONE)image else null
    }
    override suspend fun input(photo: NativeRecentPhoto): LocalAttachmentInput {
        requireOwnedMediaUri(photo)
        if(access()==NativePhotoAccess.NONE)throw NativeFileIntakeFailure(NativePhotoIntake.UNREADABLE_MEDIA)
        return NativePhotoIntake.read(resolver,photo.uri,context.cacheDir)
    }
    private fun requireOwnedMediaUri(photo: NativeRecentPhoto) {
        val segs=photo.uri.pathSegments
        require(photo.uri.scheme=="content"&&photo.uri.authority=="media"&&segs.size==4&&
            segs[0]=="external"&&(segs[1]=="images"||segs[1]=="video")&&segs[2]=="media"&&
            photo.uri.lastPathSegment?.toLongOrNull()?.let { it>=0 }==true)
    }
    private suspend fun <T> cancellableRead(read: (CancellationSignal)->T): T = coroutineScope {
        suspendCancellableCoroutine { continuation ->
            val signal=CancellationSignal()
            val job=launch(Dispatchers.IO) {
                try {
                    val result=read(signal)
                    continuation.resumeWith(Result.success(result))
                }catch(failure: Exception) { continuation.resumeWith(Result.failure(failure)) }
            }
            continuation.invokeOnCancellation { signal.cancel();job.cancel() }
        }
    }
    companion object { const val MAXIMUM_PHOTOS=30;const val THUMBNAIL_EDGE=180 }
}

/** Native query boundary; shared with SQLite integration checks, not a remote command. */
internal object NativePhotoQuery {
    fun selection(after: NativePhotoCursor?,sdk: Int,extraFilter: String?=null): Pair<String?,Array<String>> {
        val filter=mutableListOf<String>();val arguments=mutableListOf<String>()
        if(!extraFilter.isNullOrBlank())filter.add("($extraFilter)")
        if(sdk>=29)filter.add(MediaStore.MediaColumns.IS_PENDING+" = 0")
        if(sdk>=30)filter.add(MediaStore.MediaColumns.IS_TRASHED+" = 0")
        if(after!=null) {
            if(after.addedSeconds==null) {
                filter.add("("+MediaStore.MediaColumns.DATE_ADDED+" IS NULL AND "+MediaStore.MediaColumns._ID+" < ?)")
                arguments.add(after.id.toString())
            } else {
                filter.add("("+MediaStore.MediaColumns.DATE_ADDED+" < ? OR "+MediaStore.MediaColumns.DATE_ADDED+" IS NULL OR ("+MediaStore.MediaColumns.DATE_ADDED+" = ? AND "+MediaStore.MediaColumns._ID+" < ?))")
                arguments.addAll(listOf(after.addedSeconds.toString(),after.addedSeconds.toString(),after.id.toString()))
            }
        }
        return filter.takeIf {it.isNotEmpty()}?.joinToString(" AND ") to arguments.toTypedArray()
    }
    const val ORDER="date_added DESC, _id DESC"
}
