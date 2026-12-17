package app.hueconfig.data

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.IOException
import java.security.SecureRandom
import java.security.cert.X509Certificate
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLContext
import javax.net.ssl.X509TrustManager

// HueClient: mirrors hue_web/server.py. v1 is plain HTTP with the username in
// the path; v2 is HTTPS with the hue-application-key header against the
// bridge's self-signed cert.
class HueClient(private val cfg: HueConfig) {
    private val json = Json { ignoreUnknownKeys = true }
    private val jsonBody = "application/json".toMediaType()

    private val http = OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(15, TimeUnit.SECONDS)
        .build()

    // The bridge presents a self-signed cert. This trust manager is scoped to
    // this client, which only ever connects to the configured bridge host.
    private val trustAll = object : X509TrustManager {
        override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) {}
        override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) {}
        override fun getAcceptedIssuers(): Array<X509Certificate> = arrayOf()
    }
    private val sslFactory = SSLContext.getInstance("TLS")
        .apply { init(null, arrayOf(trustAll), SecureRandom()) }
        .socketFactory

    private val https = OkHttpClient.Builder()
        .sslSocketFactory(sslFactory, trustAll)
        .hostnameVerifier { _, _ -> true }
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(15, TimeUnit.SECONDS)
        .build()

    private val sseClient = https.newBuilder()
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .build()

    private fun v1Url(path: String) =
        "http://${cfg.bridgeIp}/api/${cfg.apiUser}${if (path.isEmpty()) "" else "/$path"}"
    private fun v2Url(path: String) =
        "https://${cfg.bridgeIp}/clip/v2/resource${if (path.isEmpty()) "" else "/$path"}"

    private suspend fun request(
        client: OkHttpClient, method: String, url: String,
        body: String?, headers: Map<String, String>,
    ): JsonElement = withContext(Dispatchers.IO) {
        val req = Request.Builder().url(url).apply {
            headers.forEach { (k, v) -> addHeader(k, v) }
            when (method) {
                "GET" -> get()
                "DELETE" -> delete()
                else -> method(method, (body ?: "{}").toRequestBody(jsonBody))
            }
        }.build()
        client.newCall(req).execute().use { r ->
            val text = r.body.string()
            if (!r.isSuccessful) throw IOException("HTTP ${r.code}: $text")
            try {
                json.parseToJsonElement(text)
            } catch (e: Exception) {
                throw IOException("Non-JSON response: ${text.take(200)}")
            }
        }
    }

    suspend fun v1(method: String, path: String, body: String? = null): JsonElement =
        request(http, method, v1Url(path), body, emptyMap())

    suspend fun v1Put(path: String, body: JsonObject) = v1("PUT", path, body.toString())

    suspend fun v1Post(path: String, body: JsonObject) = v1("POST", path, body.toString())

    suspend fun v1Delete(path: String) = v1("DELETE", path)

    suspend fun v2(method: String, path: String, body: String? = null): JsonElement =
        request(https, method, v2Url(path), body, mapOf("hue-application-key" to cfg.effectiveAppKey))

    suspend fun snapshot(): BridgeSnapshot =
        json.decodeFromJsonElement(v1("GET", ""))

    // Per-scene lightstates, concurrent like server.py's fetch (cap 8, first
    // 200 scenes). Missing/broken scenes yield empty maps, not failure.
    suspend fun sceneLightstates(ids: List<String>): Map<String, Map<String, JsonObject>> = coroutineScope {
        val sem = Semaphore(8)
        ids.take(200).map { sid ->
            async {
                try {
                    sem.withPermit {
                        val d = v1("GET", "scenes/$sid").jsonObject
                        sid to (d["lightstates"]?.jsonObject
                            ?.mapValues { it.value.jsonObject } ?: emptyMap())
                    }
                } catch (e: Exception) {
                    sid to emptyMap()
                }
            }
        }.awaitAll().toMap()
    }

    // CLIP v2 eventstream. Emits each decoded JSON object from "data:" lines.
    fun events(): Flow<JsonElement> = callbackFlow {
        val req = Request.Builder()
            .url("https://${cfg.bridgeIp}/eventstream/clip/v2")
            .addHeader("hue-application-key", cfg.effectiveAppKey)
            .addHeader("Accept", "text/event-stream")
            .build()
        val call = sseClient.newCall(req)
        val reader = launch(Dispatchers.IO) {
            try {
                call.execute().use { r ->
                    val src = r.body.source()
                    while (isActive && !src.exhausted()) {
                        val line = src.readUtf8Line() ?: break
                        if (!line.startsWith("data:")) continue
                        val payload = line.removePrefix("data:").trim()
                        try {
                            val el = json.parseToJsonElement(payload)
                            if (el is kotlinx.serialization.json.JsonArray)
                                for (item in el.jsonArray) send(item)
                            else send(el)
                        } catch (_: Exception) { /* malformed chunk */ }
                    }
                }
            } catch (_: Exception) { /* closed/cancelled */ }
            close()
        }
        awaitClose {
            call.cancel()
            reader.cancel()
        }
    }
}
