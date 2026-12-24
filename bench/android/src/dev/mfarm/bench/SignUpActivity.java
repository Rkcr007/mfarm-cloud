package dev.mfarm.bench;

import android.app.Activity;
import android.content.Intent;
import android.os.Bundle;
import android.text.InputType;
import android.widget.EditText;
import android.widget.LinearLayout;

public class SignUpActivity extends Activity {
  @Override
  protected void onCreate(Bundle state) {
    super.onCreate(state);
    LinearLayout col = Ui.column(this);
    col.addView(Ui.text(this, R.id.signup_title, getString(R.string.signup_title), 26));
    EditText name = new EditText(this);
    name.setId(R.id.name);
    name.setHint(getString(R.string.your_name));
    name.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PERSON_NAME);
    col.addView(name, Ui.wide());
    EditText email = new EditText(this);
    email.setId(R.id.email);
    email.setHint(getString(R.string.email));
    email.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS);
    col.addView(email, Ui.wide());
    col.addView(Ui.button(this, R.id.create, getString(R.string.create)), Ui.wide());
    col.findViewById(R.id.create).setOnClickListener(v -> {
      String typed = name.getText().toString().trim();
      // B01: the initial is taken before the name is checked. An empty name throws, and the app dies.
      String initial = String.valueOf(typed.charAt(0)).toUpperCase();
      Ui.userName = initial + typed.substring(1);
      startActivity(new Intent(this, PantryActivity.class));
      finish();
    });
    setContentView(col);
  }
}
