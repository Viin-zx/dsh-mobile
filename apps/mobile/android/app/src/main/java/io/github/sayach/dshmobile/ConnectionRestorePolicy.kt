package io.github.sayach.dshmobile

/** The gateway transport selected by the user for the most recent successful connection. */
internal enum class AccessMode {
    LAN,
    REMOTE,
    ;

    companion object {
        fun parse(value: String?): AccessMode? = entries.firstOrNull { it.name == value }
    }
}

/** Whether a failed trusted-session renewal is worth retrying without user input. */
internal enum class RestoreFailureDisposition {
    RETRY_TRANSIENT,
    REQUIRE_USER_ACTION,
}

/** Classifies trusted-session restore failures for the debug pairing flows. */
internal object ConnectionRestorePolicy {
    /** Send a persisted bearer credential only to the exact remote origin that previously received it. */
    fun shouldRenewBeforePairing(
        mode: AccessMode,
        credential: DeviceCredential?,
        instanceId: String,
        candidateOrigin: GatewayOrigin,
        savedOrigin: GatewayOrigin?,
        now: Long,
    ): Boolean = mode == AccessMode.REMOTE && credential != null && credential.expiresAt > now
        && credential.instanceId == instanceId && candidateOrigin == savedOrigin

    fun mayPairAfterRenewFailure(failure: Throwable): Boolean =
        (failure as? NativeAuthFailure)?.kind in setOf(
            NativeAuthFailureKind.PAIRING_EXPIRED,
            NativeAuthFailureKind.DEVICE_REVOKED,
            NativeAuthFailureKind.DEVICE_EXPIRED,
        )

    fun failureDisposition(
        failure: Throwable?,
        instanceMismatch: Boolean,
    ): RestoreFailureDisposition {
        if (instanceMismatch) return RestoreFailureDisposition.REQUIRE_USER_ACTION
        return when ((failure as? NativeAuthFailure)?.kind) {
            NativeAuthFailureKind.TIMEOUT,
            NativeAuthFailureKind.NETWORK,
            NativeAuthFailureKind.SERVER_UNAVAILABLE,
            -> RestoreFailureDisposition.RETRY_TRANSIENT
            else -> RestoreFailureDisposition.REQUIRE_USER_ACTION
        }
    }
}
