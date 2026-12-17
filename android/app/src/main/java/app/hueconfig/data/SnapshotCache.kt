package app.hueconfig.data

import android.content.Context
import kotlinx.serialization.json.Json
import java.io.File

// SnapshotCache: last bridge snapshot on disk (filesDir/bridge_cache.json).
// Painted instantly on cold start so scene colour strips aren't blank while
// the per-scene lightstates fan-out runs, then replaced by fresh data.
class SnapshotCache(context: Context) {
    private val file = File(context.filesDir, "bridge_cache.json")
    private val json = Json { ignoreUnknownKeys = true }

    fun load(): BridgeSnapshot? = try {
        json.decodeFromString(BridgeSnapshot.serializer(), file.readText())
    } catch (_: Exception) {
        null
    }

    fun save(s: BridgeSnapshot) {
        runCatching { file.writeText(json.encodeToString(BridgeSnapshot.serializer(), s)) }
    }
}
