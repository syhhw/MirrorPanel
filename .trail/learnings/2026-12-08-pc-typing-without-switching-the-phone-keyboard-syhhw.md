---
title: PC typing without switching the phone keyboard
author: Syhhw
date: 2026-12-08
branch: new
touches:
  - native/android/server/src/com/mirrorpanel/server/TextInput.java
  - native/android/server/src/com/mirrorpanel/server/Main.java
  - native/android/companion/AndroidManifest.xml
  - native/src/session.ts
---

## Decided
- The user rejected the Companion IME (MirrorInput) being set as the phone's keyboard every session ("o Vysor não é assim"); PC typing also failed intermittently with it. The IME is removed from the APK. Vysor's own IME is installed on the test phone but never selected.
- The server (uid shell) types text as key presses from KeyCharacterMap VIRTUAL_KEYBOARD. Accents go as the dead key plus the letter (NFD). Emoji, other scripts, lone combining marks and PC pastes (Ctrl+V and the Paste button, `paste: true`) go through IClipboard.setPrimaryClip by reflection plus KEYCODE_PASTE.
- Keys and text run in order on one "keyboard" thread; touches queue behind it only while keys are pending, so a click cannot move focus before queued letters land.
- A phone still on the old `com.mirrorpanel.companion/.MirrorInput` gets the person's keyboard back at session start.
- The user wants only the PC keyboard while mirroring (Gboard on screen "não faz sentido") but asked for a choice: Preferences "Digitar só pelo teclado do PC" (hidePhoneKeyboard, default on). On, the server creates a UHID boot keyboard (/dev/uhid; shell is in group uhid) so Android sees a physical keyboard and hides the on-screen one (secure show_ime_with_hard_keyboard=0); off, nothing is plugged, as in Vysor. Toggling applies live through the `phone-keyboard` control, which only the main process may send.
- Gboard stays the active IME in both modes and sees (and learns from) what the PC types; only the removed MirrorInput kept it out.

## Tried and ruled out
- Injecting keys ASYNC: Gboard dropped dead keys ("você" arrived as "voce"). Every key with INJECT_INPUT_EVENT_MODE_WAIT_FOR_FINISH (2) fixed it.
- Accents through the clipboard: correct text, but Android 12+ shows "<app> colou conteúdo da sua área de transferência" for each accented letter, plus the clipboard chip. Clipboard only for what no key can type.
- Ctrl+V for the clipboard path reordered against Gboard-typed keys and repeated letters ("vvocê"). KEYCODE_PASTE with 80 ms settle on each side works.
- No pause after Backspace: Gboard reports it handled before applying it, so the next letter could be deleted instead ("olámundo" -> "olá undo"). The next letter waits 60 ms after an editing key; repeated Backspace does not wait.

## Watch out
- Gboard does the hiding, not Android: on the Moto G84 (Android 15) `am get-config` stays `nokeys` with the UHID keyboard plugged, even on BUS_USB. Gboard's floating button can turn on "show the on-screen keyboard" for a keyboard, and Gboard saves that by device name (`show_vk_devices_names` in `dumpsys activity service com.google.android.inputmethod.latin/...`); after that the preference did nothing ("não funciona"). Each plug now gets a new name, "MirrorPanel keyboard <hex>". A fixed uniq and product=1 keep Android's descriptor stable, since with vendor and product both 0 EventHub puts the name into it, and a new descriptor shows "Dispositivo ... configurado" on every plug.
- IMEs that go by Android's configuration rather than their own detection (maybe Samsung Keyboard) will not hide while the configuration says `nokeys`. Untested.
- Plugging or unplugging the UHID keyboard is a keyboard configuration change: apps without configChanges keyboard|keyboardHidden are recreated (the test fixture clears its field in onCreate). Gboard still shows a small floating button with a physical keyboard.
- UHID GET_REPORT/SET_REPORT must be answered or the asker waits 5 s; the reader polls every 200 ms so close() never races a blocked read.
- Verified only on Moto G84, Android 15, Gboard: exact text over many burst-speed runs with accents, ç, symbols, CJK, emoji, Enter, Backspace, arrows and multi-line paste. Other keyboards (Samsung, SwiftKey) and Chrome/WebView fields are untested.
- The text ACK only means the keys were injected, not that a field accepted them.
- The phone has a user 11: `pm list packages` without `--user 0` fails as shell. The clipboard uses ActivityManager.getCurrentUser().
