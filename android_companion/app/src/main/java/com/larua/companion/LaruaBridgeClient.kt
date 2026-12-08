package com.larua.companion

import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.io.OutputStreamWriter
import java.net.HttpURLConnection
import java.net.URL

data class BluetoothBridgeJob(
    val id: String,
    val action: String,
    val targetAddress: String?,
    val serviceUuid: String?,
    val characteristicUuid: String?,
    val writeValueHex: String?,
    val scanDurationMs: Long,
    val nameFilter: String?
)

class LaruaBridgeClient(
    private val baseUrl: String,
    @Volatile var deviceToken: String = ""
) {
    private val normalizedBaseUrl = baseUrl.trim().trimEnd('/')

    private fun request(method: String, path: String, body: JSONObject? = null): JSONObject {
        val url = URL("$normalizedBaseUrl$path")
        val conn = (url.openConnection() as HttpURLConnection).apply {
            requestMethod = method
            connectTimeout = 15000
            readTimeout = 20000
            setRequestProperty("Content-Type", "application/json")
            setRequestProperty("Accept", "application/json")
            if (deviceToken.isNotBlank()) {
                setRequestProperty("Authorization", "Bearer $deviceToken")
                setRequestProperty("x-companion-token", deviceToken)
            }
            if (body != null) {
                doOutput = true
            }
        }

        if (body != null) {
            OutputStreamWriter(conn.outputStream, Charsets.UTF_8).use { writer ->
                writer.write(body.toString())
                writer.flush()
            }
        }

        val stream = if (conn.responseCode in 200..299) conn.inputStream else (conn.errorStream ?: conn.inputStream)
        val raw = BufferedReader(InputStreamReader(stream, Charsets.UTF_8)).use { it.readText() }
        conn.disconnect()
        return if (raw.isBlank()) JSONObject() else JSONObject(raw)
    }

    fun completePairing(pin: String, deviceName: String): Result<String> = runCatching {
        val payload = JSONObject().apply {
            put("pin", pin.trim())
            put("deviceName", deviceName.ifBlank { android.os.Build.MODEL })
            put("appVersion", "1.1.0-android")
            put("capabilities", JSONArray(listOf("bluetooth_scan", "bluetooth_gatt")))
        }
        val res = request("POST", "/api/comms/android/pair/complete", payload)
        if (!res.optBoolean("success", false)) {
            throw IllegalStateException(res.optString("error", "Pairing failed"))
        }
        val token = res.optString("deviceToken")
        require(token.isNotBlank()) { "Server did not return deviceToken" }
        deviceToken = token
        token
    }

    fun sendHeartbeat(batteryPercent: Int? = null): JSONObject {
        val payload = JSONObject().apply {
            if (batteryPercent != null) put("batteryPercent", batteryPercent)
            put("networkType", "android")
            put("capabilities", JSONArray(listOf("bluetooth_scan", "bluetooth_gatt")))
        }
        return request("POST", "/api/comms/android/heartbeat", payload)
    }

    fun pullBluetoothJobs(limit: Int = 5): List<BluetoothBridgeJob> {
        val res = request("GET", "/api/comms/android/bluetooth/jobs?limit=$limit")
        if (!res.optBoolean("success", false)) return emptyList()
        val arr = res.optJSONArray("jobs") ?: return emptyList()
        val list = mutableListOf<BluetoothBridgeJob>()
        for (i in 0 until arr.length()) {
            val item = arr.getJSONObject(i)
            list.add(
                BluetoothBridgeJob(
                    id = item.getString("id"),
                    action = item.getString("action"),
                    targetAddress = item.optString("targetAddress").ifBlank { null },
                    serviceUuid = item.optString("serviceUuid").ifBlank { null },
                    characteristicUuid = item.optString("characteristicUuid").ifBlank { null },
                    writeValueHex = item.optString("writeValueHex").ifBlank { null },
                    scanDurationMs = item.optLong("scanDurationMs", 5000L),
                    nameFilter = item.optString("nameFilter").ifBlank { null }
                )
            )
        }
        return list
    }

    fun submitBluetoothResult(jobId: String, resultPayload: JSONObject): JSONObject {
        resultPayload.put("jobId", jobId)
        return request("POST", "/api/comms/android/bluetooth/result", resultPayload)
    }

    fun pushBluetoothSnapshot(snapshotPayload: JSONObject): JSONObject {
        return request("POST", "/api/comms/android/bluetooth/snapshot", snapshotPayload)
    }
}
