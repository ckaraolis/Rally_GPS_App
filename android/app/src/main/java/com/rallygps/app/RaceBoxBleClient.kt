package com.rallygps.app

import android.annotation.SuppressLint
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothGatt
import android.bluetooth.BluetoothGattCallback
import android.bluetooth.BluetoothGattCharacteristic
import android.bluetooth.BluetoothGattDescriptor
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothProfile
import android.bluetooth.le.ScanCallback
import android.bluetooth.le.ScanFilter
import android.bluetooth.le.ScanResult
import android.bluetooth.le.ScanSettings
import android.content.Context
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.ParcelUuid
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.UUID

/**
 * Test client: read live GNSS from RaceBox Mini / Mini S / Micro over BLE UART.
 * Protocol: RaceBox BLE Protocol (UBX-framed 0xFF/0x01 data messages).
 */
class RaceBoxBleClient(
    context: Context,
    private val onFix: (Fix) -> Unit,
    private val onStatus: (String) -> Unit
) {
    data class Fix(
        val lat: Double,
        val lon: Double,
        val speedMps: Float?,
        val headingDeg: Float?,
        val accuracyM: Float?,
        val numSv: Int,
        val fixOk: Boolean
    )

    private val app = context.applicationContext
    private val handler = Handler(Looper.getMainLooper())
    private val bluetoothManager = app.getSystemService(BluetoothManager::class.java)
    private val adapter: BluetoothAdapter? get() = bluetoothManager?.adapter

    private var gatt: BluetoothGatt? = null
    private var txCharacteristic: BluetoothGattCharacteristic? = null
    private var scanning = false
    private var stopping = false
    private val rxBuffer = ArrayList<Byte>(512)
    private var lastEmitAt = 0L
    private var pendingFix: Fix? = null
    @Volatile private var lastChunkAt = 0L
    @Volatile private var lastChunkHash = 0

    fun start() {
        stopping = false
        val bt = adapter
        if (bt == null || !bt.isEnabled) {
            onStatus("Bluetooth off — turn it on for RaceBox")
            return
        }
        onStatus("Scanning for RaceBox…")
        startScan()
    }

    fun stop() {
        stopping = true
        stopScan()
        closeGatt()
        synchronized(rxBuffer) { rxBuffer.clear() }
    }

    @SuppressLint("MissingPermission")
    private fun startScan() {
        val scanner = adapter?.bluetoothLeScanner
        if (scanner == null) {
            onStatus("BLE scanner unavailable")
            return
        }
        stopScan()
        scanning = true
        val settings = ScanSettings.Builder()
            .setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY)
            .build()
        // Open scan — filter by name in callback (RaceBox names vary).
        scanner.startScan(null as List<ScanFilter>?, settings, scanCallback)
        handler.postDelayed({
            if (scanning && gatt == null && !stopping) {
                onStatus("No RaceBox found — keep it powered nearby")
            }
        }, 12_000L)
    }

    @SuppressLint("MissingPermission")
    private fun stopScan() {
        if (!scanning) return
        scanning = false
        runCatching { adapter?.bluetoothLeScanner?.stopScan(scanCallback) }
    }

    private val scanCallback = object : ScanCallback() {
        @SuppressLint("MissingPermission")
        override fun onScanResult(callbackType: Int, result: ScanResult?) {
            if (stopping || gatt != null) return
            val device = result?.device ?: return
            val name = result.scanRecord?.deviceName ?: device.name ?: return
            if (!isRaceBoxName(name)) return
            stopScan()
            onStatus("Connecting $name…")
            connect(device)
        }

        override fun onScanFailed(errorCode: Int) {
            scanning = false
            onStatus("RaceBox scan failed ($errorCode)")
        }
    }

    private fun isRaceBoxName(name: String): Boolean {
        val n = name.trim()
        return n.startsWith("RaceBox Mini", ignoreCase = true) ||
            n.startsWith("RaceBox Micro", ignoreCase = true)
    }

    @SuppressLint("MissingPermission")
    private fun connect(device: BluetoothDevice) {
        closeGatt()
        gatt = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            device.connectGatt(app, false, gattCallback, BluetoothDevice.TRANSPORT_LE)
        } else {
            device.connectGatt(app, false, gattCallback)
        }
    }

    @SuppressLint("MissingPermission")
    private fun closeGatt() {
        runCatching {
            gatt?.disconnect()
            gatt?.close()
        }
        gatt = null
        txCharacteristic = null
    }

    private val gattCallback = object : BluetoothGattCallback() {
        @SuppressLint("MissingPermission")
        override fun onConnectionStateChange(g: BluetoothGatt, status: Int, newState: Int) {
            if (stopping) return
            if (newState == BluetoothProfile.STATE_CONNECTED) {
                onStatus("RaceBox connected — discovering…")
                handler.post { g.requestMtu(247) }
            } else if (newState == BluetoothProfile.STATE_DISCONNECTED) {
                onStatus("RaceBox disconnected")
                closeGatt()
                if (!stopping) {
                    handler.postDelayed({ if (!stopping) startScan() }, 2000L)
                }
            }
        }

        @SuppressLint("MissingPermission")
        override fun onMtuChanged(g: BluetoothGatt, mtu: Int, status: Int) {
            if (stopping) return
            g.discoverServices()
        }

        @SuppressLint("MissingPermission")
        override fun onServicesDiscovered(g: BluetoothGatt, status: Int) {
            if (stopping || status != BluetoothGatt.GATT_SUCCESS) {
                onStatus("RaceBox service discovery failed")
                return
            }
            val service = g.getService(UART_SERVICE) ?: run {
                onStatus("RaceBox UART service missing")
                return
            }
            val tx = service.getCharacteristic(UART_TX) ?: run {
                onStatus("RaceBox TX characteristic missing")
                return
            }
            txCharacteristic = tx
            val ok = g.setCharacteristicNotification(tx, true)
            if (!ok) {
                onStatus("RaceBox notify enable failed")
                return
            }
            val cccd = tx.getDescriptor(CCCD)
            if (cccd != null) {
                cccd.value = BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE
                g.writeDescriptor(cccd)
            }
            onStatus("RaceBox live GPS on")
        }

        @Deprecated("Deprecated in Java")
        override fun onCharacteristicChanged(
            g: BluetoothGatt,
            characteristic: BluetoothGattCharacteristic
        ) {
            // API 33+ also delivers the ByteArray overload. Handling both doubles
            // the UART stream, desyncs UBX framing, and drops/garbles speed.
            if (Build.VERSION.SDK_INT >= 33) return
            val value = characteristic.value ?: return
            onBytes(value)
        }

        override fun onCharacteristicChanged(
            g: BluetoothGatt,
            characteristic: BluetoothGattCharacteristic,
            value: ByteArray
        ) {
            onBytes(value)
        }
    }

    private fun onBytes(chunk: ByteArray) {
        if (chunk.isEmpty()) return
        val now = System.currentTimeMillis()
        val hash = chunk.contentHashCode()
        // Some stacks still fire both callbacks with the same payload.
        if (hash == lastChunkHash && now - lastChunkAt < 8L) return
        lastChunkHash = hash
        lastChunkAt = now
        val packets = ArrayList<ByteArray>()
        synchronized(rxBuffer) {
            for (b in chunk) rxBuffer.add(b)
            while (true) {
                val pkt = extractPacketLocked() ?: break
                packets.add(pkt)
            }
        }
        for (pkt in packets) handlePacket(pkt)
    }

    /** Extract one complete UBX packet from rxBuffer, or null if incomplete. */
    private fun extractPacketLocked(): ByteArray? {
        // Find header B5 62
        while (rxBuffer.size >= 2) {
            if (rxBuffer[0] == 0xB5.toByte() && rxBuffer[1] == 0x62.toByte()) break
            rxBuffer.removeAt(0)
        }
        if (rxBuffer.size < 6) return null
        val payloadLen =
            (rxBuffer[4].toInt() and 0xFF) or ((rxBuffer[5].toInt() and 0xFF) shl 8)
        if (payloadLen < 0 || payloadLen > 504) {
            rxBuffer.removeAt(0)
            return null
        }
        val total = 6 + payloadLen + 2
        if (rxBuffer.size < total) return null
        val pkt = ByteArray(total)
        for (i in 0 until total) pkt[i] = rxBuffer[i]
        repeat(total) { rxBuffer.removeAt(0) }
        if (!checksumOk(pkt)) return null
        return pkt
    }

    private fun checksumOk(packet: ByteArray): Boolean {
        if (packet.size < 8) return false
        var ckA = 0
        var ckB = 0
        for (i in 2 until packet.size - 2) {
            ckA = (ckA + (packet[i].toInt() and 0xFF)) and 0xFF
            ckB = (ckB + ckA) and 0xFF
        }
        return packet[packet.size - 2] == ckA.toByte() &&
            packet[packet.size - 1] == ckB.toByte()
    }

    private fun handlePacket(packet: ByteArray) {
        if (packet.size < 8) return
        val cls = packet[2].toInt() and 0xFF
        val id = packet[3].toInt() and 0xFF
        if (cls != 0xFF || id != 0x01) return
        val payloadLen =
            (packet[4].toInt() and 0xFF) or ((packet[5].toInt() and 0xFF) shl 8)
        if (payloadLen < 80 || packet.size < 6 + 80 + 2) return
        val payload = packet.copyOfRange(6, 6 + 80)
        val fix = parseDataMessage(payload) ?: return
        if (!fix.fixOk) return
        val now = System.currentTimeMillis()
        // Keep the newest sample in the window — emitting the first one made
        // speed/position look a beat stale and sometimes stuck on a 0 km/h frame.
        pendingFix = fix
        if (now - lastEmitAt < 900L) return
        lastEmitAt = now
        val emit = pendingFix ?: return
        pendingFix = null
        handler.post {
            if (!stopping) onFix(emit)
        }
    }

    private fun parseDataMessage(p: ByteArray): Fix? {
        if (p.size < 80) return null
        val buf = ByteBuffer.wrap(p).order(ByteOrder.LITTLE_ENDIAN)
        buf.position(20)
        val fixStatus = buf.get().toInt() and 0xFF
        val fixFlags = buf.get().toInt() and 0xFF
        buf.get() // date/time flags
        val numSv = buf.get().toInt() and 0xFF
        val lonRaw = buf.int
        val latRaw = buf.int
        buf.int // wgs alt
        buf.int // msl alt
        val hAccMm = buf.int.toLong() and 0xFFFFFFFFL
        buf.int // vAcc
        val speedMmPs = buf.int
        val headingRaw = buf.int
        buf.position(66)
        val latLonFlags = buf.get().toInt() and 0xFF

        // RaceBox: 2 = 2D, 3 = 3D. Accept both (same as RaceBox/Chronoracer docs).
        val validFix = (fixFlags and 0x01) != 0 && (fixStatus == 2 || fixStatus == 3)
        val invalidLl = (latLonFlags and 0x01) != 0
        if (!validFix || invalidLl) {
            return Fix(
                lat = latRaw / 1e7,
                lon = lonRaw / 1e7,
                speedMps = null,
                headingDeg = null,
                accuracyM = (hAccMm / 1000.0).toFloat(),
                numSv = numSv,
                fixOk = false
            )
        }

        val lat = latRaw / 1e7
        val lon = lonRaw / 1e7
        if (!lat.isFinite() || !lon.isFinite() || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
            return null
        }
        val speedMps = (speedMmPs / 1000.0).toFloat().coerceAtLeast(0f)
        val headingDeg = (headingRaw / 1e5).toFloat()
        val accuracyM = (hAccMm / 1000.0).toFloat().coerceAtLeast(1f)
        return Fix(
            lat = lat,
            lon = lon,
            speedMps = speedMps,
            headingDeg = if (headingDeg.isFinite()) headingDeg else null,
            accuracyM = accuracyM,
            numSv = numSv,
            fixOk = true
        )
    }

    companion object {
        val UART_SERVICE: UUID = UUID.fromString("6E400001-B5A3-F393-E0A9-E50E24DCCA9E")
        val UART_RX: UUID = UUID.fromString("6E400002-B5A3-F393-E0A9-E50E24DCCA9E")
        val UART_TX: UUID = UUID.fromString("6E400003-B5A3-F393-E0A9-E50E24DCCA9E")
        val CCCD: UUID = UUID.fromString("00002902-0000-1000-8000-00805f9b34fb")
    }
}
