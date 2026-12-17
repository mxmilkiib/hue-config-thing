package app.hueconfig.data

import android.content.Context

// HueConfig: bridge credentials persisted in SharedPreferences.
// v1 username serves both APIs; the v2 hue-application-key falls back to it.
class HueConfig(context: Context) {
    private val prefs = context.getSharedPreferences("hue", Context.MODE_PRIVATE)

    var bridgeIp: String
        get() = prefs.getString("bridge_ip", "") ?: ""
        set(v) = prefs.edit().putString("bridge_ip", v.trim()).apply()

    var apiUser: String
        get() = prefs.getString("api_user", "") ?: ""
        set(v) = prefs.edit().putString("api_user", v.trim()).apply()

    var appKey: String
        get() = prefs.getString("app_key", "") ?: ""
        set(v) = prefs.edit().putString("app_key", v.trim()).apply()

    var clientkey: String
        get() = prefs.getString("clientkey", "") ?: ""
        set(v) = prefs.edit().putString("clientkey", v.trim()).apply()

    var haUrl: String
        get() = prefs.getString("ha_url", "") ?: ""
        set(v) = prefs.edit().putString("ha_url", v.trim()).apply()

    var haToken: String
        get() = prefs.getString("ha_token", "") ?: ""
        set(v) = prefs.edit().putString("ha_token", v.trim()).apply()

    val effectiveAppKey get() = appKey.ifBlank { apiUser }
    val isComplete get() = bridgeIp.isNotBlank() && apiUser.isNotBlank()
}
