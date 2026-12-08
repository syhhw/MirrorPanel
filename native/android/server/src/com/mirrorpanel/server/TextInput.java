package com.mirrorpanel.server;

import android.content.ClipData;
import android.os.IBinder;
import android.os.PersistableBundle;
import android.os.SystemClock;
import android.view.InputEvent;
import android.view.KeyCharacterMap;
import android.view.KeyEvent;
import java.lang.reflect.Method;
import java.text.Normalizer;

/**
 * The PC keyboard on the phone. Text is typed as key presses, the way a USB keyboard's would be,
 * so the phone keeps its own keyboard selected: accented letters go as the accent's dead key and
 * the letter (´ then e = é). What no key types (emoji, other scripts, a lone combining mark) and
 * pastes from the PC go through the phone's clipboard and the paste key. Nothing is normalized.
 *
 * <p>Each key waits until the phone has handled it. Sent without waiting, the phone's keyboard app
 * (Gboard on the Moto G84, Android 15) loses dead keys, so "você" arrived as "voce".
 */
final class TextInput {

    interface Injector {
        boolean inject(InputEvent event, int mode) throws Exception;
    }

    /** InputManager.INJECT_INPUT_EVENT_MODE_WAIT_FOR_FINISH. */
    private static final int WAIT_FOR_FINISH = 2;
    private static final int KEYCODE_PASTE = 279;
    private static final long SETTLE_MS = 80;
    /**
     * Gboard reports Backspace, Enter and arrows as handled before it applies them: the next
     * letter could land first and be the one deleted ("olámundo" became "olá undo").
     */
    private static final long KEY_SETTLE_MS = 60;

    private final Injector injector;
    private final KeyCharacterMap keys = KeyCharacterMap.load(KeyCharacterMap.VIRTUAL_KEYBOARD);
    private long lastKey, lastEditKey;
    private Object clipboard;
    private Method setClip;

    TextInput(Injector injector) {
        this.injector = injector;
    }

    /** Enter, Backspace, arrows and the navigation buttons, in order with the typed text. */
    void key(int code) throws Exception {
        if (code < 0 || code > 400) throw new IllegalArgumentException("Invalid keycode");
        long now = SystemClock.uptimeMillis();
        send(new KeyEvent(now, now, KeyEvent.ACTION_DOWN, code, 0));
        send(new KeyEvent(now, now, KeyEvent.ACTION_UP, code, 0));
        lastKey = lastEditKey = SystemClock.uptimeMillis();
    }

    /** Waits until this long after the given moment; Stop interrupts the wait. */
    private static void settle(long since, long ms) throws InterruptedException {
        long left = since + ms - SystemClock.uptimeMillis();
        if (left > 0) Thread.sleep(left);
    }

    void type(String text, boolean paste) throws Exception {
        // Only a letter after an editing key waits: held Backspace still repeats at full speed.
        settle(lastEditKey, KEY_SETTLE_MS);
        if (paste) {
            this.paste(text);
            return;
        }
        StringBuilder unkeyed = new StringBuilder();
        for (int i = 0; i < text.length(); ) {
            int point = text.codePointAt(i);
            int size = Character.charCount(point);
            KeyEvent[] events = size == 1 ? events(text.charAt(i)) : null;
            if (events == null) unkeyed.appendCodePoint(point);
            else {
                if (unkeyed.length() > 0) {
                    this.paste(unkeyed.toString());
                    unkeyed.setLength(0);
                }
                for (KeyEvent event : events) send(KeyEvent.changeTimeRepeat(event, SystemClock.uptimeMillis(), 0));
                lastKey = SystemClock.uptimeMillis();
            }
            i += size;
        }
        if (unkeyed.length() > 0) this.paste(unkeyed.toString());
    }

    /** The key presses that type this character, or null when it needs the clipboard. */
    private KeyEvent[] events(char c) {
        // A lone mark would be a dead key, and join whatever comes next instead of the letter before.
        if (Character.getType(c) == Character.NON_SPACING_MARK) return null;
        KeyEvent[] direct = keys.getEvents(new char[] { c });
        if (direct != null) return direct;
        String parts = Normalizer.normalize(String.valueOf(c), Normalizer.Form.NFD);
        if (parts.length() != 2 || Character.getType(parts.charAt(1)) != Character.NON_SPACING_MARK) return null;
        // Android composes the dead key and the letter back into this same character.
        return keys.getEvents(new char[] { parts.charAt(1), parts.charAt(0) });
    }

    /**
     * Gboard reads the clipboard through a listener and keeps the word being typed: a paste right
     * next to a key got the previous clipboard or repeated a letter ("vvocê"). It gets a moment on
     * each side.
     */
    private void paste(String text) throws Exception {
        settle(lastKey, SETTLE_MS);
        setClipboard(text);
        Thread.sleep(SETTLE_MS);
        long now = SystemClock.uptimeMillis();
        send(new KeyEvent(now, now, KeyEvent.ACTION_DOWN, KEYCODE_PASTE, 0));
        send(new KeyEvent(now, now, KeyEvent.ACTION_UP, KEYCODE_PASTE, 0));
        lastKey = SystemClock.uptimeMillis();
        Thread.sleep(SETTLE_MS);
    }

    private void send(InputEvent event) throws Exception {
        // Stop interrupts this thread: nothing more reaches the phone after it.
        if (Thread.interrupted()) throw new InterruptedException();
        if (!injector.inject(event, WAIT_FOR_FINISH)) throw new IllegalStateException("Android refused the key");
    }

    private void setClipboard(String text) throws Exception {
        if (clipboard == null) {
            IBinder binder = (IBinder) Class.forName("android.os.ServiceManager")
                .getMethod("getService", String.class)
                .invoke(null, "clipboard");
            Object service = Class.forName("android.content.IClipboard$Stub")
                .getMethod("asInterface", IBinder.class)
                .invoke(null, binder);
            for (Method method : service.getClass().getMethods())
                if (
                    method.getName().equals("setPrimaryClip") &&
                    method.getParameterTypes().length > 0 &&
                    method.getParameterTypes()[0] == ClipData.class
                ) setClip = method;
            if (setClip == null) throw new NoSuchMethodException("setPrimaryClip");
            clipboard = service;
        }
        // Over the versions: (clip, package, userId), then an attributionTag before userId, then a
        // deviceId after it. Strings and ints are filled in that order whatever the shape.
        Class<?>[] types = setClip.getParameterTypes();
        Object[] args = new Object[types.length];
        int strings = 0,
            ints = 0;
        for (int i = 0; i < types.length; i++) {
            if (types[i] == ClipData.class) args[i] = clip(text);
            else if (types[i] == String.class) args[i] = strings++ == 0 ? "com.android.shell" : null;
            else if (types[i] == int.class) args[i] = ints++ == 0 ? foregroundUser() : 0;
            else throw new NoSuchMethodException("setPrimaryClip " + types[i]);
        }
        setClip.invoke(clipboard, args);
    }

    /** Marked sensitive, so Android 13+ does not show a pasted password in its clipboard preview. */
    private static ClipData clip(String text) {
        ClipData clip = ClipData.newPlainText(null, text);
        PersistableBundle extras = new PersistableBundle();
        extras.putBoolean("android.content.extra.IS_SENSITIVE", true);
        clip.getDescription().setExtras(extras);
        return clip;
    }

    /** The paste key reaches the user on screen, which may be a secondary user, not the owner. */
    private static int foregroundUser() {
        try {
            return (Integer) Class.forName("android.app.ActivityManager").getMethod("getCurrentUser").invoke(null);
        } catch (ReflectiveOperationException | RuntimeException e) {
            return 0;
        }
    }
}
