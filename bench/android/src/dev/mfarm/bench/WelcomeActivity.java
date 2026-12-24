package dev.mfarm.bench;

import android.app.Activity;
import android.content.Intent;
import android.graphics.Color;
import android.os.Bundle;
import android.widget.LinearLayout;
import android.widget.TextView;

public class WelcomeActivity extends Activity {
  @Override
  protected void onCreate(Bundle state) {
    super.onCreate(state);
    LinearLayout col = Ui.column(this);
    col.addView(Ui.text(this, R.id.welcome_title, getString(R.string.welcome_title), 32));
    col.addView(Ui.text(this, R.id.welcome_sub, getString(R.string.welcome_sub), 18));
    col.addView(Ui.button(this, R.id.get_started, getString(R.string.get_started)), Ui.wide());
    TextView terms = Ui.text(this, R.id.terms, getString(R.string.terms), 14);
    terms.setTextColor(Color.rgb(0xD8, 0xD8, 0xD8)); // B11: light grey on white
    col.setBackgroundColor(Color.WHITE);
    ((TextView) col.findViewById(R.id.welcome_title)).setTextColor(Ui.INK);
    ((TextView) col.findViewById(R.id.welcome_sub)).setTextColor(Ui.INK);
    col.addView(terms);
    col.findViewById(R.id.get_started).setOnClickListener(v -> startActivity(new Intent(this, SignUpActivity.class)));
    setContentView(col);
  }
}
