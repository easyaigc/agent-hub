package com.agenthub.android

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.*
import androidx.compose.ui.unit.dp

// App-owned vector geometry maps icon meanings without copying platform glyphs.
@Composable internal fun ProductIcon(name: String, modifier: Modifier = Modifier, color: Color = MaterialTheme.colorScheme.onSurface) {
    Canvas(modifier.size(20.dp)) {
        val u = size.width / 24f
        val stroke = Stroke(1.7f * u, cap = StrokeCap.Round)
        fun line(x: Float, y: Float, xx: Float, yy: Float) = drawLine(color, Offset(x*u,y*u), Offset(xx*u,yy*u), 1.7f*u, StrokeCap.Round)
        fun path(vararg points: Float) { val p = Path(); p.moveTo(points[0]*u, points[1]*u); for (i in 2 until points.size step 2) p.lineTo(points[i]*u,points[i+1]*u); drawPath(p,color,style=stroke) }
        when(name) {
            "sliders" -> {
                for((y,x) in listOf(6f to 8f,12f to 16f,18f to 10f)) {
                    line(3f,y,x-3f,y);line(x+3f,y,21f,y)
                    drawCircle(color,2.5f*u,Offset(x*u,y*u),style=stroke)
                }
            }
            "settings" -> {
                val gear=Path()
                for(i in 0 until 32) {
                    val angle=i*kotlin.math.PI/16;val radius=if(i%4 in 1..2)10f else 7.5f
                    val x=(12+radius*kotlin.math.cos(angle)).toFloat()*u;val y=(12+radius*kotlin.math.sin(angle)).toFloat()*u
                    if(i==0)gear.moveTo(x,y) else gear.lineTo(x,y)
                }
                gear.close();drawPath(gear,color,style=stroke);drawCircle(color,3f*u,Offset(12f*u,12f*u),style=stroke)
            }

            "doc" -> { path(5f,2f,14f,2f,19f,7f,19f,22f,5f,22f,5f,2f);path(14f,2f,14f,7f,19f,7f);line(8f,12f,16f,12f);line(8f,16f,16f,16f) }
            "camera" -> { path(2f,7f,7f,7f,9f,3f,15f,3f,17f,7f,22f,7f,22f,21f,2f,21f,2f,7f);drawCircle(color,5f*u,Offset(12f*u,14f*u),style=stroke) }
            "clipboard" -> { path(7f,4f,3f,4f,3f,22f,21f,22f,21f,4f,17f,4f);path(7f,2f,17f,2f,17f,7f,7f,7f,7f,2f);line(7f,12f,17f,12f);line(7f,17f,14f,17f) }
            "tray" -> { path(3f,13f,3f,21f,21f,21f,21f,13f,16f,13f,14f,17f,10f,17f,8f,13f,3f,13f);path(12f,2f,12f,11f);path(8f,7f,12f,11f,16f,7f) }
            "photo" -> { drawRoundRect(color,Offset(2f*u,3f*u),Size(20f*u,18f*u),androidx.compose.ui.geometry.CornerRadius(2f*u),style=stroke);drawCircle(color,2f*u,Offset(8f*u,8f*u),style=stroke);path(3f,19f,10f,12f,14f,16f,17f,13f,21f,17f) }
            "video" -> { drawRoundRect(color,Offset(2f*u,5f*u),Size(14f*u,14f*u),androidx.compose.ui.geometry.CornerRadius(2f*u),style=stroke);path(16f,10f,22f,7f,22f,17f,16f,14f,16f,10f) }
            "question" -> { drawRoundRect(color,Offset(2f*u,2f*u),Size(20f*u,16f*u),androidx.compose.ui.geometry.CornerRadius(3f*u),style=stroke); path(7f,18f,7f,22f,12f,18f); drawArc(color,190f,270f,false,Offset(9f*u,5f*u),Size(6f*u,6f*u),style=stroke); line(12f,10f,12f,12f); drawCircle(color,.8f*u,Offset(12f*u,15f*u)) }
            "shield" -> { path(12f,2f,3f,6f,4f,15f,7f,19f,12f,22f,17f,19f,20f,15f,21f,6f,12f,2f) }
            "privacy" -> path(8f,22f,4f,18f,2f,13f,4f,12f,7f,15f,7f,5f,9f,5f,9f,12f,9f,2f,11f,2f,11f,11f,11f,1f,13f,1f,13f,11f,13f,3f,15f,3f,15f,13f,17f,8f,19f,9f,18f,17f,15f,22f,8f,22f)
            "help-circle" -> { drawCircle(color,10f*u,Offset(12f*u,12f*u),style=stroke);drawArc(color,205f,280f,false,Offset(8f*u,5f*u),Size(8f*u,8f*u),style=stroke);line(12f,12f,12f,14f);drawCircle(color,.8f*u,Offset(12f*u,18f*u)) }
            "bolt" -> path(14f,2f,4f,14f,11f,14f,9f,22f,21f,9f,13f,9f,14f,2f)
            "lightbulb-fill" -> { val bulb=Path().apply { moveTo(12f*u,2f*u);cubicTo(3f*u,2f*u,3f*u,12f*u,8f*u,15f*u);lineTo(9f*u,17f*u);lineTo(15f*u,17f*u);lineTo(16f*u,15f*u);cubicTo(21f*u,12f*u,21f*u,2f*u,12f*u,2f*u);close() };drawPath(bulb,color);line(9f,20f,15f,20f);line(11f,22f,13f,22f) }
            "lightbulb" -> { drawArc(color,160f,220f,false,Offset(5f*u,2f*u),Size(14f*u,14f*u),style=stroke); path(5.5f,11f,9f,17f,15f,17f,18.5f,11f); line(9f,20f,15f,20f); line(11f,22f,13f,22f) }
            "tools" -> { for (point in listOf(Offset(5f,5f),Offset(19f,5f),Offset(5f,19f),Offset(19f,19f))) drawCircle(color,3f*u,point*u,style=stroke); line(8f,16f,16f,8f) }
            "command" -> { path(3f,5f,9f,12f,3f,19f); line(12f,19f,21f,19f) }
            "menu" -> { line(3f,7f,21f,7f); line(3f,12f,15f,12f); line(3f,17f,21f,17f) }
            "sidebar" -> { drawRoundRect(color,Offset(2f*u,4f*u),Size(20f*u,16f*u),androidx.compose.ui.geometry.CornerRadius(2f*u),style=stroke); line(9f,4f,9f,20f) }
            "plus" -> { line(5f,12f,19f,12f); line(12f,5f,12f,19f) }
            "close" -> { line(6f,6f,18f,18f); line(18f,6f,6f,18f) }
            "chevron" -> path(8f,5f,15f,12f,8f,19f)
            "picker" -> { path(7f,9f,12f,4f,17f,9f);path(7f,15f,12f,20f,17f,15f) }
            "down" -> path(6f,9f,12f,15f,18f,9f)
            "up" -> path(6f,15f,12f,9f,18f,15f)
            "check" -> path(4f,12f,9f,17f,20f,6f)
            "pin","unpin" -> {
                path(8f,3f,16f,3f,15f,10f,19f,14f,5f,14f,9f,10f,8f,3f);line(12f,14f,12f,22f)
                if(name=="unpin")line(3f,3f,21f,21f)
            }
            "storage-warning" -> {
                path(3f,12f,6f,3f,18f,3f,21f,12f);drawRoundRect(color,Offset(3f*u,12f*u),Size(18f*u,9f*u),androidx.compose.ui.geometry.CornerRadius(2f*u),style=stroke)
                line(7f,17f,10f,17f);drawCircle(color,4f*u,Offset(19f*u,6f*u),style=stroke)
                line(19f,4f,19f,6f);drawCircle(color,.6f*u,Offset(19f*u,8f*u))
            }
            "archive" -> { path(4f,7f,4f,21f,20f,21f,20f,7f);path(2f,3f,22f,3f,22f,7f,2f,7f,2f,3f);line(9f,12f,15f,12f) }
            "trash" -> { path(5f,6f,6f,22f,18f,22f,19f,6f);line(3f,6f,21f,6f);path(8f,6f,8f,2f,16f,2f,16f,6f);line(10f,10f,10f,18f);line(14f,10f,14f,18f) }
            "search" -> { drawCircle(color,7f*u,Offset(10f*u,10f*u),style=stroke); line(15f,15f,21f,21f) }
            "desktop" -> { drawRoundRect(color,Offset(2f*u,3f*u),Size(20f*u,14f*u),androidx.compose.ui.geometry.CornerRadius(2f*u),style=stroke); line(12f,17f,12f,21f); line(7f,21f,17f,21f) }
            "laptop" -> { drawRoundRect(color,Offset(4f*u,4f*u),Size(16f*u,13f*u),style=stroke); path(2f,20f,22f,20f) }
            "file-transfer" -> {line(7f,20f,7f,4f);path(3f,8f,7f,4f,11f,8f);line(17f,4f,17f,20f);path(13f,16f,17f,20f,21f,16f)}
            "file-upload" -> {path(5f,2f,14f,2f,19f,7f,19f,22f,5f,22f,5f,2f);path(14f,2f,14f,7f,19f,7f);line(12f,18f,12f,10f);path(9f,13f,12f,10f,15f,13f)}
            "folder" -> path(3f,19f,3f,6f,10f,6f,12f,9f,21f,9f,21f,19f,3f,19f)
            "new" -> { path(19f,13f,19f,21f,3f,21f,3f,5f,11f,5f); path(9f,15f,10f,10f,19f,1f,23f,5f,14f,14f,9f,15f) }
            "send" -> { line(12f,20f,12f,4f); path(5f,11f,12f,4f,19f,11f) }
            "stop" -> drawRect(color,Offset(6f*u,6f*u),Size(12f*u,12f*u))
            "resume" -> { val p = Path(); p.moveTo(7f*u,4f*u); p.lineTo(21f*u,12f*u); p.lineTo(7f*u,20f*u); p.close(); drawPath(p,color) }
            "keyboard" -> { drawRoundRect(color,Offset(2f*u,3f*u),Size(20f*u,13f*u),style=stroke); for(y in listOf(7f,10f)) for(x in listOf(6f,10f,14f,18f)) drawCircle(color,.6f*u,Offset(x*u,y*u)); line(7f,13f,17f,13f); path(8f,19f,12f,22f,16f,19f) }
            "mic" -> { drawRoundRect(color,Offset(9f*u,2f*u),Size(6f*u,13f*u),androidx.compose.ui.geometry.CornerRadius(3f*u),style=stroke); path(5f,11f,5f,14f,8f,18f,16f,18f,19f,14f,19f,11f); line(12f,18f,12f,22f) }
            "fork" -> { line(7f,20f,7f,5f); path(7f,14f,17f,9f,17f,4f); drawCircle(color,2f*u,Offset(7f*u,3f*u),style=stroke); drawCircle(color,2f*u,Offset(17f*u,2f*u),style=stroke); drawCircle(color,2f*u,Offset(7f*u,22f*u),style=stroke) }
            "pencil" -> { path(3f,17f,3f,22f,8f,21f,22f,7f,17f,2f,3f,17f);line(14f,5f,19f,10f) }
            "copy" -> { drawRoundRect(color,Offset(7f*u,7f*u),Size(13f*u,14f*u),style=stroke); path(15f,3f,3f,3f,3f,16f) }
            "share" -> { path(5f,10f,5f,21f,19f,21f,19f,10f); line(12f,15f,12f,2f); path(7f,7f,12f,2f,17f,7f) }
            "history" -> { drawArc(color,-90f,285f,false,Offset(3f*u,3f*u),Size(18f*u,18f*u),style=stroke);path(2f,10f,3f,15f,8f,14f);path(12f,6f,12f,12f,16f,14f) }
            "document" -> { path(5f,2f,14f,2f,19f,7f,19f,22f,5f,22f,5f,2f);path(14f,2f,14f,7f,19f,7f) }
            "image" -> { drawRoundRect(color,Offset(2f*u,4f*u),Size(20f*u,16f*u),style=stroke);drawCircle(color,2f*u,Offset(8f*u,9f*u),style=stroke);path(3f,19f,10f,12f,14f,16f,17f,13f,21f,17f) }
            "refresh" -> { drawArc(color,35f,285f,false,Offset(3f*u,3f*u),Size(18f*u,18f*u),style=stroke); path(20f,3f,20f,9f,14f,9f) }
            "conversation-sync" -> { drawArc(color,35f,130f,false,Offset(3f*u,3f*u),Size(18f*u,18f*u),style=stroke);drawArc(color,215f,130f,false,Offset(3f*u,3f*u),Size(18f*u,18f*u),style=stroke);path(20f,3f,20f,9f,15f,9f);path(4f,21f,4f,15f,9f,15f);line(12f,7f,12f,12f);drawCircle(color,.9f*u,Offset(12f*u,16f*u)) }
            "person" -> { drawCircle(color,4f*u,Offset(12f*u,6f*u),style=stroke); path(3f,22f,4f,17f,8f,13f,16f,13f,20f,17f,21f,22f) }
            else -> for (x in listOf(5f,12f,19f)) drawCircle(color,1.5f*u,Offset(x*u,12f*u))
        }
    }
}
@Composable internal fun IconAction(icon: String, label: String, tag: String, enabled: Boolean = true, onClick: () -> Unit) {
    val color = MaterialTheme.colorScheme.onSurface
    Box(Modifier.size(48.dp).testTag(tag).semantics { contentDescription = label; role = Role.Button }.clickable(enabled = enabled, onClick = onClick), contentAlignment = Alignment.Center) {
        ProductIcon(icon, color = if (enabled) color else color.copy(alpha = .3f))
    }
}
