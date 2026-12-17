package app.hueconfig

import android.app.Application
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import app.hueconfig.data.BUTTON_NAMES
import app.hueconfig.data.BridgeSnapshot
import app.hueconfig.data.ButtonConfig
import app.hueconfig.data.ButtonConfigStore
import app.hueconfig.data.EVENT_NAMES
import app.hueconfig.data.HueClient
import app.hueconfig.data.HueConfig
import app.hueconfig.data.HueGroup
import app.hueconfig.data.HueLight
import app.hueconfig.data.HueScene
import app.hueconfig.data.HueSensor
import app.hueconfig.data.LightState
import app.hueconfig.data.SHORT_RELEASE
import app.hueconfig.data.SnapshotCache
import app.hueconfig.data.bridgeGeneratedName
import app.hueconfig.data.bridgePostId
import app.hueconfig.data.deriveButtonConfig
import app.hueconfig.data.evCodeFor
import app.hueconfig.data.evTypeOf
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject
import java.io.IOException
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

// Palette scenes ported from app.js (client-side scenes, applied as xy per light).
data class Palette(val id: String, val name: String, val colors: List<List<Double>>)

val PALETTE_SCENES = listOf(
    Palette("_pal_sunset", "Sunset", listOf(listOf(0.65,0.32),listOf(0.58,0.30),listOf(0.52,0.38),listOf(0.48,0.42),listOf(0.55,0.35))),
    Palette("_pal_redpurple", "Red Purple", listOf(listOf(0.68,0.28),listOf(0.60,0.28),listOf(0.50,0.25),listOf(0.40,0.20),listOf(0.65,0.30))),
    Palette("_pal_ocean", "Ocean", listOf(listOf(0.15,0.20),listOf(0.18,0.30),listOf(0.20,0.40),listOf(0.25,0.45),listOf(0.16,0.25))),
    Palette("_pal_forest", "Forest", listOf(listOf(0.20,0.45),listOf(0.25,0.50),listOf(0.30,0.55),listOf(0.35,0.50),listOf(0.22,0.40))),
    Palette("_pal_fire", "Fire", listOf(listOf(0.70,0.30),listOf(0.65,0.35),listOf(0.58,0.40),listOf(0.55,0.42),listOf(0.68,0.32))),
    Palette("_pal_lavender", "Lavender", listOf(listOf(0.30,0.20),listOf(0.32,0.25),listOf(0.35,0.30),listOf(0.28,0.18),listOf(0.33,0.28))),
    Palette("_pal_gold", "Gold", listOf(listOf(0.50,0.45),listOf(0.48,0.42),listOf(0.52,0.48),listOf(0.46,0.40),listOf(0.50,0.44))),
    Palette("_pal_rose", "Rose", listOf(listOf(0.50,0.35),listOf(0.48,0.32),listOf(0.52,0.38),listOf(0.46,0.30),listOf(0.50,0.36))),
    Palette("_pal_cyan", "Cyan", listOf(listOf(0.15,0.30),listOf(0.18,0.35),listOf(0.20,0.40),listOf(0.16,0.28),listOf(0.17,0.33))),
    Palette("_pal_warmwhite", "Warm White", listOf(listOf(0.45,0.40),listOf(0.44,0.40),listOf(0.46,0.41),listOf(0.45,0.39),listOf(0.44,0.41))),
    Palette("_pal_coolwhite", "Cool White", listOf(listOf(0.32,0.33),listOf(0.31,0.32),listOf(0.33,0.34),listOf(0.32,0.32),listOf(0.31,0.33))),
    Palette("_pal_rainbow", "Rainbow", listOf(listOf(0.68,0.30),listOf(0.50,0.45),listOf(0.20,0.45),listOf(0.15,0.30),listOf(0.30,0.20))),
)

val BUILTIN_SCENES = setOf("Relax", "Read", "Concentrate", "Energize", "Bright", "Dimmed", "Nightlight")

// Shared with the web UI: appdata identifies the original, not a name match.
private const val ROOM_COPY_VERSION = 73
private fun HueScene.rootId(id: String): String =
    if (appdata?.get("version")?.jsonPrimitive?.intOrNull == ROOM_COPY_VERSION)
        appdata["data"]?.jsonPrimitive?.contentOrNull ?: id
    else id

fun HueScene.family(id: String) = if (name in BUILTIN_SCENES) "builtin:$name" else rootId(id)

// One entry per scene card: either a generated palette or a bridge scene.
sealed interface SceneEntry {
    val id: String
    data class Pal(val palette: Palette) : SceneEntry { override val id get() = palette.id }
    data class Bridge(
        override val id: String, val scene: HueScene, val kind: String,
        val rooms: List<String>, val defaultRoom: String?,
    ) : SceneEntry
}

// One extractable color per scene lightstate for the fallback apply.
data class SceneColor(val bri: Int, val xy: List<Double>?, val ct: Int?, val hue: Int?, val sat: Int?)

data class UiState(
    val configured: Boolean = false,
    val showSetup: Boolean = false,
    val view: String = "rooms",
    val loading: Boolean = false,
    val error: String? = null,
    val lights: Map<String, HueLight> = emptyMap(),
    val groups: Map<String, HueGroup> = emptyMap(),
    val scenes: Map<String, HueScene> = emptyMap(),
    val sensors: Map<String, HueSensor> = emptyMap(),
    val rules: Map<String, JsonObject> = emptyMap(),
    val selectedRoom: String? = null,
    val sceneRooms: Map<String, String> = emptyMap(),
    val selectedScenes: Map<String, String> = emptyMap(),
    val lastRefresh: String = "",
    val lightstatesLoaded: Boolean = false,
)

class HueViewModel(app: Application) : AndroidViewModel(app) {
    val config = HueConfig(app)
    private var client = HueClient(config)
    private val json = Json { ignoreUnknownKeys = true }

    private val roomPrefs get() = getApplication<Application>().getSharedPreferences("scene_rooms_${config.bridgeIp}", 0)
    private fun roomDefaults() = roomPrefs.all.mapNotNull { (key, value) ->
        (value as? String)?.let { key to it }
    }.toMap()
    private val _ui = MutableStateFlow(UiState(
        configured = config.isComplete, showSetup = !config.isComplete, sceneRooms = roomDefaults(),
    ))
    val ui: StateFlow<UiState> = _ui

    private val cache = SnapshotCache(app)
    private val cfgStore = ButtonConfigStore(app)
    private var loadJob: Job? = null
    private var eventsStarted = false

    init {
        // Paint the last snapshot instantly; refresh() overlays fresh data.
        cache.load()?.let { snap ->
            set {
                copy(
                    lights = snap.lights, groups = snap.groups, scenes = snap.scenes,
                    sensors = snap.sensors, rules = snap.rules, lightstatesLoaded = true,
                    selectedRoom = snap.groups.entries.firstOrNull { it.value.type != "Entertainment" }?.key,
                )
            }
        }
        if (config.isComplete) refresh()
    }

    private fun set(block: UiState.() -> UiState) { _ui.value = _ui.value.block() }

    fun openSetup() = set { copy(showSetup = true) }

    fun saveConfig() {
        client = HueClient(config)
        set { copy(configured = true, showSetup = false, sceneRooms = roomDefaults()) }
        refresh()
    }

    // ── Loading ────────────────────────────────────────────────
    fun refresh() {
        loadJob?.cancel()
        loadJob = viewModelScope.launch {
            set { copy(loading = true, error = null) }
            try {
                val snap = client.snapshot()
                set {
                    val sel = if (selectedRoom != null && snap.groups[selectedRoom]?.type != "Entertainment")
                        selectedRoom else snap.groups.entries.firstOrNull { it.value.type != "Entertainment" }?.key
                    // Fresh snapshots omit lightstates - keep the cached ones
                    // per scene so colour strips don't blank out on refresh.
                    val merged = snap.scenes.mapValues { (sid, sc) ->
                        val old = scenes[sid]
                        if (sc.lightstates.isEmpty() && old != null) sc.copy(lightstates = old.lightstates) else sc
                    }
                    copy(
                        loading = false, lights = snap.lights, groups = snap.groups,
                        scenes = merged, sensors = snap.sensors, rules = snap.rules,
                        selectedRoom = sel,
                        lastRefresh = SimpleDateFormat("HH:mm:ss", Locale.getDefault()).format(Date()),
                    )
                }
                cfgStore.reconcile(snap.rules, snap.sensors)
                startEvents()
                // Progressive scene lightstates, like the web app.
                launch {
                    try {
                        val ls = client.sceneLightstates(_ui.value.scenes.keys.toList())
                        set {
                            val scenes = scenes.toMutableMap()
                            for ((sid, map) in ls) scenes[sid]?.let { scenes[sid] = it.copy(lightstates = map) }
                            copy(scenes = scenes, lightstatesLoaded = true)
                        }
                        val cur = _ui.value
                        cache.save(BridgeSnapshot(
                            lights = cur.lights, groups = cur.groups,
                            scenes = cur.scenes, sensors = cur.sensors, rules = cur.rules,
                        ))
                    } catch (_: Exception) { }
                }
            } catch (e: Exception) {
                set { copy(loading = false, error = e.message ?: "load failed") }
            }
        }
    }

    // ── v2 eventstream ─────────────────────────────────────────
    private fun startEvents() {
        if (eventsStarted) return
        eventsStarted = true
        viewModelScope.launch {
            while (isActive) {
                try {
                    client.events().collect { (it as? JsonObject)?.let(::applyEvent) }
                } catch (_: Exception) { }
                delay(2000)
            }
        }
    }

    private fun applyEvent(ev: JsonObject) {
        val type = ev["type"]?.jsonPrimitive?.contentOrNull
        if (type == "add" || type == "delete") { refresh(); return }
        val data = ev["data"] as? JsonArray ?: return
        for (d in data) {
            val item = d.jsonObject
            val v1 = item["id_v1"]?.jsonPrimitive?.contentOrNull ?: continue
            val parts = v1.removePrefix("/").split("/")
            if (parts.size != 2) continue
            val (rtype, id) = parts
            if (item["type"]?.jsonPrimitive?.contentOrNull == "light" && rtype == "lights") {
                val st = _ui.value.lights[id]?.state ?: continue
                val on = item["on"]?.jsonObject?.get("on")?.jsonPrimitive?.booleanOrNull
                val bri = item["dimming"]?.jsonObject?.get("brightness")?.jsonPrimitive?.doubleOrNull
                val xy = item["color"]?.jsonObject?.get("xy")?.jsonObject?.let {
                    val x = it["x"]?.jsonPrimitive?.doubleOrNull
                    val y = it["y"]?.jsonPrimitive?.doubleOrNull
                    if (x != null && y != null) listOf(x, y) else null
                }
                val mirek = item["color_temperature"]?.jsonObject?.get("mirek")?.jsonPrimitive?.intOrNull
                set {
                    val lights = lights.toMutableMap()
                    lights[id]?.let { l ->
                        var ns = l.state
                        if (on != null) ns = ns.copy(on = on)
                        if (bri != null) ns = ns.copy(bri = (bri / 100 * 254).toInt())
                        if (xy != null) ns = ns.copy(xy = xy, colormode = "xy")
                        if (mirek != null) ns = ns.copy(ct = mirek, colormode = "ct")
                        lights[id] = l.copy(state = ns)
                    }
                    copy(lights = lights)
                }
            }
        }
    }

    // ── Light actions ──────────────────────────────────────────
    fun toggleLight(id: String) = viewModelScope.launch {
        val cur = _ui.value.lights[id]?.state?.on ?: return@launch
        updateLight(id) { it.copy(on = !cur) }
        runCatching { client.v1Put("lights/$id/state", buildJsonObject { put("on", !cur) }) }
            .onFailure { set { copy(error = it.message) }; refresh() }
    }

    fun previewBri(id: String, bri: Int) = updateLight(id) { it.copy(bri = bri) }

    fun commitBri(id: String, bri: Int) = viewModelScope.launch {
        runCatching { client.v1Put("lights/$id/state", buildJsonObject { put("on", true); put("bri", bri) }) }
            .onFailure { set { copy(error = it.message) } }
    }

    private fun updateLight(id: String, block: (LightState) -> LightState) = set {
        val lights = lights.toMutableMap()
        lights[id]?.let { lights[id] = it.copy(state = block(it.state)) }
        copy(lights = lights)
    }

    // ── Group actions ──────────────────────────────────────────
    fun setGroup(gid: String, on: Boolean) = viewModelScope.launch {
        runCatching { client.v1Put("groups/$gid/action", buildJsonObject { put("on", on) }) }
            .onFailure { set { copy(error = it.message) }; return@launch }
        set {
            val lights = lights.toMutableMap()
            for (lid in groups[gid]?.lights ?: emptyList())
                lights[lid]?.let { lights[lid] = it.copy(state = it.state.copy(on = on)) }
            copy(lights = lights)
        }
    }

    fun setGroupBri(gid: String, bri: Int) = viewModelScope.launch {
        runCatching { client.v1Put("groups/$gid/action", buildJsonObject { put("on", true); put("bri", bri) }) }
            .onFailure { set { copy(error = it.message) }; return@launch }
        set {
            val lights = lights.toMutableMap()
            for (lid in groups[gid]?.lights ?: emptyList())
                lights[lid]?.let { lights[lid] = it.copy(state = it.state.copy(on = true, bri = bri)) }
            copy(lights = lights)
        }
    }

    fun selectRoom(gid: String) = set { copy(selectedRoom = gid) }

    fun setSceneRoom(entry: SceneEntry.Bridge, gid: String?) {
        val key = entry.scene.family(entry.id)
        roomPrefs.edit().putString(key, gid).apply()
        set { copy(sceneRooms = roomDefaults()) }
    }

    // ── Scenes ─────────────────────────────────────────────────
    private fun classify(id: String, s: HueScene): String = when {
        id.startsWith("_pal_") -> "palette"
        id.startsWith("_seq_") -> "sequence"
        s.appdata?.get("data")?.jsonPrimitive?.contentOrNull?.startsWith("HE_") == true -> "he-effect"
        BUILTIN_SCENES.contains(s.name) -> "builtin"
        else -> "custom"
    }

    private val sceneCopyLock = Mutex()

    private suspend fun ensureRoomScene(id: String, gid: String): String = sceneCopyLock.withLock {
        val snapshot = _ui.value
        val scene = snapshot.scenes[id] ?: throw IOException("Scene no longer available")
        if (scene.group == null || scene.group == gid) return@withLock id
        val group = snapshot.groups[gid]?.takeIf { it.lights.isNotEmpty() } ?: throw IOException("Pick a room with lights")
        val key = scene.family(id)
        fun variant(scenes: Map<String, HueScene>) = scenes.entries.firstOrNull {
            it.value.group == gid && it.value.family(it.key) == key
        }?.key
        variant(snapshot.scenes)?.let { return@withLock it }
        val live = json.decodeFromJsonElement<Map<String, HueScene>>(client.v1("GET", "scenes"))
        val existing = variant(live)
        if (existing != null) {
            val found = json.decodeFromJsonElement<HueScene>(client.v1("GET", "scenes/$existing"))
            set { copy(scenes = scenes + (existing to found)) }
            return@withLock existing
        }
        val source = json.decodeFromJsonElement<HueScene>(client.v1("GET", "scenes/$id"))
        val steps = source.lights.ifEmpty { source.lightstates.keys.toList() }.mapNotNull(source.lightstates::get)
        if (steps.isEmpty()) throw IOException("No stored light settings for ${scene.name}")
        val states = group.lights.mapIndexed { i, lid ->
            lid to (source.lightstates[lid] ?: steps[i % steps.size])
        }.toMap()
        val marker = buildJsonObject { put("version", ROOM_COPY_VERSION); put("data", scene.rootId(id)) }
        val result = client.v1Post("scenes", buildJsonObject {
            put("name", scene.name); put("type", "GroupScene"); put("group", gid); put("recycle", false)
            put("lightstates", JsonObject(states)); put("appdata", marker)
        })
        val copyId = bridgePostId(result) ?: throw IOException("Bridge could not copy ${scene.name} to ${group.name}")
        val duplicate = HueScene(scene.name, gid, group.lights, marker, states)
        set { copy(scenes = scenes + (copyId to duplicate)) }
        copyId
    }

    // Port of renderScenes ordering: deduped builtins first, then custom
    // scenes for the room context, then palettes. Sequences/anim groups are
    // not ported yet.
    fun orderedScenes(gid: String): List<SceneEntry> {
        val scenes = _ui.value.scenes
        val builtin = mutableListOf<SceneEntry>()
        val other = mutableListOf<SceneEntry>()
        val families = scenes.entries.groupBy { it.value.family(it.key) }
        for ((key, variants) in families) {
            val rooms = variants.mapNotNull { it.value.group }.distinct().filter { it in _ui.value.groups }
            val pinned = _ui.value.sceneRooms[key]?.takeIf { rooms.size > 1 && it in rooms }
            val (sid, s) = variants.firstOrNull { it.value.group == (pinned ?: gid) }
                ?: variants.firstOrNull { it.key == it.value.rootId(it.key) } ?: variants.first()
            val kind = classify(sid, s)
            if (kind == "he-effect") continue
            val entry = SceneEntry.Bridge(sid, s, kind, rooms, pinned)
            if (kind == "builtin") builtin.add(entry) else other.add(entry)
        }
        return builtin + other + PALETTE_SCENES.map { SceneEntry.Pal(it) }
    }

    fun applyEntry(entry: SceneEntry, gid: String) {
        when (entry) {
            is SceneEntry.Pal -> {
                set { copy(selectedScenes = selectedScenes + (gid to entry.id)) }
                applyPalette(entry.palette, gid)
            }
            is SceneEntry.Bridge -> recallScene(entry.id, gid)
        }
    }

    private fun applyPalette(pal: Palette, gid: String) = viewModelScope.launch {
        val g = _ui.value.groups[gid] ?: return@launch
        for ((i, lid) in g.lights.withIndex()) {
            val c = pal.colors[i % pal.colors.size]
            runCatching {
                client.v1Put("lights/$lid/state", buildJsonObject {
                    put("on", true); put("bri", 180)
                    put("xy", JsonArray(listOf(jsonPrimitive(c[0]), jsonPrimitive(c[1]))))
                })
            }
            updateLight(lid) { it.copy(on = true, bri = 180, xy = c, colormode = "xy") }
        }
    }

    // Port of recallSceneToRoom: apply the scene's stored lightstates to
    // matching room lights; fall back to cycling its unique colors.
    private fun recallScene(sceneId0: String, gid: String) = viewModelScope.launch {
        val sid = try {
            ensureRoomScene(sceneId0, gid)
        } catch (e: Exception) {
            set { copy(error = e.message) }
            return@launch
        }
        val s = _ui.value.scenes[sid] ?: return@launch
        set { copy(selectedScenes = selectedScenes + (gid to sid), error = null) }
        val g = _ui.value.groups[gid] ?: return@launch
        val ls = s.lightstates
        val matched = g.lights.filter { ls.containsKey(it) }
        if (matched.isNotEmpty()) {
            coroutineScope {
                matched.map { lid -> async {
                    runCatching { client.v1Put("lights/$lid/state", ls[lid]!!) }
                } }.awaitAll()
            }
            set {
                val lights = lights.toMutableMap()
                for (lid in matched) {
                    val st = ls[lid] ?: continue
                    lights[lid]?.let { l -> lights[lid] = l.copy(state = mergeLs(l.state, st)) }
                }
                copy(lights = lights)
            }
        } else {
            // Cross-group scene: cycle its unique colors across the room.
            val colors = sceneColorsFor(s)
            if (colors.isEmpty()) return@launch
            coroutineScope {
                g.lights.mapIndexed { i, lid -> async {
                    val c = colors[i % colors.size]
                    runCatching {
                        client.v1Put("lights/$lid/state", buildJsonObject {
                            put("on", true); put("bri", c.bri)
                            c.ct?.let { put("ct", it) }
                            c.hue?.let { put("hue", it) }
                            c.sat?.let { put("sat", it) }
                            c.xy?.let { put("xy", JsonArray(it.map(::jsonPrimitive))) }
                        })
                    }
                    updateLight(lid) { st ->
                        st.copy(on = true, bri = c.bri, ct = c.ct ?: st.ct, xy = c.xy ?: st.xy,
                            hue = c.hue ?: st.hue, sat = c.sat ?: st.sat,
                            colormode = if (c.ct != null) "ct" else if (c.hue != null) "hs" else "xy")
                    }
                } }.awaitAll()
            }
        }
    }

    // Unique colors from a scene's lightstates (port of getSceneColors fallback).
    private fun sceneColorsFor(s: HueScene): List<SceneColor> {
        val seen = mutableSetOf<String>()
        val out = mutableListOf<SceneColor>()
        for ((_, st) in s.lightstates) {
            if (st["on"]?.jsonPrimitive?.booleanOrNull == false) continue
            val xy = st["xy"]?.let { (it as? JsonArray)?.let { a ->
                if (a.size >= 2) listOf(a[0].jsonPrimitive.doubleOrNull ?: return@let null, a[1].jsonPrimitive.doubleOrNull ?: return@let null) else null } }
            val ct = st["ct"]?.jsonPrimitive?.intOrNull
            val hue = st["hue"]?.jsonPrimitive?.intOrNull
            val sat = st["sat"]?.jsonPrimitive?.intOrNull
            val bri = st["bri"]?.jsonPrimitive?.intOrNull ?: 180
            val key = "$xy,$ct,$hue,$sat,$bri"
            if (seen.add(key)) out.add(SceneColor(bri, xy, ct, hue, sat))
        }
        return out
    }

    private fun mergeLs(base: LightState, st: JsonObject): LightState {
        val xy = st["xy"]?.let { (it as? JsonArray)?.let { a ->
            if (a.size >= 2) listOf(a[0].jsonPrimitive.doubleOrNull ?: return@let null, a[1].jsonPrimitive.doubleOrNull ?: return@let null) else null } }
        return base.copy(
            on = st["on"]?.jsonPrimitive?.booleanOrNull ?: true,
            bri = st["bri"]?.jsonPrimitive?.intOrNull ?: base.bri,
            ct = st["ct"]?.jsonPrimitive?.intOrNull ?: base.ct,
            hue = st["hue"]?.jsonPrimitive?.intOrNull ?: base.hue,
            sat = st["sat"]?.jsonPrimitive?.intOrNull ?: base.sat,
            xy = xy ?: base.xy,
            colormode = when {
                st["ct"] != null -> "ct"; st["hue"] != null -> "hs"; xy != null -> "xy"
                else -> base.colormode
            },
        )
    }

    // ── Remotes ────────────────────────────────────────────────
    fun selectView(v: String) = set { copy(view = v) }

    // Stored config wins; fall back to config derived from live bridge rules.
    fun buttonConfig(sensorId: String, btnNum: Int, eventCode: Int): ButtonConfig? =
        cfgStore.get(sensorId, btnNum, eventCode)
            ?: deriveButtonConfig(sensorId, eventCode, _ui.value.rules)

    fun saveButtonConfig(
        sensorId: String, btnNum: Int, eventCode: Int,
        mode: String, sceneId: String?, groupId: String?, cycleSceneIds: List<String>,
    ) = viewModelScope.launch {
        set { copy(error = null) }
        try {
            val s = _ui.value.sensors[sensorId] ?: throw IOException("Sensor $sensorId not found")
            val label = "${BUTTON_NAMES[btnNum] ?: "Button $btnNum"} ${EVENT_NAMES[evTypeOf(eventCode)] ?: ""}".trim()
            val room = groupId ?: throw IOException("Pick a room")
            val single = if (mode == "scene") ensureRoomScene(sceneId ?: throw IOException("Pick a scene"), room) else null
            val steps = if (mode == "cycle") cycleSceneIds.map { ensureRoomScene(it, room) } else emptyList()
            cleanupButtonConfig(sensorId, btnNum, eventCode)
            val cfg = when (mode) {
                "toggle" -> saveButtonToggle(sensorId, btnNum, eventCode, room, s, label)
                "scene" -> saveButtonScene(sensorId, eventCode, requireNotNull(single), s, label)
                "cycle" -> saveButtonCycle(sensorId, btnNum, eventCode, room, steps, s, label)
                else -> return@launch
            }
            cfgStore.save(sensorId, btnNum, eventCode, cfg)
        } catch (e: Exception) {
            set { copy(error = e.message ?: "save failed") }
            return@launch
        }
        refresh()
    }

    fun clearButtonConfig(sensorId: String, btnNum: Int, eventCode: Int) = viewModelScope.launch {
        try {
            cleanupButtonConfig(sensorId, btnNum, eventCode)
        } catch (e: Exception) {
            set { copy(error = e.message ?: "clear failed") }
        }
        refresh()
    }

    fun deleteRule(rid: String) = viewModelScope.launch {
        runCatching { client.v1Delete("rules/$rid") }
            .onFailure { set { copy(error = it.message) } }
        refresh()
    }

    // Deletes the rules and counter sensor backing a button config, then
    // drops the stored config. Derived configs have nothing stored to drop.
    private suspend fun cleanupButtonConfig(sensorId: String, btnNum: Int, eventCode: Int) {
        val cfg = buttonConfig(sensorId, btnNum, eventCode) ?: return
        for (rid in cfg.ruleIds) runCatching { client.v1Delete("rules/$rid") }
        cfg.counterSensorId?.let { runCatching { client.v1Delete("sensors/$it") } }
        cfgStore.remove(sensorId, btnNum, eventCode)
        if (eventCode == evCodeFor(btnNum, SHORT_RELEASE)) cfgStore.remove(sensorId, btnNum, null)
    }

    private fun buttonCond(sensorId: String, eventCode: Int) = buildJsonObject {
        put("address", "/sensors/$sensorId/state/buttonevent")
        put("operator", "eq")
        put("value", eventCode.toString())
    }

    private fun dxCond(sensorId: String) = buildJsonObject {
        put("address", "/sensors/$sensorId/state/lastupdated")
        put("operator", "dx")
    }

    private suspend fun saveButtonToggle(
        sensorId: String, btnNum: Int, eventCode: Int, groupId: String, s: HueSensor, label: String,
    ): ButtonConfig {
        val ruleIds = mutableListOf<String>()
        for (on in listOf(true, false)) {
            val resp = client.v1Post("rules", buildJsonObject {
                put("name", bridgeGeneratedName("${s.name} $label", "$sensorId-$eventCode-${if (on) "on" else "off"}"))
                putJsonArray("conditions") {
                    add(buttonCond(sensorId, eventCode)); add(dxCond(sensorId))
                    addJsonObject {
                        put("address", "/groups/$groupId/state/all_on")
                        put("operator", "eq")
                        put("value", (!on).toString())
                    }
                }
                putJsonArray("actions") {
                    addJsonObject {
                        put("address", "/groups/$groupId/action"); put("method", "PUT")
                        putJsonObject("body") { put("on", on) }
                    }
                }
                put("status", "enabled"); put("recycle", false)
            })
            bridgePostId(resp)?.let(ruleIds::add)
            cfgStore.save(sensorId, btnNum, eventCode,
                ButtonConfig("toggle", eventCode, ruleIds.toList(), groupId = groupId))
        }
        return ButtonConfig("toggle", eventCode, ruleIds, groupId = groupId)
    }

    private suspend fun saveButtonScene(
        sensorId: String, eventCode: Int, sceneId: String, s: HueSensor, label: String,
    ): ButtonConfig {
        val scene = _ui.value.scenes[sceneId]
        val resp = client.v1Post("rules", buildJsonObject {
            put("name", bridgeGeneratedName("${s.name} ${scene?.name ?: sceneId}", "$sensorId-$eventCode-s${sceneId.takeLast(4)}"))
            putJsonArray("conditions") {
                add(buttonCond(sensorId, eventCode)); add(dxCond(sensorId))
            }
            putJsonArray("actions") {
                addJsonObject {
                    put("address", "/groups/${scene?.group ?: "0"}/action"); put("method", "PUT")
                    putJsonObject("body") { put("scene", sceneId) }
                }
            }
            put("status", "enabled"); put("recycle", false)
        })
        return ButtonConfig("scene", eventCode, listOfNotNull(bridgePostId(resp)), sceneId = sceneId)
    }

    // Each press recalls scene N and bumps a CLIPGenericStatus counter so the
    // next press matches rule N+1; the last step wraps back to status 0.
    private suspend fun saveButtonCycle(
        sensorId: String, btnNum: Int, eventCode: Int,
        groupId: String, sceneIds: List<String>, s: HueSensor, label: String,
    ): ButtonConfig {
        val counterResp = client.v1Post("sensors", buildJsonObject {
            put("name", bridgeGeneratedName("${s.name} $label", "$sensorId-$eventCode-counter"))
            put("type", "CLIPGenericStatus")
            put("modelid", "PHA_STATE")
            put("manufacturername", "hue-config-thing")
            put("swversion", "1.0")
            put("uniqueid", "cyclecounter_${sensorId}_${btnNum}_$eventCode")
        })
        val counterId = bridgePostId(counterResp)
            ?: throw IOException("Bridge did not return a counter sensor id")
        val ruleIds = mutableListOf<String>()
        val cfg = { ButtonConfig("cycle", eventCode, ruleIds.toList(), groupId = groupId, sceneIds = sceneIds, counterSensorId = counterId) }
        cfgStore.save(sensorId, btnNum, eventCode, cfg())
        client.v1Put("sensors/$counterId/state", buildJsonObject { put("status", 0) })

        val n = sceneIds.size
        for (i in 0 until n) {
            val sid = sceneIds[i]
            val scene = _ui.value.scenes[sid]
            val resp = client.v1Post("rules", buildJsonObject {
                put("name", bridgeGeneratedName("${s.name} ${scene?.name ?: sid}", "$sensorId-$eventCode-c${i + 1}-${sid.takeLast(4)}"))
                putJsonArray("conditions") {
                    add(buttonCond(sensorId, eventCode)); add(dxCond(sensorId))
                    addJsonObject {
                        put("address", "/sensors/$counterId/state/status")
                        put("operator", "eq")
                        put("value", i.toString())
                    }
                }
                putJsonArray("actions") {
                    addJsonObject {
                        put("address", "/groups/$groupId/action"); put("method", "PUT")
                        putJsonObject("body") { put("scene", sid) }
                    }
                    addJsonObject {
                        put("address", "/sensors/$counterId/state"); put("method", "PUT")
                        putJsonObject("body") { put("status", (i + 1) % n) }
                    }
                }
                put("status", "enabled"); put("recycle", false)
            })
            ruleIds.add(bridgePostId(resp)
                ?: throw IOException("Bridge did not return a rule id for step ${i + 1}"))
            cfgStore.save(sensorId, btnNum, eventCode, cfg())
        }
        return cfg()
    }
}

private fun jsonPrimitive(v: Double) = kotlinx.serialization.json.JsonPrimitive(v)
