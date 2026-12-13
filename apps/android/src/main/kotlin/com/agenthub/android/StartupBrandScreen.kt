package com.agenthub.android

import android.content.Context
import android.database.ContentObserver
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner

internal object StartupMotionPolicy {
    fun isSystemReducedMotion(context: Context): Boolean {
        val scale = runCatching {
            Settings.Global.getFloat(context.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f)
        }.getOrDefault(1f)
        return scale == 0f
    }

    fun shouldAnimate(reduceMotion: Boolean, lifecycleActive: Boolean): Boolean =
        !reduceMotion && lifecycleActive
}

/**
 * Branded launch and local-data recovery screen aligned with iOS AppStartupBrandView:
 * - 80dp rounded brand mark with subtle blue/cyan radial glow
 * - Honors system reduced-motion setting (disables breathing and decorative spinner)
 * - Pauses breathing animation when backgrounded and resumes cleanly on foreground return
 */
@Composable
internal fun AppStartupBrandScreen(
    reduceMotionOverride: Boolean? = null,
    onMotionStateChange: ((reduceMotion: Boolean, active: Boolean, animates: Boolean) -> Unit)? = null,
) {
    val context = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current
    val colors = MaterialTheme.colorScheme
    val dark = colors.background == Color.Black

    var systemReduceMotion by remember(context) {
        mutableStateOf(StartupMotionPolicy.isSystemReducedMotion(context))
    }
    DisposableEffect(context) {
        val uri = Settings.Global.getUriFor(Settings.Global.ANIMATOR_DURATION_SCALE)
        val observer = object : ContentObserver(Handler(Looper.getMainLooper())) {
            override fun onChange(selfChange: Boolean) {
                systemReduceMotion = StartupMotionPolicy.isSystemReducedMotion(context)
            }
        }
        runCatching {
            context.contentResolver.registerContentObserver(uri, false, observer)
        }
        onDispose {
            runCatching { context.contentResolver.unregisterContentObserver(observer) }
        }
    }

    var lifecycleActive by remember(lifecycleOwner) {
        mutableStateOf(lifecycleOwner.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED))
    }
    DisposableEffect(lifecycleOwner) {
        val observer = LifecycleEventObserver { _, event ->
            when (event) {
                Lifecycle.Event.ON_RESUME -> lifecycleActive = true
                Lifecycle.Event.ON_PAUSE, Lifecycle.Event.ON_STOP -> lifecycleActive = false
                else -> Unit
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }

    val reduceMotion = reduceMotionOverride ?: systemReduceMotion
    val animates = StartupMotionPolicy.shouldAnimate(reduceMotion, lifecycleActive)

    LaunchedEffect(reduceMotion, lifecycleActive, animates) {
        onMotionStateChange?.invoke(reduceMotion, lifecycleActive, animates)
    }

    val breath = remember { Animatable(0f) }
    LaunchedEffect(animates) {
        breath.snapTo(0f)
        if (animates) {
            breath.animateTo(
                targetValue = 1f,
                animationSpec = infiniteRepeatable(
                    animation = tween(durationMillis = 2200, easing = FastOutSlowInEasing),
                    repeatMode = RepeatMode.Reverse,
                ),
            )
        }
    }

    val blue = Color(0xFF058AFA)
    val cyan = Color(0xFF00C9E8)
    val logoScale = 1f + 0.025f * breath.value
    val glowScale = 0.94f + 0.14f * breath.value
    val glowAlpha = 0.65f + 0.35f * breath.value

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(colors.background)
            .windowInsetsPadding(WindowInsets.safeDrawing)
            .testTag("app-startup-loading"),
    ) {
        Column(
            modifier = Modifier
                .align(Alignment.Center)
                .offset(y = (-32).dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(18.dp),
        ) {
            Box(contentAlignment = Alignment.Center) {
                Box(
                    modifier = Modifier
                        .size(168.dp)
                        .graphicsLayer {
                            scaleX = glowScale
                            scaleY = glowScale
                            alpha = glowAlpha
                        }
                        .clip(CircleShape)
                        .background(
                            Brush.radialGradient(
                                colors = listOf(
                                    cyan.copy(alpha = 0.09f),
                                    blue.copy(alpha = 0.04f),
                                    Color.Transparent,
                                ),
                            ),
                        )
                        .clearAndSetSemantics {},
                )
                Image(
                    painter = painterResource(id = R.drawable.agent_hub_icon),
                    contentDescription = null,
                    contentScale = ContentScale.Crop,
                    modifier = Modifier
                        .size(80.dp)
                        .graphicsLayer {
                            scaleX = logoScale
                            scaleY = logoScale
                        }
                        .shadow(
                            elevation = 8.dp,
                            shape = RoundedCornerShape(18.dp),
                            ambientColor = blue.copy(alpha = if (dark) 0.16f else 0.10f),
                            spotColor = blue.copy(alpha = if (dark) 0.16f else 0.10f),
                        )
                        .clip(RoundedCornerShape(18.dp))
                        .testTag("startup-brand-logo")
                        .clearAndSetSemantics {},
                )
            }
            Text(
                text = "Agent Hub",
                fontSize = 17.sp,
                fontWeight = FontWeight.Medium,
                color = colors.onBackground,
                modifier = Modifier
                    .semantics { heading() }
                    .testTag("startup-brand-title"),
            )
        }

        Row(
            modifier = Modifier
                .align(Alignment.BottomCenter)
                .padding(horizontal = 24.dp)
                .padding(bottom = 48.dp)
                .semantics(mergeDescendants = true) {}
                .testTag("startup-recovery-status"),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            if (!reduceMotion) {
                CircularProgressIndicator(
                    modifier = Modifier
                        .size(16.dp)
                        .testTag("startup-progress-spinner"),
                    strokeWidth = 2.dp,
                    color = colors.onSurfaceVariant,
                )
            }
            Text(
                text = productText("正在恢复本地数据…"),
                fontSize = 13.sp,
                color = colors.onSurfaceVariant,
                modifier = Modifier.testTag("startup-status-text"),
            )
        }
    }
}
