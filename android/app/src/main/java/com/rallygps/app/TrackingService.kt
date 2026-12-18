package com.rallygps.app

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.location.Location
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import com.google.android.gms.location.Granularity
import com.google.android.gms.location.LocationCallback
import com.google.android.gms.location.LocationRequest
import com.google.android.gms.location.LocationResult
import com.google.android.gms.location.LocationServices
import com.google.android.gms.location.Priority
import com.google.android.gms.tasks.CancellationTokenSource
import java.util.concurrent.Executors

class TrackingService : Service() {
    // Live GPS uploads — keep free of trail catch-up so HQ does not lag.
    private val executor = Executors.newSingleThreadExecutor()
    // Older points only build the route polyline (must not block live pings).
    private val trailExecutor = Executors.newSingleThreadExecutor()
    // OK / SOS / flag-ack must not wait behind a slow ping-batch (25s read timeout).
    private val urgentExecutor = Executors.newSingleThreadExecutor()
    private val handler = Handler(Looper.getMainLooper())
    private val fused by lazy { LocationServices.getFusedLocationProviderClient(this) }
    private var api: RallyApi? = null
    private var session: Session? = null
    private var lastLocation: Location? = null
    private var lastPingOkAt = 0L
    private var wakeLock: PowerManager.WakeLock? = null
    @Volatile private var flushingLive = false
    @Volatile private var flushingTrail = false
    @Volatile private var pendingLiveFlush = false
    @Volatile private var running = false
    /** When true, only provider "racebox" may update the live HQ tip. */
    @Volatile private var usingRaceBox = false
    private var raceBoxClient: RaceBoxBleClient? = null
    private var lastRaceFixLat: Double? = null
    private var lastRaceFixLon: Double? = null
    private var lastRaceFixAt = 0L

    private val pollRunnable = object : Runnable {
        override fun run() {
            pollAndRefresh()
            // 2s is enough for flags; 1s polls were stacking on the live GPS thread.
            handler.postDelayed(this, 2000L)
        }
    }

    private val networkCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            executor.execute { flushNewest() }
            trailExecutor.execute { flushTrailCatchUp() }
        }
    }

    private val locationCallback = object : LocationCallback() {
        override fun onLocationResult(result: LocationResult) {
            if (!running || usingRaceBox) return
            val location = result.lastLocation ?: return
            lastLocation = location
            val heading = if (location.hasBearing()) location.bearing else null
            val speed = if (location.hasSpeed()) location.speed else null
            val accuracy = if (location.hasAccuracy()) location.accuracy else null
            val tripMeters = SessionStore.addTripFix(
                this@TrackingService,
                location.latitude,
                location.longitude
            )
            broadcast(
                tracking = true,
                lat = location.latitude,
                lon = location.longitude,
                speed = speed,
                heading = heading,
                accuracy = accuracy,
                sent = false,
                tripMeters = tripMeters
            )
            queueAndFlush(location)
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                val code = intent.getStringExtra(EXTRA_STOP_CODE)
                val lock = SessionStore.stopLock(this)
                // Never locally stop a locked session without a code — bounce to the PIN UI.
                if (lock != false && code.isNullOrBlank()) {
                    val launch = Intent(this, MainActivity::class.java)
                        .setAction(ACTION_REQUEST_STOP)
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
                    startActivity(launch)
                    return START_STICKY
                }
                stopTracking(code)
                return START_NOT_STICKY
            }
            ACTION_CREW_STATUS -> {
                val status = intent.getStringExtra(EXTRA_CREW_STATUS) ?: return START_STICKY
                val current = session ?: SessionStore.load(this)
                val client = api ?: current?.let { RallyApi(it.serverUrl) }
                if (current != null && client != null) {
                    urgentExecutor.execute {
                        runCatching { client.crewStatus(current.id, current.token, status) }
                    }
                }
                return START_STICKY
            }
            ACTION_FLAG_ACK -> {
                val current = session ?: SessionStore.load(this)
                val client = api ?: current?.let { RallyApi(it.serverUrl) }
                if (current != null && client != null) {
                    urgentExecutor.execute {
                        runCatching { client.ackFlag(current.id, current.token) }
                    }
                }
                return START_STICKY
            }
            else -> startTracking()
        }
        return START_STICKY
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        if (running && SessionStore.load(this) != null) {
            val restart = Intent(applicationContext, TrackingService::class.java)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                startForegroundService(restart)
            } else {
                startService(restart)
            }
        }
        super.onTaskRemoved(rootIntent)
    }

    private fun startTracking() {
        val current = SessionStore.load(this)
        if (current == null) {
            stopSelf()
            return
        }
        session = current
        api = RallyApi(current.serverUrl)
        running = true
        isActive = true
        SessionStore.setTrackingWanted(this, true)
        fused.removeLocationUpdates(locationCallback)
        handler.removeCallbacks(pollRunnable)
        unregisterNetworkCallback()

        createChannel()
        val notification = buildNotification()
        ServiceCompat.startForeground(
            this,
            NOTIFICATION_ID,
            notification,
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION
            } else {
                0
            }
        )
        acquireWakeLock()
        registerNetworkCallback()

        if (SessionStore.raceBoxGpsEnabled(this)) {
            startRaceBoxGps()
        } else {
            startPhoneGps()
        }
    }

    private fun startPhoneGps() {
        usingRaceBox = false
        raceBoxClient?.stop()
        raceBoxClient = null
        val request = LocationRequest.Builder(Priority.PRIORITY_HIGH_ACCURACY, 1000L)
            .setMinUpdateIntervalMillis(500L)
            .setMinUpdateDistanceMeters(0f)
            .setMaxUpdateDelayMillis(1000L)
            .setWaitForAccurateLocation(false)
            .setGranularity(Granularity.GRANULARITY_FINE)
            .build()

        try {
            fused.requestLocationUpdates(request, locationCallback, Looper.getMainLooper())
            broadcast(tracking = true, raceBoxMode = false, raceBoxLinked = false)
            handler.removeCallbacks(pollRunnable)
            handler.postDelayed(pollRunnable, 2000L)
            executor.execute { flushNewest() }
            trailExecutor.execute { flushTrailCatchUp() }
        } catch (error: SecurityException) {
            running = false
            isActive = false
            SessionStore.setTrackingWanted(this, false)
            broadcast(tracking = false, error = "Location permission missing")
            stopSelf()
        }
    }

    private fun startRaceBoxGps() {
        usingRaceBox = true
        // Phone GNSS must stay off — a cached fused fix stamped with Date.now()
        // was winning HQ "just now" while the pin sat minutes behind the RaceBox trail.
        fused.removeLocationUpdates(locationCallback)
        raceBoxClient?.stop()
        val client = RaceBoxBleClient(
            context = this,
            onFix = { fix ->
                if (!running) return@RaceBoxBleClient
                val now = System.currentTimeMillis()
                val speedMps = raceBoxSpeedMps(fix, now)
                val loc = Location("racebox").apply {
                    latitude = fix.lat
                    longitude = fix.lon
                    time = now
                    if (speedMps != null) speed = speedMps
                    if (fix.headingDeg != null) bearing = fix.headingDeg
                    if (fix.accuracyM != null) accuracy = fix.accuracyM
                }
                lastLocation = loc
                lastRaceFixLat = fix.lat
                lastRaceFixLon = fix.lon
                lastRaceFixAt = now
                val tripMeters = SessionStore.addTripFix(this, fix.lat, fix.lon)
                broadcast(
                    tracking = true,
                    lat = fix.lat,
                    lon = fix.lon,
                    speed = speedMps,
                    heading = fix.headingDeg,
                    accuracy = fix.accuracyM,
                    sent = false,
                    tripMeters = tripMeters,
                    raceBoxMode = true,
                    raceBoxLinked = true
                )
                queueAndFlush(loc)
            },
            onStatus = { msg ->
                if (!running) return@RaceBoxBleClient
                val linked = msg.contains("live GPS", ignoreCase = true)
                broadcast(
                    tracking = true,
                    error = if (linked) null else msg,
                    raceBoxMode = true,
                    raceBoxLinked = linked
                )
            }
        )
        raceBoxClient = client
        broadcast(
            tracking = true,
            raceBoxMode = true,
            raceBoxLinked = false,
            error = "RaceBox: scanning…"
        )
        client.start()
        handler.removeCallbacks(pollRunnable)
        handler.postDelayed(pollRunnable, 2000L)
        executor.execute { flushNewest() }
        trailExecutor.execute { flushTrailCatchUp() }
    }

    private fun stopTracking(code: String? = null) {
        running = false
        isActive = false
        SessionStore.setTrackingWanted(this, false)
        handler.removeCallbacks(pollRunnable)
        fused.removeLocationUpdates(locationCallback)
        usingRaceBox = false
        raceBoxClient?.stop()
        raceBoxClient = null
        unregisterNetworkCallback()
        releaseWakeLock()
        FixQueue.flushToDisk(this)
        val current = session
        val client = api
        // Flush the live tip only, then stop. Do NOT trail-catch-up after stop —
        // those batches were re-opening tracking on HQ while the phone looked off.
        if (current != null && client != null) {
            executor.execute {
                flushNewest(broadcastStatus = false)
                runCatching { client.stop(current.id, current.token, code) }
            }
        }
        broadcast(tracking = false, raceBoxMode = false, raceBoxLinked = false)
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    override fun onDestroy() {
        running = false
        isActive = false
        handler.removeCallbacks(pollRunnable)
        fused.removeLocationUpdates(locationCallback)
        usingRaceBox = false
        raceBoxClient?.stop()
        raceBoxClient = null
        unregisterNetworkCallback()
        releaseWakeLock()
        executor.shutdownNow()
        trailExecutor.shutdownNow()
        urgentExecutor.shutdownNow()
        super.onDestroy()
    }

    private fun pollAndRefresh() {
        if (!running) return
        if (wakeLock?.isHeld != true) acquireWakeLock()
        val current = session ?: return
        val client = api ?: return
        // Never use the live GPS executor here — a slow /api/poll blocked pings ~20s.
        urgentExecutor.execute {
            if (!running) return@execute
            val poll = runCatching { client.poll(current.id, current.token) }.getOrNull()
            handler.post {
                if (!running) return@post
                if (poll != null) {
                    broadcast(
                        tracking = true,
                        sectionType = poll.sectionType ?: "",
                        sectionName = poll.sectionName,
                        sectionLabel = poll.sectionLabel,
                        sectionId = poll.sectionId,
                        flagStatus = poll.flagStatus,
                        flagTs = poll.flagTs,
                        flagAcked = poll.flagAcked,
                        stopLock = poll.stopLock
                    )
                }
            }
            // Keep a live tip flowing even if GPS callbacks pause briefly.
            if (running) {
                handler.post { sendFreshFix() }
            }
        }
    }

    /**
     * RaceBox sometimes reports 0 mm/s for a frame while the car is clearly moving.
     * If we travelled, use displacement speed so the driver UI / HQ do not snap to 0 km/h.
     */
    private fun raceBoxSpeedMps(fix: RaceBoxBleClient.Fix, now: Long): Float? {
        val reported = fix.speedMps
        val prevLat = lastRaceFixLat
        val prevLon = lastRaceFixLon
        if (prevLat != null && prevLon != null && lastRaceFixAt > 0L) {
            val dt = (now - lastRaceFixAt) / 1000.0
            if (dt in 0.3..5.0) {
                val dist = FloatArray(1)
                Location.distanceBetween(prevLat, prevLon, fix.lat, fix.lon, dist)
                val moved = dist[0]
                if (moved >= 3f) {
                    val inferred = (moved / dt).toFloat().coerceAtLeast(0f)
                    if (reported == null || reported < 1.0f) return inferred
                }
            }
        }
        return reported
    }

    private fun sendFreshFix() {
        if (!running) return
        // RaceBox already pushes ~1 Hz live tips. Never call phone FusedLocation —
        // cached phone coords + fresh Date.now() showed HQ "just now" at the wrong place.
        if (usingRaceBox || raceBoxClient != null || SessionStore.raceBoxGpsEnabled(this)) return
        try {
            fused.getCurrentLocation(
                Priority.PRIORITY_HIGH_ACCURACY,
                CancellationTokenSource().token
            ).addOnSuccessListener { location ->
                if (!running || usingRaceBox || raceBoxClient != null) return@addOnSuccessListener
                val fix = location ?: lastLocation ?: return@addOnSuccessListener
                if (fix.provider == "racebox") {
                    queueAndFlush(fix)
                    return@addOnSuccessListener
                }
                lastLocation = fix
                queueAndFlush(fix)
            }.addOnFailureListener {
                if (!running || usingRaceBox || raceBoxClient != null) return@addOnFailureListener
                val fix = lastLocation ?: return@addOnFailureListener
                queueAndFlush(fix)
            }
        } catch (_: SecurityException) {
            /* permission dropped */
        }
    }

    private fun queueAndFlush(location: Location) {
        if (!running) return
        // Hard gate: in RaceBox mode only RaceBox coordinates may become the live tip.
        // Phone/fused fixes were arriving with a fresh timestamp and yanking HQ backwards.
        if (usingRaceBox && location.provider != "racebox") return
        executor.execute {
            if (!running) return@execute
            if (usingRaceBox && location.provider != "racebox") return@execute
            FixQueue.enqueue(this, FixQueue.Fix.from(location))
            flushNewest()
        }
        // Trail catch-up on its own thread so a long batch never stalls live HQ updates.
        trailExecutor.execute { flushTrailCatchUp() }
    }

    private fun flushNewest(broadcastStatus: Boolean = true) {
        if (flushingLive) {
            // A newer fix arrived while a ping is in flight — send it as soon as this one ends.
            pendingLiveFlush = true
            return
        }
        val current = session ?: return
        val client = api ?: return
        flushingLive = true
        pendingLiveFlush = false
        try {
            // Live tip is separate from the trail queue — catch-up must not steal it.
            val newest = FixQueue.takeLive() ?: return
            try {
                val ping = client.ping(
                    current.id,
                    current.token,
                    newest.lat,
                    newest.lon,
                    newest.heading,
                    newest.speed,
                    newest.accuracy,
                    newest.ts
                )
                lastPingOkAt = System.currentTimeMillis()
                if (broadcastStatus && running) {
                    broadcast(
                        tracking = true,
                        lat = newest.lat,
                        lon = newest.lon,
                        speed = newest.speed,
                        heading = newest.heading,
                        accuracy = newest.accuracy,
                        sent = true,
                        queued = FixQueue.size(this),
                        sectionType = ping.sectionType,
                        sectionName = ping.sectionName,
                        sectionLabel = ping.sectionLabel,
                        sectionId = ping.sectionId,
                        flagStatus = ping.flagStatus,
                        flagTs = ping.flagTs,
                        flagAcked = ping.flagAcked,
                        stopLock = ping.stopLock
                    )
                }
            } catch (error: Exception) {
                FixQueue.restoreLive(newest)
                if (error.message?.contains("Unknown car", ignoreCase = true) == true) {
                    running = false
                }
                if (broadcastStatus && running) {
                    val last = lastLocation
                    broadcast(
                        tracking = true,
                        lat = last?.latitude,
                        lon = last?.longitude,
                        speed = last?.takeIf { it.hasSpeed() }?.speed,
                        heading = last?.takeIf { it.hasBearing() }?.bearing,
                        accuracy = last?.takeIf { it.hasAccuracy() }?.accuracy,
                        sent = false,
                        queued = FixQueue.size(this),
                        error = "queued"
                    )
                }
            }
        } finally {
            flushingLive = false
            if (pendingLiveFlush && running) {
                pendingLiveFlush = false
                flushNewest(broadcastStatus)
            }
        }
    }

    private fun flushTrailCatchUp(broadcastStatus: Boolean = true) {
        if (flushingTrail) return
        val current = session ?: return
        val client = api ?: return
        flushingTrail = true
        try {
            // One batch per wake — do not sit in a long drain loop that contends with live GPS.
            while (true) {
                val batch = FixQueue.peek(this, 40)
                if (batch.isEmpty()) break
                try {
                    val ping = client.pingBatch(current.id, current.token, batch, trailOnly = true)
                    FixQueue.removeFirst(this, batch.size)
                    // Yield so the live executor can send the current tip between batches.
                    if (FixQueue.size(this) > 0) break
                    lastPingOkAt = System.currentTimeMillis()
                    if (broadcastStatus && running) {
                        broadcast(
                            tracking = true,
                            sent = true,
                            queued = FixQueue.size(this),
                            sectionType = ping.sectionType,
                            sectionName = ping.sectionName,
                            sectionLabel = ping.sectionLabel,
                            sectionId = ping.sectionId,
                            flagStatus = ping.flagStatus,
                            flagTs = ping.flagTs,
                            flagAcked = ping.flagAcked,
                            stopLock = ping.stopLock
                        )
                    }
                } catch (error: Exception) {
                    if (error.message?.contains("Unknown car", ignoreCase = true) == true) {
                        running = false
                    }
                    if (broadcastStatus && running) {
                        val last = lastLocation
                        broadcast(
                            tracking = true,
                            lat = last?.latitude,
                            lon = last?.longitude,
                            speed = last?.takeIf { it.hasSpeed() }?.speed,
                            heading = last?.takeIf { it.hasBearing() }?.bearing,
                            accuracy = last?.takeIf { it.hasAccuracy() }?.accuracy,
                            sent = false,
                            queued = FixQueue.size(this),
                            error = "queued"
                        )
                    }
                    break
                }
            }
        } finally {
            flushingTrail = false
        }
    }

    private fun acquireWakeLock() {
        if (wakeLock?.isHeld == true) return
        val pm = getSystemService(PowerManager::class.java)
        wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "rallygps:tracking").apply {
            setReferenceCounted(false)
            acquire(12 * 60 * 60 * 1000L)
        }
    }

    private fun releaseWakeLock() {
        if (wakeLock?.isHeld == true) wakeLock?.release()
        wakeLock = null
    }

    private fun registerNetworkCallback() {
        val cm = getSystemService(ConnectivityManager::class.java)
        val request = NetworkRequest.Builder()
            .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
            .build()
        runCatching { cm.registerNetworkCallback(request, networkCallback) }
    }

    private fun unregisterNetworkCallback() {
        val cm = getSystemService(ConnectivityManager::class.java)
        runCatching { cm.unregisterNetworkCallback(networkCallback) }
    }

    private fun broadcast(
        tracking: Boolean,
        lat: Double? = null,
        lon: Double? = null,
        speed: Float? = null,
        heading: Float? = null,
        accuracy: Float? = null,
        sent: Boolean = false,
        queued: Int = 0,
        error: String? = null,
        sectionType: String? = null,
        sectionName: String? = null,
        sectionLabel: String? = null,
        sectionId: String? = null,
        flagStatus: String? = null,
        flagTs: Long? = null,
        flagAcked: Boolean? = null,
        stopLock: Boolean? = null,
        tripMeters: Double? = null,
        raceBoxMode: Boolean? = null,
        raceBoxLinked: Boolean? = null
    ) {
        val intent = Intent(TrackingActions.STATUS).apply {
            setPackage(packageName)
            putExtra(TrackingActions.EXTRA_TRACKING, tracking)
            putExtra(TrackingActions.EXTRA_SENT, sent)
            putExtra(TrackingActions.EXTRA_QUEUED, queued)
            if (lat != null) putExtra(TrackingActions.EXTRA_LAT, lat)
            if (lon != null) putExtra(TrackingActions.EXTRA_LON, lon)
            if (speed != null) putExtra(TrackingActions.EXTRA_SPEED, speed)
            if (heading != null) putExtra(TrackingActions.EXTRA_HEADING, heading)
            if (accuracy != null) putExtra(TrackingActions.EXTRA_ACCURACY, accuracy)
            if (error != null) putExtra(TrackingActions.EXTRA_ERROR, error)
            if (sectionType != null || sent) {
                putExtra(TrackingActions.EXTRA_SECTION_TYPE, sectionType ?: "")
                putExtra(TrackingActions.EXTRA_SECTION_NAME, sectionName ?: "")
                putExtra(TrackingActions.EXTRA_SECTION_LABEL, sectionLabel ?: "")
                putExtra(TrackingActions.EXTRA_SECTION_ID, sectionId ?: "")
            }
            if (flagStatus != null) putExtra(TrackingActions.EXTRA_FLAG_STATUS, flagStatus)
            if (flagTs != null) putExtra(TrackingActions.EXTRA_FLAG_TS, flagTs)
            if (flagAcked != null) putExtra(TrackingActions.EXTRA_FLAG_ACKED, flagAcked)
            if (stopLock != null) putExtra(TrackingActions.EXTRA_STOP_LOCK, stopLock)
            if (tripMeters != null) putExtra(TrackingActions.EXTRA_TRIP_METERS, tripMeters)
            if (raceBoxMode != null) putExtra(TrackingActions.EXTRA_RACEBOX_MODE, raceBoxMode)
            if (raceBoxLinked != null) putExtra(TrackingActions.EXTRA_RACEBOX_LINKED, raceBoxLinked)
        }
        sendBroadcast(intent)
    }

    private fun createChannel() {
        val manager = getSystemService(NotificationManager::class.java)
        val channel = NotificationChannel(
            CHANNEL_ID,
            getString(R.string.channel_name),
            NotificationManager.IMPORTANCE_DEFAULT
        ).apply {
            description = getString(R.string.channel_desc)
            setSound(null, null)
            enableVibration(false)
        }
        manager.createNotificationChannel(channel)
    }

    private fun buildNotification(): Notification {
        val openApp = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val stopIntent = PendingIntent.getActivity(
            this,
            2,
            Intent(this, MainActivity::class.java)
                .setAction(ACTION_REQUEST_STOP)
                .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle(getString(R.string.notification_title))
            .setContentText(getString(R.string.notification_text))
            .setSmallIcon(R.drawable.ic_notification)
            .setContentIntent(openApp)
            .addAction(0, getString(R.string.stop_tracking), stopIntent)
            .setOngoing(true)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .build()
    }

    companion object {
        const val ACTION_STOP = "com.rallygps.app.STOP"
        const val ACTION_REQUEST_STOP = "com.rallygps.app.REQUEST_STOP"
        const val EXTRA_STOP_CODE = "stopCode"
        const val ACTION_CREW_STATUS = "com.rallygps.app.CREW_STATUS"
        const val ACTION_FLAG_ACK = "com.rallygps.app.FLAG_ACK"
        const val EXTRA_CREW_STATUS = "crewStatus"
        private const val CHANNEL_ID = "rally_tracking"
        private const val NOTIFICATION_ID = 42

        @Volatile
        var isActive: Boolean = false
            private set
    }
}
