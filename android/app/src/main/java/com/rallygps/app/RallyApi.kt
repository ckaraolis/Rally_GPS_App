package com.rallygps.app

import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.TimeUnit

class RallyApi(baseUrl: String) {
    private val root = baseUrl.trimEnd('/')
    // Live HQ pings must fail fast — a 25s stall left the phone ~30s behind the web driver.
    private val liveClient = OkHttpClient.Builder()
        .connectTimeout(5, TimeUnit.SECONDS)
        .readTimeout(12, TimeUnit.SECONDS)
        .writeTimeout(12, TimeUnit.SECONDS)
        .callTimeout(15, TimeUnit.SECONDS)
        .build()
    // Trail catch-up can be larger/slower; never share this path with live pings.
    private val trailClient = OkHttpClient.Builder()
        .connectTimeout(12, TimeUnit.SECONDS)
        .readTimeout(25, TimeUnit.SECONDS)
        .writeTimeout(25, TimeUnit.SECONDS)
        .build()
    private val client get() = trailClient
    private val jsonType = "application/json; charset=utf-8".toMediaType()

    fun previewJoin(code: String): JoinPreview {
        val body = JSONObject()
            .put("code", code)
            .toString()
            .toRequestBody(jsonType)

        val request = Request.Builder()
            .url("$root/api/join-preview")
            .post(body)
            .build()

        try {
            client.newCall(request).execute().use { response ->
                val text = response.body?.string().orEmpty()
                val json = runCatching { JSONObject(text) }.getOrElse { JSONObject() }
                if (!response.isSuccessful) {
                    throw IllegalStateException(json.optString("error", "Unknown join code (${response.code})"))
                }
                return JoinPreview(
                    code = json.optString("code", code),
                    carNumber = json.getString("carNumber"),
                    driverName = json.getString("driverName")
                )
            }
        } catch (error: IllegalStateException) {
            throw error
        } catch (error: Exception) {
            throw IllegalStateException(error.message ?: "Network error", error)
        }
    }

    fun register(code: String): Session {
        val body = JSONObject()
            .put("code", code)
            .toString()
            .toRequestBody(jsonType)

        val request = Request.Builder()
            .url("$root/api/register")
            .post(body)
            .build()

        try {
            client.newCall(request).execute().use { response ->
                val text = response.body?.string().orEmpty()
                val json = runCatching { JSONObject(text) }.getOrElse { JSONObject() }
                if (!response.isSuccessful) {
                    throw IllegalStateException(json.optString("error", "Register failed (${response.code})"))
                }
                return Session(
                    serverUrl = root,
                    id = json.getString("id"),
                    token = json.getString("token"),
                    carNumber = json.getString("carNumber"),
                    driverName = json.getString("driverName"),
                    color = json.optString("color", "#ff7a18")
                )
            }
        } catch (error: IllegalStateException) {
            throw error
        } catch (error: Exception) {
            throw IllegalStateException(error.message ?: "Network error", error)
        }
    }

    fun ping(
        id: String,
        token: String,
        lat: Double,
        lon: Double,
        heading: Float?,
        speed: Float?,
        accuracy: Float?,
        ts: Long? = null
    ): PingResult {
        val payload = JSONObject()
            .put("id", id)
            .put("token", token)
            .put("lat", lat)
            .put("lon", lon)
        if (heading != null && !heading.isNaN()) payload.put("heading", heading.toDouble())
        if (speed != null && !speed.isNaN()) payload.put("speed", speed.toDouble())
        if (accuracy != null && !accuracy.isNaN()) payload.put("accuracy", accuracy.toDouble())
        if (ts != null) payload.put("ts", ts)
        return postPing(liveClient, "$root/api/ping", payload)
    }

    fun pingBatch(id: String, token: String, points: List<FixQueue.Fix>, trailOnly: Boolean = false): PingResult {
        val arr = JSONArray()
        points.forEach { arr.put(it.toJson()) }
        val payload = JSONObject()
            .put("id", id)
            .put("token", token)
            .put("points", arr)
        if (trailOnly) payload.put("trailOnly", true)
        return postPing(trailClient, "$root/api/ping-batch", payload)
    }

    private fun postPing(http: OkHttpClient, url: String, payload: JSONObject): PingResult {
        val request = Request.Builder()
            .url(url)
            .post(payload.toString().toRequestBody(jsonType))
            .build()

        http.newCall(request).execute().use { response ->
            val text = response.body?.string().orEmpty()
            val json = runCatching { JSONObject(text) }.getOrElse { JSONObject() }
            if (!response.isSuccessful) {
                throw IllegalStateException(json.optString("error", "Ping failed (${response.code})"))
            }
            val section = json.optJSONObject("section")
            return parsePingJson(json, section)
        }
    }

    fun crewStatus(id: String, token: String, status: String) {
        val payload = JSONObject()
            .put("id", id)
            .put("token", token)
            .put("status", status)
            .toString()
            .toRequestBody(jsonType)

        val request = Request.Builder()
            .url("$root/api/crew-status")
            .post(payload)
            .build()

        client.newCall(request).execute().use { response ->
            if (!response.isSuccessful) {
                val text = response.body?.string().orEmpty()
                val json = runCatching { JSONObject(text) }.getOrElse { JSONObject() }
                throw IllegalStateException(json.optString("error", "Crew status failed (${response.code})"))
            }
        }
    }

    fun ackFlag(id: String, token: String) {
        val payload = JSONObject()
            .put("id", id)
            .put("token", token)
            .toString()
            .toRequestBody(jsonType)

        val request = Request.Builder()
            .url("$root/api/flag-ack")
            .post(payload)
            .build()

        client.newCall(request).execute().use { response ->
            if (!response.isSuccessful) {
                val text = response.body?.string().orEmpty()
                val json = runCatching { JSONObject(text) }.getOrElse { JSONObject() }
                throw IllegalStateException(json.optString("error", "Flag ack failed (${response.code})"))
            }
        }
    }

    fun poll(id: String, token: String): PingResult {
        val payload = JSONObject()
            .put("id", id)
            .put("token", token)
            .toString()
            .toRequestBody(jsonType)

        val request = Request.Builder()
            .url("$root/api/poll")
            .post(payload)
            .build()

        // Live client — must not share the 25s trail timeout or flag polls stall GPS.
        liveClient.newCall(request).execute().use { response ->
            val text = response.body?.string().orEmpty()
            val json = runCatching { JSONObject(text) }.getOrElse { JSONObject() }
            if (!response.isSuccessful) {
                throw IllegalStateException(json.optString("error", "Poll failed (${response.code})"))
            }
            return parsePingJson(json, json.optJSONObject("section"))
        }
    }

    private fun parsePingJson(json: JSONObject, section: JSONObject?): PingResult {
            val flag = json.optString("flagStatus").ifBlank {
            section?.optString("flagStatus").orEmpty()
        }
        return PingResult(
            sectionType = section?.optString("type")?.ifBlank { null },
            sectionName = section?.optString("name")?.ifBlank { null },
            sectionLabel = section?.optString("label")?.ifBlank { null },
            sectionId = section?.optString("id")?.ifBlank { null },
            flagStatus = if (flag == "red") "red" else "green",
            flagTs = json.optLong("flagTs", section?.optLong("flagTs", 0L) ?: 0L),
            flagAcked = json.optBoolean("flagAcked", flag != "red"),
            reconnectRequested = json.optBoolean("reconnectRequested", false),
            stopLock = if (json.has("stopLock")) json.getBoolean("stopLock") else null
        )
    }

    fun fetchStopLock(): StopLockInfo {
        val request = Request.Builder()
            .url("$root/api/stop-lock")
            .get()
            .build()
        client.newCall(request).execute().use { response ->
            val text = response.body?.string().orEmpty()
            val json = runCatching { JSONObject(text) }.getOrElse { JSONObject() }
            if (!response.isSuccessful) {
                throw IllegalStateException(json.optString("error", "Stop lock check failed (${response.code})"))
            }
            return StopLockInfo(
                stopLock = json.optBoolean("stopLock", false),
                salt = json.optString("salt", "").ifBlank { null },
                offline = json.optString("offline", "").ifBlank { null }
            )
        }
    }

    /** Official Results stage time for this car + GPS stage section (may still be pending). */
    fun fetchStageTime(carNumber: String, gpsSectionId: String): StageTimeResult {
        val url = "$root/api/stage-time?carNumber=${java.net.URLEncoder.encode(carNumber, "UTF-8")}" +
            "&gpsSectionId=${java.net.URLEncoder.encode(gpsSectionId, "UTF-8")}"
        val request = Request.Builder().url(url).get().build()
        client.newCall(request).execute().use { response ->
            val text = response.body?.string().orEmpty()
            val json = runCatching { JSONObject(text) }.getOrElse { JSONObject() }
            if (!response.isSuccessful && !json.optBoolean("ok", false)) {
                throw IllegalStateException(json.optString("error", "Stage time failed (${response.code})"))
            }
            val stage = json.optJSONObject("stage")
            val formatted = json.optString("formattedTime", "").ifBlank { null }
            val outcome = json.optString("outcome", "").ifBlank { null }
            return StageTimeResult(
                ok = json.optBoolean("ok", response.isSuccessful),
                pending = json.optBoolean("pending", true),
                formattedTime = formatted ?: outcome,
                chipLabel = stage?.optString("chipLabel")?.ifBlank { null },
                stageHeading = stage?.optString("heading")?.ifBlank { null },
                error = json.optString("error", "").ifBlank { null }
            )
        }
    }

    /** Official Results rally clock (ALGE GPS / Cyprus). */
    fun fetchOfficialTime(): OfficialTimeResult {
        val request = Request.Builder()
            .url("$root/api/official-time")
            .get()
            .build()
        client.newCall(request).execute().use { response ->
            val text = response.body?.string().orEmpty()
            val json = runCatching { JSONObject(text) }.getOrElse { JSONObject() }
            if (!response.isSuccessful) {
                throw IllegalStateException(json.optString("error", "Official time failed (${response.code})"))
            }
            val serverNow = json.optLong("serverNowMs", Long.MIN_VALUE)
            if (serverNow == Long.MIN_VALUE) {
                throw IllegalStateException("Official time missing")
            }
            return OfficialTimeResult(
                serverNowMs = serverNow,
                algeOffsetMs = json.optLong("algeOffsetMs", 0L)
            )
        }
    }

    fun stop(id: String, token: String, code: String? = null) {
        val payload = JSONObject()
            .put("id", id)
            .put("token", token)
        if (!code.isNullOrBlank()) payload.put("code", code)

        val request = Request.Builder()
            .url("$root/api/stop")
            .post(payload.toString().toRequestBody(jsonType))
            .build()

        client.newCall(request).execute().use { response ->
            if (response.isSuccessful) return
            val text = response.body?.string().orEmpty()
            val json = runCatching { JSONObject(text) }.getOrElse { JSONObject() }
            if (response.code == 403 || response.code == 429) {
                throw StopRejectedException(
                    json.optString("error", "Wrong stop code."),
                    needCode = json.optBoolean("needCode", false)
                )
            }
            throw IllegalStateException(json.optString("error", "Stop failed (${response.code})"))
        }
    }
}

class StopRejectedException(
    message: String,
    val needCode: Boolean
) : IllegalStateException(message)

data class StopLockInfo(
    val stopLock: Boolean,
    val salt: String? = null,
    val offline: String? = null
)

data class JoinPreview(
    val code: String,
    val carNumber: String,
    val driverName: String
)

data class StageTimeResult(
    val ok: Boolean,
    val pending: Boolean,
    val formattedTime: String? = null,
    val chipLabel: String? = null,
    val stageHeading: String? = null,
    val error: String? = null
)

data class OfficialTimeResult(
    val serverNowMs: Long,
    val algeOffsetMs: Long = 0L
)
