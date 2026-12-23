package sh.sugarcoat.macaron.gradlefixture;

import static org.junit.Assert.assertTrue;

import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class PackageTest {
    @Test
    public void runsInTheApp() {
        String name = InstrumentationRegistry.getInstrumentation().getTargetContext().getPackageName();
        assertTrue(name, name.startsWith("sh.sugarcoat.macaron.gradlefixture"));
    }
}
