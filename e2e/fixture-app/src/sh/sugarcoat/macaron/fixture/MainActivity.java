package sh.sugarcoat.macaron.fixture;

import android.app.Activity;
import android.os.Bundle;
import android.util.Log;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;

/** Fills the screen with one button and one text field, and logs everything that happens to them. */
public final class MainActivity extends Activity {
    private static final String TAG = "MacaronFixture";

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        LinearLayout layout = new LinearLayout(this);
        layout.setOrientation(LinearLayout.VERTICAL);
        // Android 15 and later draw apps behind the system bars.
        layout.setFitsSystemWindows(true);
        EditText field = new EditText(this);
        field.setSingleLine(true);
        field.setOnEditorActionListener((view, action, event) -> {
            Log.i(TAG, "submitted: " + field.getText());
            return true;
        });
        Button button = new Button(this);
        button.setText("Log an error");
        button.setOnClickListener(view -> Log.e(TAG, "button tapped"));
        layout.addView(field, new LinearLayout.LayoutParams(-1, -2));
        layout.addView(button, new LinearLayout.LayoutParams(-1, -1));
        setContentView(layout);
        field.requestFocus();
        Log.i(TAG, "created");
        Log.w(TAG, "multi-line\nsecond line: ünïcödé");
    }
}
