package app.hueconfig.data

import android.content.Context
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonPrimitive
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import kotlin.math.roundToInt

// Remote (physical switch) support, ported from hue_web/static/app.js.
// Remotes are ZLLSwitch/ZGPSwitch/CLIPSwitch sensors. Each button event is a
// buttonevent code (button*1000 + event type) matched against the conditions
// of bridge rules. Button configs made by this app are persisted locally so
// created rules/counter sensors can be cleaned up on reconfigure; configs
// from other sources are derived from live rules.

val REMOTE_TYPES = setOf("ZLLSwitch", "ZGPSwitch", "CLIPSwitch")
const val SHORT_RELEASE = 2

val BUTTON_NAMES = mapOf(1 to "On/Off", 2 to "Dim Up", 3 to "Dim Down", 4 to "Hue/Color")
val EVENT_NAMES = mapOf(
    0 to "press down", 1 to "hold repeat", 2 to "press (release)",
    3 to "release after hold", 4 to "hold",
)

fun evCodeFor(btn: Int, type: Int) = btn * 1000 + type
fun evTypeOf(code: Int) = code % 10
fun isRemoteSensor(s: HueSensor) = s.type in REMOTE_TYPES
fun remotesOf(sensors: Map<String, HueSensor>) = sensors.filter { isRemoteSensor(it.value) }

// ── JSON accessors ───────────────────────────────────────────
fun JsonObject.str(k: String) = this[k]?.jsonPrimitive?.contentOrNull
fun JsonObject.int(k: String) = this[k]?.jsonPrimitive?.intOrNull
fun JsonObject.bool(k: String) = this[k]?.jsonPrimitive?.booleanOrNull
fun JsonObject.obj(k: String) = this[k] as? JsonObject
fun JsonObject.arr(k: String) = (this[k] as? JsonArray)?.mapNotNull { it as? JsonObject } ?: emptyList()

// Event codes emitted by a button input (capabilities.inputs[i].events).
// Falls back to short_release, like the web app.
fun emittedCodes(input: JsonObject?, btnNum: Int): List<Int> {
    val codes = input?.arr("events")?.mapNotNull { it.int("buttonevent") } ?: emptyList()
    val release = evCodeFor(btnNum, SHORT_RELEASE)
    return codes.ifEmpty { listOf(release) }.sortedBy { it != release }
}

// ── Rules ────────────────────────────────────────────────────
fun remoteRules(sensorId: String, rules: Map<String, JsonObject>): Map<String, JsonObject> =
    rules.filterValues { r ->
        r.arr("conditions").any { it.str("address")?.contains("/sensors/$sensorId/") == true }
    }

fun eventRules(sensorId: String, eventCode: Int, rules: Map<String, JsonObject>): Map<String, JsonObject> =
    remoteRules(sensorId, rules).filterValues { r ->
        r.arr("conditions").any {
            it.str("address")?.contains("/buttonevent") == true && it.str("value") == eventCode.toString()
        }
    }

// Port of detectButtonBehavior: classifies the rules bound to one button
// event as cycle (counter-based), toggle, single-scene, or other.
sealed interface ButtonBehavior {
    data class Cycle(val sceneIds: List<String>, val groupId: String?, val counterSensorId: String?) : ButtonBehavior
    data class Toggle(val groupIds: List<String>) : ButtonBehavior
    data class Scene(val sceneId: String, val groupId: String?) : ButtonBehavior
    data class Other(val ruleCount: Int) : ButtonBehavior
}

private val RE_SENSOR = Regex("sensors/(\\d+)")
private val RE_GROUP = Regex("groups/(\\d+)")
private val RE_LIGHT = Regex("lights/(\\d+)")

fun detectButtonBehavior(evRules: Collection<JsonObject>): ButtonBehavior? {
    if (evRules.isEmpty()) return null

    val statusCond = { c: JsonObject ->
        c.str("operator") == "eq" && c.str("address")?.contains("/state/status") == true
    }
    val cycleRules = evRules.filter { r -> r.arr("conditions").any(statusCond) }
        .sortedBy { it.arr("conditions").first(statusCond).int("value") }
    if (cycleRules.size >= 2) {
        val sceneIds = mutableListOf<String>()
        var groupId: String? = null
        var counterSensorId: String? = null
        for (r in cycleRules) {
            r.arr("conditions").firstOrNull(statusCond)?.str("address")
                ?.let { RE_SENSOR.find(it)?.let { m -> counterSensorId = m.groupValues[1] } }
            val sa = r.arr("actions").firstOrNull { it.obj("body")?.str("scene") != null }
            if (sa != null) {
                val sid = sa.obj("body")!!.str("scene")!!
                if (sid !in sceneIds) sceneIds.add(sid)
                sa.str("address")?.let { RE_GROUP.find(it)?.let { m -> groupId = m.groupValues[1] } }
            }
        }
        if (sceneIds.size >= 2) return ButtonBehavior.Cycle(sceneIds, groupId, counterSensorId)
    }

    val sceneActions = evRules.mapNotNull { r ->
        r.arr("actions").firstOrNull { it.obj("body")?.str("scene") != null }
    }

    val toggleActions = evRules.filter { r ->
        r.arr("actions").any { it.obj("body")?.get("on") != null && it.obj("body")?.str("scene") == null }
    }
    if (toggleActions.size >= 2) {
        val groupIds = linkedSetOf<String>()
        for (r in toggleActions) {
            val ga = r.arr("actions").firstOrNull { it.obj("body")?.get("on") != null }
            ga?.str("address")?.let { RE_GROUP.find(it)?.let { m -> groupIds.add(m.groupValues[1]) } }
        }
        if (groupIds.isNotEmpty()) return ButtonBehavior.Toggle(groupIds.toList())
    }

    if (sceneActions.size == 1) {
        val a = sceneActions[0]
        return ButtonBehavior.Scene(
            a.obj("body")!!.str("scene")!!,
            a.str("address")?.let { RE_GROUP.find(it)?.groupValues?.get(1) },
        )
    }
    return ButtonBehavior.Other(evRules.size)
}

// Port of describeAction: one-line summary of a rule action.
fun describeAction(
    a: JsonObject,
    groups: Map<String, HueGroup>,
    lights: Map<String, HueLight>,
    sensors: Map<String, HueSensor>,
    scenes: Map<String, HueScene>,
): String {
    val addr = a.str("address") ?: return "${a.str("method")} ${a["body"]}"
    val body = a.obj("body") ?: JsonObject(emptyMap())
    if ("/groups/" in addr && "/action" in addr) {
        val gid = RE_GROUP.find(addr)?.groupValues?.get(1)
        val gname = groups[gid]?.name ?: gid
        body.str("scene")?.let { return "Group $gname: scene \"${scenes[it]?.name ?: it}\"" }
        val parts = mutableListOf<String>()
        body.bool("on")?.let { parts.add(if (it) "on" else "off") }
        body.int("bri")?.let { parts.add("bri=$it") }
        body.int("bri_inc")?.let { parts.add("bri${if (it > 0) "+" else ""}$it") }
        body.int("ct")?.let { parts.add("ct=$it") }
        (body["xy"] as? JsonArray)?.let { xy ->
            parts.add("xy=[${xy.mapNotNull { it.jsonPrimitive.doubleOrNull }.joinToString(",") { "%.3f".format(it) }}]")
        }
        body.int("hue")?.let { parts.add("hue=$it") }
        body.int("sat")?.let { parts.add("sat=$it") }
        body.int("transitiontime")?.let { parts.add("tt=$it") }
        return "Group $gname: ${parts.joinToString(", ")}"
    }
    if ("/lights/" in addr && "/state" in addr) {
        val lid = RE_LIGHT.find(addr)?.groupValues?.get(1)
        return "Light ${lights[lid]?.name ?: lid}: $body"
    }
    if ("/sensors/" in addr && "/state" in addr) {
        val sid = RE_SENSOR.find(addr)?.groupValues?.get(1)
        return "Sensor ${sensors[sid]?.name ?: sid}: $body"
    }
    return "${a.str("method")} $addr $body"
}

// Port of the rule-list condition summariser in renderRemote.
fun describeCondition(c: JsonObject): String {
    val addr = c.str("address") ?: return "?"
    val op = c.str("operator")
    val v = c.str("value")
    return when {
        "/buttonevent" in addr -> "button=$v"
        "/status" in addr -> "sensor ${RE_SENSOR.find(addr)?.groupValues?.get(1) ?: "?"} status $v"
        op == "dx" -> "$addr changed"
        op == "ddx" -> "$addr delayed $v"
        else -> "$addr $op ${v ?: ""}"
    }
}

// ── Last used ────────────────────────────────────────────────
data class LastUsed(val rel: String, val desc: String)

private fun parseHueTime(iso: String): Long? = try {
    SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss", Locale.US)
        .apply { timeZone = TimeZone.getTimeZone("UTC") }
        .parse(iso)?.time
} catch (_: Exception) { null }

fun relTime(iso: String): String {
    val t = parseHueTime(iso) ?: return ""
    val s = maxOf(0.0, (System.currentTimeMillis() - t) / 1000.0)
    return when {
        s < 90 -> "${s.roundToInt()}s ago"
        s / 60 < 90 -> "${(s / 60).roundToInt()}m ago"
        s / 3600 < 36 -> "${(s / 3600).roundToInt()}h ago"
        s / 86400 < 60 -> "${(s / 86400).roundToInt()}d ago"
        else -> SimpleDateFormat("yyyy-MM-dd", Locale.getDefault()).format(Date(t))
    }
}

fun lastUsed(s: HueSensor): LastUsed? {
    val iso = s.state.str("lastupdated")?.takeIf { it != "none" } ?: return null
    val ev = s.state.int("buttonevent")
    val desc = if (ev != null)
        "${BUTTON_NAMES[ev / 1000] ?: "Button ${ev / 1000}"} ${EVENT_NAMES[ev % 1000] ?: "event ${ev % 1000}"}"
    else ""
    return LastUsed(relTime(iso), desc)
}

// ── Button configs ───────────────────────────────────────────
// Mirrors the web app's localStorage `btn_cfg_<sid>_<btn>[_ev<code>]` scheme.
@Serializable
data class ButtonConfig(
    val mode: String,
    val eventCode: Int,
    val ruleIds: List<String> = emptyList(),
    val groupId: String? = null,
    val sceneId: String? = null,
    val sceneIds: List<String> = emptyList(),
    val counterSensorId: String? = null,
    val derived: Boolean = false,
)

class ButtonConfigStore(context: Context) {
    private val prefs = context.getSharedPreferences("hue_btncfg", Context.MODE_PRIVATE)
    private val json = Json { ignoreUnknownKeys = true }

    private fun key(sensorId: String, btnNum: Int, eventCode: Int?) =
        "btn_cfg_${sensorId}_${btnNum}${eventCode?.let { "_ev$it" } ?: ""}"

    // Stored configs win; caller falls back to deriveButtonConfig on null.
    fun get(sensorId: String, btnNum: Int, eventCode: Int): ButtonConfig? {
        prefs.getString(key(sensorId, btnNum, eventCode), null)?.let { return decode(it) }
        if (eventCode == evCodeFor(btnNum, SHORT_RELEASE))
            prefs.getString(key(sensorId, btnNum, null), null)?.let { return decode(it) }
        return null
    }

    fun save(sensorId: String, btnNum: Int, eventCode: Int?, cfg: ButtonConfig) =
        prefs.edit().putString(key(sensorId, btnNum, eventCode), json.encodeToString(ButtonConfig.serializer(), cfg)).apply()

    fun remove(sensorId: String, btnNum: Int, eventCode: Int?) =
        prefs.edit().remove(key(sensorId, btnNum, eventCode)).apply()

    private fun decode(raw: String): ButtonConfig? = try {
        json.decodeFromString(ButtonConfig.serializer(), raw)
    } catch (_: Exception) { null }

    // Port of reconcileButtonConfigs: prune stored configs whose bridge
    // resources no longer exist or target another event. Runs after each state load.
    fun reconcile(rules: Map<String, JsonObject>, sensors: Map<String, HueSensor>) {
        val e = prefs.edit()
        var changed = false
        for ((k, v) in prefs.all) {
            if (!k.startsWith("btn_cfg_")) continue
            val orig = decode(v as? String ?: "")
            if (orig == null) { e.remove(k); changed = true; continue }
            // Web moves keep rule IDs and counters but change the button event.
            val sensorId = k.removePrefix("btn_cfg_").substringBefore('_')
            if (orig.ruleIds.mapNotNull(rules::get).any { rule ->
                    rule.arr("conditions").none {
                        it.str("address") == "/sensors/$sensorId/state/buttonevent" && it.int("value") == orig.eventCode
                    }
                }) {
                e.remove(k)
                changed = true
                continue
            }
            var cfg = orig.copy(ruleIds = orig.ruleIds.filter { rules.containsKey(it) })
            if (cfg.counterSensorId != null && !sensors.containsKey(cfg.counterSensorId))
                cfg = cfg.copy(counterSensorId = null)
            if (cfg == orig) continue
            changed = true
            if (cfg.ruleIds.isNotEmpty() || cfg.counterSensorId != null)
                e.putString(k, json.encodeToString(ButtonConfig.serializer(), cfg))
            else e.remove(k)
        }
        if (changed) e.apply()
    }
}

// Port of deriveButtonConfig: rebuilds a config from live bridge rules so
// foreign/restored setups still display and can be managed or cleared.
fun deriveButtonConfig(
    sensorId: String, eventCode: Int, rules: Map<String, JsonObject>,
): ButtonConfig? {
    val evRules = eventRules(sensorId, eventCode, rules)
    if (evRules.isEmpty()) return null
    return when (val b = detectButtonBehavior(evRules.values)) {
        is ButtonBehavior.Scene ->
            ButtonConfig("scene", eventCode, evRules.keys.toList(), groupId = b.groupId, sceneId = b.sceneId, derived = true)
        is ButtonBehavior.Cycle ->
            ButtonConfig("cycle", eventCode, evRules.keys.toList(), groupId = b.groupId, sceneIds = b.sceneIds, counterSensorId = b.counterSensorId, derived = true)
        is ButtonBehavior.Toggle ->
            ButtonConfig("toggle", eventCode, evRules.keys.toList(), groupId = b.groupIds.firstOrNull(), derived = true)
        else -> null
    }
}

// ── Bridge helpers ───────────────────────────────────────────
private const val HUE_V1_NAME_LIMIT = 32

// Port of bridgeGeneratedName: label trimmed to fit the 32-byte v1 name cap,
// "Switch " prefix dropped, slashes stripped, suffix always kept.
fun bridgeGeneratedName(label: String, suffix: String): String {
    val tail = " $suffix"
    val clean = label.replace(Regex("^Switch\\s+", RegexOption.IGNORE_CASE), "").replace("/", " ")
    val sb = StringBuilder()
    for (ch in clean) {
        if ((sb.toString() + ch + tail).toByteArray(Charsets.UTF_8).size > HUE_V1_NAME_LIMIT) break
        sb.append(ch)
    }
    return sb.toString().trimEnd() + tail
}

// Port of bridgePostId: v1 create responses are [{success:{id:"N"}}] or a
// bare {success:{id:"N"}}.
fun bridgePostId(resp: JsonElement): String? = when (resp) {
    is JsonObject -> resp.obj("success")?.str("id")
    is JsonArray -> (resp.firstOrNull() as? JsonObject)?.obj("success")?.str("id")
    else -> null
}
