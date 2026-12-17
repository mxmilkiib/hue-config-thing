package app.hueconfig.ui

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.Font
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import app.hueconfig.R

// Palette ported from hue_web/static/style.css.
val Bg = Color(0xFF0F1117)
val Surface = Color(0xFF1A1D27)
val Surface2 = Color(0xFF2A2F3D)
val Border = Color(0xFF2D3142)
val TextC = Color(0xFFE0E0E8)
val TextDim = Color(0xFF8B8FA3)
val TextDimmer = Color(0xFF5C6075)
val Accent = Color(0xFFA89ED9)
val AccentHover = Color(0xFF9688CF)
val AccentSoft = Color(0x1FA89ED9)
val Danger = Color(0xFFDC2626)
val Success = Color(0xFF22C55E)
val Warn = Color(0xFFF59E0B)

val PlexMono = FontFamily(
    Font(R.font.ibmplexmono_regular, FontWeight.Normal),
    Font(R.font.ibmplexmono_medium, FontWeight.Medium),
    Font(R.font.ibmplexmono_semibold, FontWeight.SemiBold),
    Font(R.font.ibmplexmono_bold, FontWeight.Bold),
)

private val Scheme = darkColorScheme(
    background = Bg,
    surface = Surface,
    surfaceVariant = Surface2,
    outline = Border,
    onBackground = TextC,
    onSurface = TextC,
    onSurfaceVariant = TextDim,
    primary = Accent,
    onPrimary = Bg,
    error = Danger,
)

private fun plex(t: androidx.compose.ui.text.TextStyle) = t.copy(fontFamily = PlexMono)
private val base = Typography()
private val Typo = Typography(
    displayLarge = plex(base.displayLarge), displayMedium = plex(base.displayMedium),
    displaySmall = plex(base.displaySmall), headlineLarge = plex(base.headlineLarge),
    headlineMedium = plex(base.headlineMedium), headlineSmall = plex(base.headlineSmall),
    titleLarge = plex(base.titleLarge), titleMedium = plex(base.titleMedium),
    titleSmall = plex(base.titleSmall), bodyLarge = plex(base.bodyLarge),
    bodyMedium = plex(base.bodyMedium), bodySmall = plex(base.bodySmall),
    labelLarge = plex(base.labelLarge), labelMedium = plex(base.labelMedium),
    labelSmall = plex(base.labelSmall),
)

@Composable
fun HueTheme(content: @Composable () -> Unit) {
    MaterialTheme(
        colorScheme = Scheme,
        typography = Typo,
        content = content,
    )
}
