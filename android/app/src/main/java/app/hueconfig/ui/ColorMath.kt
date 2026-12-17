package app.hueconfig.ui

import androidx.compose.ui.graphics.Color
import app.hueconfig.data.LightState
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.double
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonPrimitive
import kotlin.math.ln
import kotlin.math.max
import kotlin.math.min
import kotlin.math.pow
import kotlin.math.roundToInt

// Ported from hue_web/static/app.js (ctToRgb, xyToRgb, lightColor).

fun ctToRgb(ct: Int): Triple<Int, Int, Int> {
    // ct is in mireds (153=6500K cool, 500=2000K warm)
    val kelvin = 1e6 / ct
    val r: Double; val g: Double; val b: Double
    if (kelvin <= 6600) {
        r = 255.0
        g = 99.4708 * ln(kelvin / 100) - 161.1196
        b = if (kelvin <= 1900) 0.0
        else 138.5177 * ln(kelvin / 100 - 10) - 305.0448
    } else {
        r = 329.6987 * (kelvin / 100 - 60).pow(-0.1332)
        g = 288.1222 * (kelvin / 100 - 60).pow(-0.0755)
        b = 255.0
    }
    fun c(v: Double) = max(0.0, min(255.0, v)).roundToInt()
    return Triple(c(r), c(g), c(b))
}

fun xyToRgb(x: Double, y: Double, bri: Int = 254): Triple<Int, Int, Int> {
    val z = 1 - x - y
    val Y = bri / 254.0
    val X = (Y / y) * x
    val Z = (Y / y) * z
    var r = X * 1.6565 - Y * 0.3548 - Z * 0.2550
    var g = -X * 0.7072 + Y * 1.6554 + Z * 0.0361
    var b = X * 0.0518 - Y * 0.1213 + Z * 1.0114
    fun gam(v: Double) = if (v <= 0.0031308) 12.92 * v else 1.0521 * v.pow(1 / 2.4) - 0.0521
    r = gam(r); g = gam(g); b = gam(b)
    fun c(v: Double) = max(0.0, min(255.0, v * 255)).roundToInt()
    return Triple(c(r), c(g), c(b))
}

fun hslColor(h: Double, s: Double, l: Double): Color =
    Color.hsl(h.toFloat(), (s / 100).toFloat().coerceIn(0f, 1f), (l / 100).toFloat().coerceIn(0f, 1f))

val OffColor = Color(0xFF1A1A2E)

fun lightColor(st: LightState): Color {
    if (!st.on) return OffColor
    val bri = st.bri
    return when {
        st.colormode == "ct" && st.ct != null -> {
            val (r, g, b) = ctToRgb(st.ct)
            Color(r, g, b)
        }
        st.colormode == "hs" && st.hue != null -> {
            val h = st.hue / 65535.0 * 360
            val s = (st.sat ?: 0) / 254.0 * 100
            val l = bri / 254.0 * 50
            hslColor(h, s, l)
        }
        st.xy != null && st.xy.size >= 2 -> {
            val (r, g, b) = xyToRgb(st.xy[0], st.xy[1], bri)
            Color(r, g, b)
        }
        st.ct != null -> {
            val (r, g, b) = ctToRgb(st.ct)
            Color(r, g, b)
        }
        else -> Color.White
    }
}

// Same conversion for a scene lightstate (raw JsonObject as stored on the
// bridge). Missing fields fall back like the web version.
fun lightstateColor(st: JsonObject): Color {
    if (st["on"]?.jsonPrimitive?.boolean == false) return OffColor
    val bri = st["bri"]?.jsonPrimitive?.int ?: 254
    val ct = st["ct"]?.jsonPrimitive?.int
    val xy = st["xy"]?.let { el ->
        (el as? kotlinx.serialization.json.JsonArray)?.let { arr ->
            if (arr.size >= 2) arr[0].jsonPrimitive.double to arr[1].jsonPrimitive.double else null
        }
    }
    val hue = st["hue"]?.jsonPrimitive?.int
    return when {
        ct != null -> { val (r, g, b) = ctToRgb(ct); Color(r, g, b) }
        xy != null -> { val (r, g, b) = xyToRgb(xy.first, xy.second, bri); Color(r, g, b) }
        hue != null -> {
            val h = hue / 65535.0 * 360
            val s = (st["sat"]?.jsonPrimitive?.int ?: 0) / 254.0 * 100
            val l = bri / 254.0 * 50
            hslColor(h, s, l)
        }
        else -> Color.White
    }
}
