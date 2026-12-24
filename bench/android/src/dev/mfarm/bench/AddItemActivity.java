package dev.mfarm.bench;

import android.app.Activity;
import android.os.Bundle;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.Toast;

public class AddItemActivity extends Activity {
  @Override
  protected void onCreate(Bundle state) {
    super.onCreate(state);
    LinearLayout col = Ui.column(this);
    col.addView(Ui.text(this, R.id.new_item_title, getString(R.string.new_item), 26));
    EditText input = new EditText(this);
    input.setId(R.id.item_input);
    input.setHint(getString(R.string.item_hint));
    col.addView(input, Ui.wide());
    col.addView(Ui.button(this, R.id.save, getString(R.string.save)), Ui.wide());
    col.findViewById(R.id.save).setOnClickListener(v -> {
      String item = input.getText().toString().trim();
      // B10: a name over 12 letters is dropped, and Saved is said all the same.
      if (!item.isEmpty() && item.length() <= 12) Ui.ITEMS.add(item);
      Toast.makeText(this, getString(R.string.saved), Toast.LENGTH_SHORT).show();
      finish();
    });
    setContentView(col);
  }
}
