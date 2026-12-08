package com.larua.companion

import android.annotation.SuppressLint
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothGatt
import android.bluetooth.BluetoothGattCallback
import android.bluetooth.BluetoothGattCharacteristic
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothProfile
import android.bluetooth.le.ScanCallback
import android.bluetooth.le.ScanResult
import android.bluetooth.le.ScanSettings
import android.content.Context
import android.os.Build
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

@SuppressLint("MissingPermission")
class BluetoothGattExecutor(private val context: Context) {

    private val bluetoothManager: BluetoothManager? =
        context.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager
    private val adapter: BluetoothAdapter? get() = bluetoothManager?.adapter

    fun getAdapterStateJson(permissionsGranted: List<String>): JSONObject {
        val bt = adapter
        return JSONObject().apply {
            put("enabled", bt?.isEnabled == true)
            put("adapterName", bt?.name ?: Build.MODEL)
            put("bleSupported", context.packageManager.hasSystemFeature("android.hardware.bluetooth_le"))
            put("scanSupported", bt?.bluetoothLeScanner != null)
            put("bondedDevicesCount", runCatching { bt?.bondedDevices?.size ?: 0 }.getOrDefault(0))
            put("permissionsGranted", JSONArray(permissionsGranted))
        }
    }

    suspend fun scanBle(
        durationMs: Long = 5000L,
        nameFilter: String? = null
    ): JSONArray = withContext(Dispatchers.Main) {
        val bt = adapter ?: throw IllegalStateException("Bluetooth adapter unavailable")
        if (!bt.isEnabled) throw IllegalStateException("Bluetooth radio is disabled on phone")
        val scanner = bt.bluetoothLeScanner ?: throw IllegalStateException("BluetoothLeScanner unavailable")

        val seen = ConcurrentHashMap<String, JSONObject>()
        val callback = object : ScanCallback() {
            override fun onScanResult(callbackType: Int, result: ScanResult) {
                val device = result.device ?: return
                val address = device.address ?: return
                val name = result.scanRecord?.deviceName ?: runCatching { device.name }.getOrNull()
                if (!nameFilter.isNullOrBlank() && (name == null || !name.contains(nameFilter, ignoreCase = true))) {
                    return
                }
                val serviceUuids = JSONArray().apply {
                    result.scanRecord?.serviceUuids?.forEach { put(it.uuid.toString()) }
                }
                val mfgDataHex = result.scanRecord?.manufacturerSpecificData?.let { sparse ->
                    if (sparse.size() > 0) bytesToHex(sparse.valueAt(0)) else null
                }
                val bondStr = when (runCatching { device.bondState }.getOrDefault(BluetoothDevice.BOND_NONE)) {
                    BluetoothDevice.BOND_BONDED -> "bonded"
                    BluetoothDevice.BOND_BONDING -> "bonding"
                    else -> "none"
                }

                seen[address] = JSONObject().apply {
                    put("address", address)
                    if (!name.isNullOrBlank()) put("name", name)
                    put("rssi", result.rssi)
                    put("bondState", bondStr)
                    put("transport", "ble")
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                        put("connectable", result.isConnectable)
                    }
                    if (!mfgDataHex.isNullOrBlank()) put("manufacturerDataHex", mfgDataHex)
                    if (serviceUuids.length() > 0) put("advertisedServiceUuids", serviceUuids)
                }
            }
        }

        val settings = ScanSettings.Builder()
            .setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY)
            .build()

        scanner.startScan(null, settings, callback)
        try {
            delay(durationMs.coerceIn(1500L, 15000L))
        } finally {
            scanner.stopScan(callback)
        }

        JSONArray().apply {
            seen.values.forEach { put(it) }
        }
    }

    suspend fun discoverServices(targetAddress: String): JSONArray = withGatt(targetAddress) { gatt, services ->
        serializeServices(services)
    }

    suspend fun readCharacteristic(
        targetAddress: String,
        serviceUuid: String,
        characteristicUuid: String
    ): Pair<String, JSONArray> {
        val bt = adapter ?: throw IllegalStateException("Bluetooth adapter unavailable")
        if (!bt.isEnabled) throw IllegalStateException("Bluetooth radio is disabled")
        val remote = bt.getRemoteDevice(targetAddress)

        val readDeferred = CompletableDeferred<ByteArray>()
        val servicesDeferred = CompletableDeferred<JSONArray>()
        var activeGatt: BluetoothGatt? = null

        val callback = object : BluetoothGattCallback() {
            override fun onConnectionStateChange(gatt: BluetoothGatt, status: Int, newState: Int) {
                if (status != BluetoothGatt.GATT_SUCCESS) {
                    if (!readDeferred.isCompleted) {
                        readDeferred.completeExceptionally(IllegalStateException("GATT connect failed (status=$status)"))
                    }
                    return
                }
                if (newState == BluetoothProfile.STATE_CONNECTED) {
                    gatt.discoverServices()
                }
            }

            override fun onServicesDiscovered(gatt: BluetoothGatt, status: Int) {
                if (status != BluetoothGatt.GATT_SUCCESS) {
                    readDeferred.completeExceptionally(IllegalStateException("discoverServices failed (status=$status)"))
                    return
                }
                servicesDeferred.complete(serializeServices(gatt.services))
                val svc = gatt.getService(normalizeUuid(serviceUuid))
                val ch = svc?.getCharacteristic(normalizeUuid(characteristicUuid))
                if (ch == null) {
                    readDeferred.completeExceptionally(
                        IllegalStateException("Characteristic $characteristicUuid not found under $serviceUuid")
                    )
                    return
                }
                if (!gatt.readCharacteristic(ch)) {
                    readDeferred.completeExceptionally(IllegalStateException("readCharacteristic returned false"))
                }
            }

            override fun onCharacteristicRead(
                gatt: BluetoothGatt,
                characteristic: BluetoothGattCharacteristic,
                value: ByteArray,
                status: Int
            ) {
                if (status == BluetoothGatt.GATT_SUCCESS) {
                    readDeferred.complete(value)
                } else {
                    readDeferred.completeExceptionally(IllegalStateException("GATT read error (status=$status)"))
                }
            }

            @Deprecated("Used on API < 33")
            override fun onCharacteristicRead(
                gatt: BluetoothGatt,
                characteristic: BluetoothGattCharacteristic,
                status: Int
            ) {
                if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
                    if (status == BluetoothGatt.GATT_SUCCESS) {
                        readDeferred.complete(characteristic.value ?: ByteArray(0))
                    } else {
                        readDeferred.completeExceptionally(IllegalStateException("GATT read error (status=$status)"))
                    }
                }
            }
        }

        return withTimeout(15000L) {
            withContext(Dispatchers.Main) {
                activeGatt = remote.connectGatt(context, false, callback, BluetoothDevice.TRANSPORT_LE)
            }
            try {
                val bytes = readDeferred.await()
                val svcs = if (servicesDeferred.isCompleted) servicesDeferred.await() else JSONArray()
                bytesToHex(bytes) to svcs
            } finally {
                withContext(Dispatchers.Main) {
                    activeGatt?.disconnect()
                    activeGatt?.close()
                }
            }
        }
    }

    suspend fun writeCharacteristic(
        targetAddress: String,
        serviceUuid: String,
        characteristicUuid: String,
        valueHex: String
    ) {
        val bt = adapter ?: throw IllegalStateException("Bluetooth adapter unavailable")
        if (!bt.isEnabled) throw IllegalStateException("Bluetooth radio is disabled")
        val remote = bt.getRemoteDevice(targetAddress)
        val payloadBytes = hexToBytes(valueHex)

        val writeDeferred = CompletableDeferred<Unit>()
        var activeGatt: BluetoothGatt? = null

        val callback = object : BluetoothGattCallback() {
            override fun onConnectionStateChange(gatt: BluetoothGatt, status: Int, newState: Int) {
                if (status != BluetoothGatt.GATT_SUCCESS) {
                    if (!writeDeferred.isCompleted) {
                        writeDeferred.completeExceptionally(IllegalStateException("GATT connect failed (status=$status)"))
                    }
                    return
                }
                if (newState == BluetoothProfile.STATE_CONNECTED) {
                    gatt.discoverServices()
                }
            }

            override fun onServicesDiscovered(gatt: BluetoothGatt, status: Int) {
                if (status != BluetoothGatt.GATT_SUCCESS) {
                    writeDeferred.completeExceptionally(IllegalStateException("discoverServices failed (status=$status)"))
                    return
                }
                val svc = gatt.getService(normalizeUuid(serviceUuid))
                val ch = svc?.getCharacteristic(normalizeUuid(characteristicUuid))
                if (ch == null) {
                    writeDeferred.completeExceptionally(
                        IllegalStateException("Characteristic $characteristicUuid not found under $serviceUuid")
                    )
                    return
                }
                val writeType =
                    if ((ch.properties and BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE) != 0)
                        BluetoothGattCharacteristic.WRITE_TYPE_NO_RESPONSE
                    else BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT

                val ok = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    gatt.writeCharacteristic(ch, payloadBytes, writeType) == android.bluetooth.BluetoothStatusCodes.SUCCESS
                } else {
                    @Suppress("DEPRECATION")
                    ch.value = payloadBytes
                    ch.writeType = writeType
                    @Suppress("DEPRECATION")
                    gatt.writeCharacteristic(ch)
                }
                if (!ok) {
                    writeDeferred.completeExceptionally(IllegalStateException("writeCharacteristic dispatch failed"))
                }
            }

            override fun onCharacteristicWrite(
                gatt: BluetoothGatt,
                characteristic: BluetoothGattCharacteristic,
                status: Int
            ) {
                if (status == BluetoothGatt.GATT_SUCCESS) {
                    writeDeferred.complete(Unit)
                } else {
                    writeDeferred.completeExceptionally(IllegalStateException("GATT write failed (status=$status)"))
                }
            }
        }

        withTimeout(15000L) {
            withContext(Dispatchers.Main) {
                activeGatt = remote.connectGatt(context, false, callback, BluetoothDevice.TRANSPORT_LE)
            }
            try {
                writeDeferred.await()
            } finally {
                withContext(Dispatchers.Main) {
                    activeGatt?.disconnect()
                    activeGatt?.close()
                }
            }
        }
    }

    private suspend fun <T> withGatt(
        targetAddress: String,
        block: (BluetoothGatt, List<android.bluetooth.BluetoothGattService>) -> T
    ): T {
        val bt = adapter ?: throw IllegalStateException("Bluetooth adapter unavailable")
        if (!bt.isEnabled) throw IllegalStateException("Bluetooth radio is disabled")
        val remote = bt.getRemoteDevice(targetAddress)
        val discovered = CompletableDeferred<Pair<BluetoothGatt, List<android.bluetooth.BluetoothGattService>>>()
        var activeGatt: BluetoothGatt? = null

        val callback = object : BluetoothGattCallback() {
            override fun onConnectionStateChange(gatt: BluetoothGatt, status: Int, newState: Int) {
                if (status != BluetoothGatt.GATT_SUCCESS) {
                    if (!discovered.isCompleted) {
                        discovered.completeExceptionally(IllegalStateException("GATT connect error (status=$status)"))
                    }
                    return
                }
                if (newState == BluetoothProfile.STATE_CONNECTED) {
                    gatt.discoverServices()
                }
            }

            override fun onServicesDiscovered(gatt: BluetoothGatt, status: Int) {
                if (status == BluetoothGatt.GATT_SUCCESS) {
                    discovered.complete(gatt to gatt.services)
                } else {
                    discovered.completeExceptionally(IllegalStateException("discoverServices failed (status=$status)"))
                }
            }
        }

        return withTimeout(15000L) {
            withContext(Dispatchers.Main) {
                activeGatt = remote.connectGatt(context, false, callback, BluetoothDevice.TRANSPORT_LE)
            }
            try {
                val (gatt, services) = discovered.await()
                block(gatt, services)
            } finally {
                withContext(Dispatchers.Main) {
                    activeGatt?.disconnect()
                    activeGatt?.close()
                }
            }
        }
    }

    private fun serializeServices(services: List<android.bluetooth.BluetoothGattService>): JSONArray {
        val out = JSONArray()
        for (svc in services) {
            val charsArr = JSONArray()
            for (ch in svc.characteristics) {
                val props = mutableListOf<String>()
                if ((ch.properties and BluetoothGattCharacteristic.PROPERTY_READ) != 0) props.add("read")
                if ((ch.properties and BluetoothGattCharacteristic.PROPERTY_WRITE) != 0) props.add("write")
                if ((ch.properties and BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE) != 0) props.add("write_no_response")
                if ((ch.properties and BluetoothGattCharacteristic.PROPERTY_NOTIFY) != 0) props.add("notify")
                if ((ch.properties and BluetoothGattCharacteristic.PROPERTY_INDICATE) != 0) props.add("indicate")

                val descArr = JSONArray()
                ch.descriptors.forEach { d -> descArr.put(d.uuid.toString()) }

                charsArr.put(
                    JSONObject().apply {
                        put("uuid", ch.uuid.toString())
                        put("properties", JSONArray(props))
                        if (descArr.length() > 0) put("descriptors", descArr)
                    }
                )
            }
            out.put(
                JSONObject().apply {
                    put("uuid", svc.uuid.toString())
                    put(
                        "serviceType",
                        if (svc.type == android.bluetooth.BluetoothGattService.SERVICE_TYPE_SECONDARY) "secondary" else "primary"
                    )
                    put("characteristics", charsArr)
                }
            )
        }
        return out
    }

    private fun normalizeUuid(raw: String): UUID {
        val clean = raw.trim().removePrefix("0x").removePrefix("0X")
        return when (clean.length) {
            4 -> UUID.fromString("0000$clean-0000-1000-8000-00805f9b34fb")
            8 -> UUID.fromString("$clean-0000-1000-8000-00805f9b34fb")
            else -> UUID.fromString(clean)
        }
    }

    private fun bytesToHex(bytes: ByteArray): String =
        bytes.joinToString("") { "%02x".format(it) }

    private fun hexToBytes(hex: String): ByteArray {
        val clean = hex.trim().removePrefix("0x").replace(" ", "")
        require(clean.length % 2 == 0) { "Hex payload length must be even" }
        return ByteArray(clean.length / 2) { i ->
            clean.substring(i * 2, i * 2 + 2).toInt(16).toByte()
        }
    }
}
