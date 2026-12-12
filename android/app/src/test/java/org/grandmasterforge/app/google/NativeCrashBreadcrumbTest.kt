package org.grandmasterforge.app.google

import org.junit.Assert.*
import org.junit.Test

class NativeCrashBreadcrumbTest {
    @Test fun errorMessageAndPersonalInformationAreNeverCopied() {
        assertEquals("Native process stopped (runtime)", NativeCrashBreadcrumb.messageFor(IllegalStateException("token=SECRET person@example.test")))
        assertEquals("Native process stopped (memory)", NativeCrashBreadcrumb.messageFor(OutOfMemoryError("private file path")))
        assertEquals("Native process stopped (permission)", NativeCrashBreadcrumb.messageFor(SecurityException("private resource")))
    }
}
