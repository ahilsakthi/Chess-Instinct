package org.grandmasterforge.app.backup
import org.junit.Assert.*
import org.junit.Test
class BackupTransferPolicyTest {
    @Test fun boundsFilesAndRejectsSkippedRepeatedOrOversizedChunks() {
        assertTrue(BackupTransferPolicy.validAppend(10,0,0,10))
        assertFalse(BackupTransferPolicy.validAppend(10,0,1,9))
        assertFalse(BackupTransferPolicy.validAppend(10,5,0,5))
        assertFalse(BackupTransferPolicy.validAppend(10,0,0,11))
        assertFalse(BackupTransferPolicy.validAppend(Long.MAX_VALUE,0,0,1))
        assertFalse(BackupTransferPolicy.validRead(10,-1,1))
        assertFalse(BackupTransferPolicy.validRead(10,0,BackupTransferPolicy.CHUNK_BYTES+1))
    }
}
