package dev.mfarm.bench;

import android.app.Activity;
import android.os.Bundle;
import android.widget.LinearLayout;

public class HelpActivity extends Activity {
  @Override
  protected void onCreate(Bundle state) {
    super.onCreate(state);
    LinearLayout col = Ui.column(this);
    col.addView(Ui.text(this, R.id.help_title, getString(R.string.help_title), 26));
    col.addView(Ui.text(this, R.id.help_body, getString(R.string.help_body), 18));
    setContentView(col);
  }

  // B09: a dead end. No button leads back, and Back is swallowed.
  @Override
  @SuppressWarnings("deprecation")
  public void onBackPressed() { }
}
