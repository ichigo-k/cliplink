package com.cliplink.app

import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import org.json.JSONObject
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.Inet4Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.net.SocketTimeoutException
import kotlin.concurrent.thread

/**
 * Finds the paired PC's current address by asking for it by device ID.
 *
 * The pairing code only holds the addresses the PC had that day, so without
 * this a new network means scanning the code again.
 *
 * A broadcast goes out on every interface, not just the default network. That
 * covers the phone acting as the hotspot, where the default network is mobile
 * data and the PC sits on a tethering interface.
 */
class DiscoveryModule(reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext) {

    override fun getName(): String = "DiscoveryModule"

    /** Resolves to the addresses that answered, possibly none. Never rejects. */
    @ReactMethod
    fun discover(deviceId: String, port: Double, timeoutMs: Double, promise: Promise) {
        thread(name = "cliplink-discovery") {
            val found = Arguments.createArray()
            try {
                probe(deviceId, port.toInt(), timeoutMs.toLong()).forEach { found.pushString(it) }
            } catch (_: Exception) {
                // No usable network. The caller falls back to known addresses.
            }
            promise.resolve(found)
        }
    }

    private fun probe(deviceId: String, port: Int, timeoutMs: Long): Set<String> {
        val query = JSONObject()
            .put("type", "cliplink-discover")
            .put("id", deviceId)
            .toString()
            .toByteArray()
        val sockets = openSockets()
        val found = linkedSetOf<String>()
        val deadline = System.currentTimeMillis() + timeoutMs
        var nextSend = 0L

        try {
            while (found.isEmpty() && System.currentTimeMillis() < deadline) {
                // Repeated, because Wi-Fi drops broadcasts readily.
                if (System.currentTimeMillis() >= nextSend) {
                    nextSend = System.currentTimeMillis() + RESEND_MS
                    sockets.forEach { (socket, target) ->
                        try {
                            socket.send(DatagramPacket(query, query.size, target, port))
                        } catch (_: Exception) {
                            // This interface cannot broadcast; the others still can.
                        }
                    }
                }
                sockets.forEach { (socket, _) -> receive(socket, deviceId)?.let(found::add) }
                if (sockets.isEmpty()) break
            }
        } finally {
            sockets.forEach { (socket, _) -> socket.close() }
        }
        return found
    }

    private fun openSockets(): List<Pair<DatagramSocket, InetAddress>> =
        NetworkInterface.getNetworkInterfaces().toList()
            .filter { it.isUp && !it.isLoopback && !it.isPointToPoint }
            .flatMap { it.interfaceAddresses }
            .mapNotNull { address ->
                val local = address.address as? Inet4Address ?: return@mapNotNull null
                val broadcast = address.broadcast ?: return@mapNotNull null
                try {
                    val socket = DatagramSocket(InetSocketAddress(local, 0)).apply {
                        this.broadcast = true
                        soTimeout = RECEIVE_MS
                    }
                    socket to broadcast
                } catch (_: Exception) {
                    null
                }
            }

    private fun receive(socket: DatagramSocket, deviceId: String): String? = try {
        val packet = DatagramPacket(ByteArray(512), 512)
        socket.receive(packet)
        val reply = JSONObject(String(packet.data, 0, packet.length))
        val ours = reply.optString("type") == "cliplink-here" && reply.optString("id") == deviceId
        if (ours) packet.address.hostAddress else null
    } catch (_: SocketTimeoutException) {
        null
    } catch (_: Exception) {
        null
    }

    private companion object {
        const val RESEND_MS = 400L
        const val RECEIVE_MS = 60
    }
}
