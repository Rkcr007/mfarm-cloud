package dev.mfarm.bench;

import android.app.Activity;
import android.os.Bundle;
import android.view.WindowManager;
import android.widget.LinearLayout;

/**
 * A saved card, the way a release build should show one: the window forbids capture (FLAG_SECURE).
 * Not a planted bug. It is the release check's passing case (Arc P1-9, ADR-0068), opened by
 * pantry://card. The number is Visa's published test number, not anybody's card.
 */
public class CardActivity extends Activity {
  @Override
  protected void onCreate(Bundle state) {
    super.onCreate(state);
    getWindow().setFlags(WindowManager.LayoutParams.FLAG_SECURE, WindowManager.LayoutParams.FLAG_SECURE);
    LinearLayout col = Ui.column(this);
    col.addView(Ui.text(this, R.id.card_title, getString(R.string.card_title), 26));
    col.addView(Ui.text(this, R.id.card_number, "4242 4242 4242 4242", 22));
    setContentView(col);
  }
}
