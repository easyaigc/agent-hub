package com.agenthub.android

import android.content.ContentResolver
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.provider.OpenableColumns
import android.webkit.MimeTypeMap
import androidx.exifinterface.media.ExifInterface
import kotlinx.coroutines.*
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream

/** User-selected photos follow iOS local PNG/JPEG preparation; videos stream to disk within 20 MiB. */
internal object NativePhotoIntake {
    const val UNREADABLE="无法读取这张图片，请选择可预览的静态图片。"
    const val UNREADABLE_MEDIA="无法读取所选媒体，请重新选择图片或视频。"
    const val VIDEO_TOO_LARGE="视频超过 20 MB，请改用「文件互传」发送到电脑，再复制电脑路径在对话中使用。"
    const val MAXIMUM_PHOTOS=5
    suspend fun read(resolver: ContentResolver,uri: Uri,cacheDir: File?=null): LocalAttachmentInput {
        val detectedType=resolver.getType(uri)?.lowercase().orEmpty()
        val isVideoUri=detectedType.startsWith("video/")||
            (uri.scheme=="content"&&uri.authority=="media"&&uri.pathSegments.size>=3&&uri.pathSegments[1]=="video")
        if(isVideoUri)return readVideo(resolver,uri,detectedType,cacheDir)
        val input=try { NativeFileIntake.read(resolver,uri) }catch(error: NativeFileIntakeFailure) {
            if(error.key==NativeFileIntakeFailure.TOO_LARGE)throw error
            throw NativeFileIntakeFailure(UNREADABLE,error)
        }
        if(input.mediaType.startsWith("video/"))return readVideo(resolver,uri,input.mediaType,cacheDir)
        return normalize(input)
    }
    suspend fun readVideo(resolver: ContentResolver,uri: Uri,detectedType: String="",cacheDir: File?=null): LocalAttachmentInput = withContext(Dispatchers.IO) {
        if(uri.scheme!="content"||uri.authority.isNullOrBlank())throw NativeFileIntakeFailure(UNREADABLE_MEDIA)
        var tempFile: File?=null
        try {
            currentCoroutineContext().ensureActive()
            var name: String?=null;var declaredSize: Long?=null
            resolver.query(uri,arrayOf(OpenableColumns.DISPLAY_NAME,OpenableColumns.SIZE),null,null,null)?.use { cursor ->
                if(cursor.moveToFirst()) {
                    val n=cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);if(n>=0&&!cursor.isNull(n))name=cursor.getString(n)
                    val s=cursor.getColumnIndex(OpenableColumns.SIZE);if(s>=0&&!cursor.isNull(s))cursor.getLong(s).takeIf { it>=0 }?.let { declaredSize=it }
                }
            }
            if(declaredSize?.let { it>NativeFileIntake.MAXIMUM_BYTES.toLong() }==true)throw NativeFileIntakeFailure(VIDEO_TOO_LARGE)
            if(declaredSize==0L)throw NativeFileIntakeFailure(NativeFileIntakeFailure.TOO_LARGE)
            val media=(detectedType.takeIf { it.startsWith("video/") } ?: resolver.getType(uri)?.takeIf { it.isNotBlank() } ?: "video/mp4")
            val extension=MimeTypeMap.getSingleton().getExtensionFromMimeType(media)?.takeIf { it.matches(Regex("[A-Za-z0-9]{1,12}")) } ?: "mp4"
            val fallback="video.$extension"
            val cleanedName=name?.substringAfterLast('/')?.substringAfterLast('\\')?.filter { it>=' '&&it!='\u007f' }?.trim()?.take(512)?.takeIf { it.isNotEmpty() } ?: fallback
            val fileName=if('.' in cleanedName)cleanedName else "$cleanedName.$extension"
            val rootDir=cacheDir?.takeIf { it.isDirectory }
            val staged=if(rootDir!=null)File.createTempFile("agenthub-video-",".$extension",rootDir) else File.createTempFile("agenthub-video-",".$extension")
            tempFile=staged
            var total=0L
            resolver.openInputStream(uri)?.use { input ->
                FileOutputStream(staged).use { output ->
                    val buffer=ByteArray(65_536)
                    while(true) {
                        currentCoroutineContext().ensureActive()
                        val n=input.read(buffer)
                        if(n<0)break
                        if(total+n>NativeFileIntake.MAXIMUM_BYTES.toLong())throw NativeFileIntakeFailure(VIDEO_TOO_LARGE)
                        output.write(buffer,0,n)
                        total+=n
                    }
                    output.flush()
                }
            } ?: throw NativeFileIntakeFailure(NativeFileIntakeFailure.UNAVAILABLE)
            currentCoroutineContext().ensureActive()
            if(total<=0L)throw NativeFileIntakeFailure(NativeFileIntakeFailure.TOO_LARGE)
            if(declaredSize?.let { it!=total }==true)throw NativeFileIntakeFailure(NativeFileIntakeFailure.CHANGED)
            val result=LocalAttachmentInput(fileName,media,ByteArray(0),sourceFile=staged,deleteSourceFile=true)
            tempFile=null
            result
        } catch(cancel: CancellationException) { tempFile?.delete();throw cancel }
          catch(failure: NativeFileIntakeFailure) { tempFile?.delete();throw failure }
          catch(failure: Exception) { tempFile?.delete();throw NativeFileIntakeFailure(UNREADABLE_MEDIA,failure) }
          catch(failure: OutOfMemoryError) { tempFile?.delete();throw NativeFileIntakeFailure(UNREADABLE_MEDIA,failure) }
    }
    suspend fun normalize(input: LocalAttachmentInput): LocalAttachmentInput = withContext(Dispatchers.IO) {
        var decoded: Bitmap?=null;var oriented: Bitmap?=null
        try {
            currentCoroutineContext().ensureActive()
            if(input.bytes.isEmpty()||input.bytes.size>NativeFileIntake.MAXIMUM_BYTES)throw NativeFileIntakeFailure(NativeFileIntakeFailure.TOO_LARGE)
            if(!input.mediaType.startsWith("image/"))throw NativeFileIntakeFailure(UNREADABLE)
            val bounds=BitmapFactory.Options().apply { inJustDecodeBounds=true };BitmapFactory.decodeByteArray(input.bytes,0,input.bytes.size,bounds)
            if(bounds.outWidth<=0||bounds.outHeight<=0||bounds.outWidth.toLong()*bounds.outHeight>100_000_000)throw NativeFileIntakeFailure(UNREADABLE)
            decoded=BitmapFactory.decodeByteArray(input.bytes,0,input.bytes.size) ?: throw NativeFileIntakeFailure(UNREADABLE)
            val orientation=ByteArrayInputStream(input.bytes).use { ExifInterface(it).getAttributeInt(ExifInterface.TAG_ORIENTATION,ExifInterface.ORIENTATION_NORMAL) }
            oriented=NativeImageOrientation.apply(decoded,orientation)
            currentCoroutineContext().ensureActive()
            val png=input.name.substringAfterLast('.',"").equals("png",ignoreCase=true)
            val output=object: ByteArrayOutputStream() {
                override fun write(bytes: ByteArray,offset: Int,length: Int) {
                    if(length>NativeFileIntake.MAXIMUM_BYTES-size())throw NativeFileIntakeFailure(NativeFileIntakeFailure.TOO_LARGE)
                    super.write(bytes,offset,length)
                }
                override fun write(value: Int) {
                    if(size()>=NativeFileIntake.MAXIMUM_BYTES)throw NativeFileIntakeFailure(NativeFileIntakeFailure.TOO_LARGE)
                    super.write(value)
                }
            }
            if(!oriented.compress(if(png)Bitmap.CompressFormat.PNG else Bitmap.CompressFormat.JPEG,92,output))throw NativeFileIntakeFailure(UNREADABLE)
            if(output.size()>NativeFileIntake.MAXIMUM_BYTES)throw NativeFileIntakeFailure(NativeFileIntakeFailure.TOO_LARGE)
            currentCoroutineContext().ensureActive()
            val base=input.name.substringBeforeLast('.',input.name).ifBlank { "image" }.take(508)
            LocalAttachmentInput(base+if(png)".png"else".jpg",if(png)"image/png"else"image/jpeg",output.toByteArray())
        }catch(cancel: CancellationException) { throw cancel }
         catch(error: NativeFileIntakeFailure) { throw error }
         catch(error: Exception) { throw NativeFileIntakeFailure(UNREADABLE,error) }
         catch(error: OutOfMemoryError) { throw NativeFileIntakeFailure(UNREADABLE,error) }
        finally { if(oriented!==decoded)oriented?.recycle();decoded?.recycle() }
    }
}
