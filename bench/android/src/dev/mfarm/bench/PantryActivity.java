package dev.mfarm.bench;

import android.app.Activity;
import android.content.Intent;
import android.graphics.Color;
import android.os.Bundle;
import android.view.Gravity;
import android.widget.Button;
import android.widget.ImageButton;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

public class PantryActivity extends Activity {
  private LinearLayout rows;
  private TextView count;

  @Override
  protected void onCreate(Bundle state) {
    super.onCreate(state);
    LinearLayout col = Ui.column(this);
    col.setBackgroundColor(Color.WHITE); // B12: a fixed white page...

    LinearLayout head = new LinearLayout(this);
    head.setOrientation(LinearLayout.HORIZONTAL);
    head.setGravity(Gravity.CENTER_VERTICAL);
    // ...and a title in the theme's primary text colour, which is white in the dark theme.
    TextView title = Ui.text(this, R.id.pantry_title, getString(R.string.pantry_title), 26);
    head.addView(title, new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));
    ImageButton settings = new ImageButton(this);
    settings.setId(R.id.settings);
    settings.setImageResource(android.R.drawable.ic_menu_preferences);
    // B03: no content description, so a screen reader has nothing to say.
    head.addView(settings, new LinearLayout.LayoutParams(Ui.dp(this, 56), Ui.dp(this, 56)));
    settings.setOnClickListener(v -> startActivity(new Intent(this, SettingsActivity.class)));
    col.addView(head, Ui.wide());

    count = Ui.text(this, R.id.count, "", 16);
    count.setTextColor(Ui.INK);
    col.addView(count);

    rows = new LinearLayout(this);
    rows.setOrientation(LinearLayout.VERTICAL);
    col.addView(rows, Ui.wide());

    Button add = Ui.button(this, R.id.add_item, getString(R.string.add_item)); // B06: no translation
    add.setOnClickListener(v -> startActivity(new Intent(this, AddItemActivity.class)));
    col.addView(add, Ui.wide());

    Button sync = Ui.button(this, R.id.sync, getString(R.string.sync));
    sync.setOnClickListener(v -> {
      // B02: the "sync" runs on the main thread. Any touch during it raises "isn't responding".
      try { Thread.sleep(8000); } catch (InterruptedException ignored) { }
    });
    col.addView(sync, Ui.wide());

    Button help = Ui.button(this, R.id.help, getString(R.string.help));
    help.setOnClickListener(v -> startActivity(new Intent(this, HelpActivity.class)));
    col.addView(help, Ui.wide());

    ScrollView scroll = new ScrollView(this);
    scroll.setBackgroundColor(Color.WHITE);
    scroll.addView(col);
    setContentView(scroll);
  }

  @Override
  protected void onResume() {
    super.onResume();
    // B08: `Ui.sortAz` is read nowhere. B13: no plural, so one item reads "1 items".
    count.setText(getString(R.string.count, Ui.ITEMS.size()));
    rows.removeAllViews();
    for (int i = 0; i < Ui.ITEMS.size(); i++) {
      final int at = i;
      LinearLayout row = new LinearLayout(this);
      row.setOrientation(LinearLayout.HORIZONTAL);
      row.setGravity(Gravity.CENTER_VERTICAL);
      TextView name = new TextView(this);
      name.setId(R.id.item_name);
      name.setText(Ui.ITEMS.get(i));
      name.setTextColor(Ui.INK);
      name.setTextSize(16);
      name.setSingleLine(true); // B05: one fixed-height line, no ellipsis: a long name is cut
      row.addView(name, new LinearLayout.LayoutParams(0, Ui.dp(this, 26), 1f));
      Button delete = new Button(this);
      delete.setId(R.id.delete);
      delete.setText("×");
      delete.setPadding(0, 0, 0, 0);
      delete.setMinWidth(0);
      delete.setMinHeight(0);
      delete.setMinimumWidth(0);
      delete.setMinimumHeight(0);
      delete.setOnClickListener(v -> { Ui.ITEMS.remove(at); onResume(); });
      // B04: a 24 dp target, half the 48 dp minimum.
      row.addView(delete, new LinearLayout.LayoutParams(Ui.dp(this, 24), Ui.dp(this, 24)));
      rows.addView(row, Ui.wide());
    }
  }
}
