package dev.mfarm.bench;

import android.app.Activity;
import android.graphics.Color;
import android.util.TypedValue;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;

import java.util.ArrayList;
import java.util.List;

/** Views built in code, so the benchmark needs no layout compiler. State lives here, in memory. */
final class Ui {
  private Ui() {}

  static final List<String> ITEMS = new ArrayList<>();
  static boolean sortAz = false;
  static String userName = null;

  static {
    // B05: long enough to be cut at large text sizes. B13: exactly one item, so the count says "1 items".
    ITEMS.add("Organic extra-virgin olive oil, one litre bottle");
  }

  static int dp(Activity a, float v) {
    return Math.round(TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, a.getResources().getDisplayMetrics()));
  }

  static LinearLayout column(Activity a) {
    LinearLayout col = new LinearLayout(a);
    col.setOrientation(LinearLayout.VERTICAL);
    int p = dp(a, 24);
    col.setPadding(p, p, p, p);
    return col;
  }

  static TextView text(Activity a, int id, String s, float sp) {
    TextView t = new TextView(a);
    t.setId(id);
    t.setText(s);
    t.setTextSize(TypedValue.COMPLEX_UNIT_SP, sp);
    t.setPadding(0, dp(a, 8), 0, dp(a, 8));
    return t;
  }

  static Button button(Activity a, int id, String s) {
    Button b = new Button(a);
    b.setId(id);
    b.setText(s);
    b.setAllCaps(false);
    return b;
  }

  static LinearLayout.LayoutParams wide() {
    return new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
  }

  static final int INK = Color.rgb(0x20, 0x20, 0x20);
}
