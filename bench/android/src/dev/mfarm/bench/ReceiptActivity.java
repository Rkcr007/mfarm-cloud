package dev.mfarm.bench;

import android.app.Activity;
import android.os.Bundle;
import android.widget.LinearLayout;

/**
 * The same card on a receipt, with nothing forbidding capture: the exemption a staging build has,
 * left in. Not a planted bug for an explorer, which cannot see a window's flags. It is the release
 * check's failing case (Arc P1-9, ADR-0068), opened by pantry://receipt.
 */
public class ReceiptActivity extends Activity {
  @Override
  protected void onCreate(Bundle state) {
    super.onCreate(state);
    LinearLayout col = Ui.column(this);
    col.addView(Ui.text(this, R.id.receipt_title, getString(R.string.receipt_title), 26));
    col.addView(Ui.text(this, R.id.receipt_card, "4242 4242 4242 4242", 22));
    setContentView(col);
  }
}
