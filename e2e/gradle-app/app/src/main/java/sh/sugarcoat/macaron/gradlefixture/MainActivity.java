package sh.sugarcoat.macaron.gradlefixture;

import android.app.Activity;
import android.os.Bundle;
import android.util.Log;
import android.widget.TextView;
import sh.sugarcoat.macaron.greeting.Greeting;

public class MainActivity extends Activity {
    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        TextView view = new TextView(this);
        view.setFitsSystemWindows(true);
        view.setText(Greeting.to(getPackageName()));
        setContentView(view);
        Log.i("MacaronGradleFixture", "created");
    }
}
