package com.agenthub.android

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.Image
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import org.commonmark.node.HtmlBlock
import org.commonmark.node.HtmlInline
import org.commonmark.node.Node
import org.commonmark.node.Image as MarkdownImage
import org.commonmark.node.Text as MarkdownText

internal val LocalNativeMediaPreload=staticCompositionLocalOf<((String)->Unit)?> { null }
internal enum class NativeMessageMediaKind(val icon: String) { Image("photo"),Video("image"),Audio("mic") }
internal object NativeMessageMedia {
    private val imgTagRegex=Regex("<img\\b([^>]{1,8192})>",RegexOption.IGNORE_CASE)
    private val srcAttrRegex=Regex("\\bsrc\\s*=\\s*(?:\"([^\"\\r\\n]{1,2048})\"|'([^'\\r\\n]{1,2048})')",RegexOption.IGNORE_CASE)
    private val altAttrRegex=Regex("\\balt\\s*=\\s*(?:\"([^\"\\r\\n]{0,1024})\"|'([^'\\r\\n]{0,1024})')",RegexOption.IGNORE_CASE)
    // Classify only; authorization remains with MessageLinkOpening and the original resource DTO.
    fun kind(reference: String): NativeMessageMediaKind? {
        if(reference.any { it.code<32 })return null
        val url=MessageLinkDestination.parseUri(reference)
        val isWindowsDrive=Regex("^[A-Za-z]:[/\\\\]").containsMatchIn(reference.trim())
        if(url==null&&!isWindowsDrive)return null
        if(url?.rawUserInfo!=null)return null
        if(MessageLinkDestination.resolve(reference).kind !in listOf("web","computerFile","attachment"))return null
        val rawPath=(url?.path ?: reference).substringBefore('#').substringBefore('?')
        val leaf=rawPath.substringAfterLast('/').substringAfterLast('\\')
        return when(leaf.substringAfterLast('.').lowercase()) {
            "mp4","m4v","mov","webm","mkv"->NativeMessageMediaKind.Video
            "mp3","m4a","wav","aac","flac","ogg"->NativeMessageMediaKind.Audio
            else->NativeMessageMediaKind.Image
        }
    }
    private fun extractHtmlImages(html: String): List<MarkdownImage> {
        if(!html.contains("<img",ignoreCase=true))return emptyList()
        return imgTagRegex.findAll(html).mapNotNull { match ->
            val attrs=match.groupValues[1]
            val srcMatch=srcAttrRegex.find(attrs) ?: return@mapNotNull null
            val src=(srcMatch.groupValues[1].ifEmpty { srcMatch.groupValues[2] }).trim()
            if(src.isEmpty())return@mapNotNull null
            val altMatch=altAttrRegex.find(attrs)
            val alt=altMatch?.let { it.groupValues[1].ifEmpty { it.groupValues[2] } }.orEmpty()
            MarkdownImage(src,alt).apply { if(alt.isNotEmpty())appendChild(MarkdownText(alt)) }
        }.toList()
    }
    fun images(node: Node): List<MarkdownImage> = buildList {
        fun visit(value: Node) {
            if(value is MarkdownImage) { add(value);return }
            if(value is HtmlInline) { addAll(extractHtmlImages(value.literal));return }
            if(value is HtmlBlock) { addAll(extractHtmlImages(value.literal));return }
            NativeMarkdown.children(value).forEach(::visit)
        }
        visit(node)
    }
}

@Composable internal fun NativeMessageMediaCards(node: Node,tag: String) {
    val fileOpen=LocalMarkdownLinkHandler.current
    val open: ((String,String)->Unit)=LocalMessageLinkOpen.current ?: fileOpen?.let { handler -> { reference: String,_: String -> handler(reference) } } ?: return
    val loading=LocalOpeningMessageAnchor.current
    val preload=LocalNativeMediaPreload.current
    val snapshots=LocalNativeMessageMediaSnapshots.current
    val media=remember(node) { NativeMessageMedia.images(node).mapNotNull { image->NativeMessageMedia.kind(image.destination)?.let { image to it } } }
    if(media.isEmpty())return
    Column(Modifier.fillMaxWidth(),verticalArrangement=Arrangement.spacedBy(8.dp)) {
        media.forEachIndexed { index,(image,kind)->
            val anchor="$tag-media-$index"
            val title=remember(image) { NativeMarkdown.inline(image,androidx.compose.ui.graphics.Color.Unspecified,imageLabel="",linkedImageLabel="").text }
            val thumbnail=snapshots?.images?.get(image.destination)?.takeIf { kind==NativeMessageMediaKind.Image }
            if(kind==NativeMessageMediaKind.Image && thumbnail==null && preload!=null &&
                MessageLinkDestination.resolve(image.destination).kind in listOf("attachment","computerFile")) {
                LaunchedEffect(image.destination,preload) { preload(image.destination) }
            }
            OutlinedCard(onClick={ open(image.destination,anchor) },enabled=loading==null,
                modifier=Modifier.fillMaxWidth().testTag("$anchor-${kind.name.lowercase()}")) {
                thumbnail?.let { bitmap ->
                    Image(bitmap.asImageBitmap(),title,Modifier.fillMaxWidth().heightIn(max=220.dp).clip(RoundedCornerShape(8.dp)).testTag("$anchor-thumbnail"),contentScale=ContentScale.Fit)
                }
                Row(Modifier.padding(12.dp),horizontalArrangement=Arrangement.spacedBy(12.dp)) {
                    if(kind==NativeMessageMediaKind.Video)Text("▶") else ProductIcon(kind.icon)
                    Text(title.ifEmpty { image.destination.substringBefore('?').substringAfterLast('/').substringAfterLast('\\').ifEmpty { productText("预览") } },Modifier.weight(1f))
                    if(loading==anchor)CircularProgressIndicator(Modifier.size(20.dp),strokeWidth=2.dp)
                }
            }
        }
    }
}
