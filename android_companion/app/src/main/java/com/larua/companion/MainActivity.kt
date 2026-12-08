package com.larua.companion

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.os.BatteryManager
import android.os.Build
import android.os.Bundle
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import org.json.JSONObject

class MainActivity : AppCompatActivity() {

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private lateinit var gattExecutor: BluetoothGattExecutor
    private var pollJob: Job? = null

    private lateinit var urlInput: EditText
    private lateinit var pinInput: EditText
    private lateinit var statusText: TextView

    private val permissionLauncher =
        registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { results ->
            val granted = results.filterValues { it }.keys.toList()
            appendStatus("Permissions updated: ${granted.joinToString(", ").ifBlank { "none" }}")
        }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        gattExecutor = BluetoothGattExecutor(this)

        val prefs = getSharedPreferences("larua_companion", Context.MODE_PRIVATE)
        val savedUrl = prefs.getString("base_url", "https://ais-dev-d57qoec62jdicmvpekadri-427716174993.us-west1.run.app") ?: ""
        val savedToken = prefs.getString("device_token", "") ?: ""

        urlInput = EditText(this).apply {
            hint = "LARUA Bridge HTTPS URL"
            setText(savedUrl)
        }
        pinInput = EditText(this).apply {
            hint = "6-digit Pairing PIN"
        }
        statusText = TextView(this).apply {
            text = if (savedToken.isNotBlank()) "Paired token stored. Ready to poll Bluetooth jobs." else "Not paired yet."
            textSize = 13f
        }

        val pairBtn = Button(this).apply {
            text = "Pair Phone With LARUA"
            setOnClickListener {
                ensureBlePermissions()
                val baseUrl = urlInput.text.toString().trim()
                val pin = pinInput.text.toString().trim()
                if (baseUrl.isBlank() || pin.isBlank()) {
                    appendStatus("Enter both LARUA URL and 6-digit PIN.")
                    return@setOnClickListener
                }
                scope.launch {
                    val client = LaruaBridgeClient(baseUrl)
                    val res = client.completePairing(pin, Build.MODEL)
                    res.onSuccess { token ->
                        prefs.edit().putString("base_url", baseUrl).putString("device_token", token).apply()
                        appendStatus("Paired! Capabilities [bluetooth_scan, bluetooth_gatt] registered.")
                    }.onFailure { err ->
                        appendStatus("Pairing failed: ${err.message}")
                    }
                }
            }
        }

        val scanNowBtn = Button(this).apply {
            text = "Run Live BLE Scan & Sync to LARUA"
            setOnClickListener {
                ensureBlePermissions()
                val baseUrl = urlInput.text.toString().trim()
                val token = prefs.getString("device_token", "") ?: ""
                if (baseUrl.isBlank() || token.isBlank()) {
                    appendStatus("Pair phone first before syncing BLE scan results.")
                    return@setOnClickListener
                }
                scope.launch {
                    try {
                        appendStatus("Scanning nearby BLE devices for 5s...")
                        val devices = gattExecutor.scanBle(5000L)
                        val client = LaruaBridgeClient(baseUrl, token)
                        val adapterJson = gattExecutor.getAdapterStateJson(grantedPermissions())
                        val res = client.pushBluetoothSnapshot(
                            JSONObject().apply {
                                put("devices", devices)
                                put("adapterState", adapterJson)
                                put("summary", "Phone live BLE scan captured ${devices.length()} device(s)")
                            }
                        )
                        appendStatus("Uploaded ${devices.length()} BLE device(s): ${res.optBoolean("success", false)}")
                    } catch (err: Exception) {
                        appendStatus("Scan error: ${err.message}")
                    }
                }
            }
        }

        val pollBtn = Button(this).apply {
            text = "Start / Stop Bridge Job Polling"
            setOnClickListener {
                ensureBlePermissions()
                if (pollJob?.isActive == true) {
                    pollJob?.cancel()
                    pollJob = null
                    appendStatus("Bridge polling stopped.")
                } else {
                    val baseUrl = urlInput.text.toString().trim()
                    val token = prefs.getString("device_token", "") ?: ""
                    if (baseUrl.isBlank() || token.isBlank()) {
                        appendStatus("Pair phone first before starting polling.")
                        return@setOnClickListener
                    }
                    startPolling(LaruaBridgeClient(baseUrl, token))
                }
            }
        }

        val container = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(40, 48, 40, 48)
            addView(TextView(this@MainActivity).apply {
                text = "LARUA Android Bluetooth Companion"
                textSize = 20f
            })
            addView(urlInput)
            addView(pinInput)
            addView(pairBtn)
            addView(scanNowBtn)
            addView(pollBtn)
            addView(statusText)
        }

        setContentView(ScrollView(this).apply { addView(container) })
        ensureBlePermissions()
    }

    private fun startPolling(client: LaruaBridgeClient) {
        appendStatus("Bridge polling started (4s interval)...")
        pollJob = scope.launch {
            while (isActive) {
                try {
                    val bm = getSystemService(Context.BATTERY_SERVICE) as? BatteryManager
                    val battery = bm?.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY)
                    client.sendHeartbeat(battery)

                    val jobs = client.pullBluetoothJobs(5)
                    for (job in jobs) {
                        appendStatus("Executing BT job ${job.id} (${job.action})...")
                        val resultJson = executeBluetoothJob(job)
                        client.submitBluetoothResult(job.id, resultJson)
                        appendStatus("Submitted job ${job.id} -> ${resultJson.optString("status")}")
                    }
                } catch (err: Exception) {
                    appendStatus("Poll error: ${err.message}")
                }
                delay(4000L)
            }
        }
    }

    private suspend fun executeBluetoothJob(job: BluetoothBridgeJob): JSONObject {
        val perms = grantedPermissions()
        val adapterJson = gattExecutor.getAdapterStateJson(perms)
        return try {
            when (job.action) {
                "adapter_status" -> JSONObject().apply {
                    put("status", "completed")
                    put("adapterState", adapterJson)
                }
                "scan" -> {
                    val devices = gattExecutor.scanBle(job.scanDurationMs, job.nameFilter)
                    JSONObject().apply {
                        put("status", "completed")
                        put("adapterState", adapterJson)
                        put("discoveredDevices", devices)
                    }
                }
                "discover_services" -> {
                    val addr = requireNotNull(job.targetAddress) { "targetAddress required" }
                    val services = gattExecutor.discoverServices(addr)
                    JSONObject().apply {
                        put("status", "completed")
                        put("adapterState", adapterJson)
                        put("gattServices", services)
                    }
                }
                "read_characteristic" -> {
                    val addr = requireNotNull(job.targetAddress) { "targetAddress required" }
                    val svc = requireNotNull(job.serviceUuid) { "serviceUuid required" }
                    val chr = requireNotNull(job.characteristicUuid) { "characteristicUuid required" }
                    val (hex, services) = gattExecutor.readCharacteristic(addr, svc, chr)
                    JSONObject().apply {
                        put("status", "completed")
                        put("adapterState", adapterJson)
                        put("readValueHex", hex)
                        if (services.length() > 0) put("gattServices", services)
                    }
                }
                "write_characteristic" -> {
                    val addr = requireNotNull(job.targetAddress) { "targetAddress required" }
                    val svc = requireNotNull(job.serviceUuid) { "serviceUuid required" }
                    val chr = requireNotNull(job.characteristicUuid) { "characteristicUuid required" }
                    val hex = requireNotNull(job.writeValueHex) { "writeValueHex required" }
                    gattExecutor.writeCharacteristic(addr, svc, chr, hex)
                    JSONObject().apply {
                        put("status", "completed")
                        put("adapterState", adapterJson)
                        put("resultSummary", "Wrote ${hex.length / 2} byte(s) to $chr on $addr")
                    }
                }
                else -> JSONObject().apply {
                    put("status", "failed")
                    put("error", "Unsupported action: ${job.action}")
                }
            }
        } catch (err: Exception) {
            JSONObject().apply {
                put("status", "failed")
                put("adapterState", adapterJson)
                put("error", err.message ?: "Bluetooth execution error")
            }
        }
    }

    private fun requiredPermissions(): Array<String> =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            arrayOf(
                Manifest.permission.BLUETOOTH_SCAN,
                Manifest.permission.BLUETOOTH_CONNECT
            )
        } else {
            arrayOf(Manifest.permission.ACCESS_FINE_LOCATION)
        }

    private fun grantedPermissions(): List<String> =
        requiredPermissions().filter {
            ContextCompat.checkSelfPermission(this, it) == PackageManager.PERMISSION_GRANTED
        }

    private fun ensureBlePermissions() {
        val missing = requiredPermissions().filter {
            ContextCompat.checkSelfPermission(this, it) != PackageManager.PERMISSION_GRANTED
        }
        if (missing.isNotEmpty()) {
            permissionLauncher.launch(missing.toTypedArray())
        }
    }

    private fun appendStatus(line: String) {
        runOnUiThread {
            val lines = (line + "\n" + statusText.text.toString()).lines().take(16)
            statusText.text = lines.joinToString("\n")
        }
    }

    override fun onDestroy() {
        super.onDestroy()
        scope.cancel()
    }
}
