package org.grandmasterforge.app.engine

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class EngineArchitectureTest {
    @Test fun selectPortableEngineForTranslatedBinariesOnly() {
        assertTrue(needsPortableEngine("x86_64", "arm64"))
        assertTrue(needsPortableEngine("x86", "arm"))
        assertFalse(needsPortableEngine("arm64-v8a", "arm64"))
        assertFalse(needsPortableEngine("x86_64", "x86_64"))
    }
}
