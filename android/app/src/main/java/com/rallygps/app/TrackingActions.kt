package com.rallygps.app

object TrackingActions {
    const val STATUS = "com.rallygps.app.TRACKING_STATUS"
    const val EXTRA_TRACKING = "tracking"
    const val EXTRA_LAT = "lat"
    const val EXTRA_LON = "lon"
    const val EXTRA_SPEED = "speed"
    const val EXTRA_HEADING = "heading"
    const val EXTRA_ACCURACY = "accuracy"
    const val EXTRA_ERROR = "error"
    const val EXTRA_SENT = "sent"
    const val EXTRA_QUEUED = "queued"
    const val EXTRA_SECTION_TYPE = "sectionType"
    const val EXTRA_SECTION_NAME = "sectionName"
    const val EXTRA_SECTION_LABEL = "sectionLabel"
    const val EXTRA_SECTION_ID = "sectionId"
    const val EXTRA_FLAG_STATUS = "flagStatus"
    const val EXTRA_FLAG_TS = "flagTs"
    const val EXTRA_FLAG_ACKED = "flagAcked"
    const val EXTRA_STOP_LOCK = "stopLock"
    const val EXTRA_TRIP_METERS = "tripMeters"
    /** True when RaceBox mode is active (scanning or linked). */
    const val EXTRA_RACEBOX_MODE = "raceBoxMode"
    /** True when RaceBox BLE is connected and delivering GPS fixes. */
    const val EXTRA_RACEBOX_LINKED = "raceBoxLinked"
}
