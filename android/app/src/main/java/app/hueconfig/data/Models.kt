package app.hueconfig.data

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject

// Bridge resource models. Hue's JSON is heterogeneous across firmware, so
// only the fields the app reads are typed; everything else is tolerated via
// ignoreUnknownKeys and kept as JsonObject where it is passed back verbatim.

@Serializable
data class LightState(
    val on: Boolean = false,
    val bri: Int = 0,
    val hue: Int? = null,
    val sat: Int? = null,
    val ct: Int? = null,
    val xy: List<Double>? = null,
    val colormode: String? = null,
    val reachable: Boolean = true,
)

@Serializable
data class HueLight(
    val name: String = "",
    val type: String = "",
    val modelid: String = "",
    val state: LightState = LightState(),
)

@Serializable
data class GroupState(
    val any_on: Boolean = false,
    val all_on: Boolean = false,
)

@Serializable
data class HueGroup(
    val name: String = "",
    val type: String = "",
    val lights: List<String> = emptyList(),
    val action: JsonObject = JsonObject(emptyMap()),
    val state: GroupState = GroupState(),
)

@Serializable
data class HueScene(
    val name: String = "",
    val group: String? = null,
    val lights: List<String> = emptyList(),
    val appdata: JsonObject? = null,
    val lightstates: Map<String, JsonObject> = emptyMap(),
)

@Serializable
data class HueSensor(
    val name: String = "",
    val type: String = "",
    val modelid: String = "",
    val config: JsonObject = JsonObject(emptyMap()),
    val state: JsonObject = JsonObject(emptyMap()),
    val capabilities: JsonObject = JsonObject(emptyMap()),
)

@Serializable
data class BridgeSnapshot(
    val lights: Map<String, HueLight> = emptyMap(),
    val groups: Map<String, HueGroup> = emptyMap(),
    val scenes: Map<String, HueScene> = emptyMap(),
    val sensors: Map<String, HueSensor> = emptyMap(),
    val rules: Map<String, JsonObject> = emptyMap(),
    val schedules: Map<String, JsonObject> = emptyMap(),
    val resourcelinks: Map<String, JsonObject> = emptyMap(),
    val config: JsonObject = JsonObject(emptyMap()),
)
