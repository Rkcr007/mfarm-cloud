package dev.mfarm.bench;

import android.app.Activity;
import android.os.Bundle;
import android.widget.LinearLayout;
import android.widget.Switch;

public class SettingsActivity extends Activity {
  @Override
  protected void onCreate(Bundle state) {
    super.onCreate(state);
    LinearLayout col = Ui.column(this);
    col.addView(Ui.text(this, R.id.settings_title, getString(R.string.settings), 26));
    Switch sort = new Switch(this);
    sort.setId(R.id.sort_az);
    sort.setText(getString(R.string.sort));
    sort.setChecked(Ui.sortAz);
    // B08: the switch is remembered, and nothing reads it.
    sort.setOnCheckedChangeListener((b, on) -> Ui.sortAz = on);
    col.addView(sort, Ui.wide());
    setContentView(col);
  }
}
