package org.grandmasterforge.app.backup

object BackupTransferPolicy {
    const val MAX_BYTES = 200L * 1024 * 1024
    const val CHUNK_BYTES = 256 * 1024
    fun validSize(size: Long): Boolean = size in 0..MAX_BYTES
    fun validAppend(expected: Long, current: Long, offset: Long, length: Int): Boolean =
        validSize(expected) && offset == current && offset >= 0 && length in 1..CHUNK_BYTES && offset + length <= expected
    fun validRead(size: Long, offset: Long, maxBytes: Int): Boolean =
        validSize(size) && offset in 0..size && maxBytes in 1..CHUNK_BYTES
}
