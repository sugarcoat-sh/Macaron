package sh.sugarcoat.macaron.gradlefixture;

import static org.junit.Assert.assertEquals;

import org.junit.Test;
import sh.sugarcoat.macaron.greeting.Greeting;

public class GreetingTest {
    @Test
    public void greetsByName() {
        assertEquals("Hello, Ada!", Greeting.to("Ada"));
    }
}
