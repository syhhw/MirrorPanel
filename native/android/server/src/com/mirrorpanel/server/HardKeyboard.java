package com.mirrorpanel.server;

import android.system.Os;
import android.system.OsConstants;
import android.system.StructPollfd;
import java.io.FileDescriptor;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ThreadLocalRandom;

/**
 * While the PC mirrors the phone, the phone sees a keyboard plugged in, as with a USB keyboard:
 * the on-screen keyboard then hides itself and the PC keyboard is the only one. The device only
 * announces itself; the typed keys are injected as before. Closing it, or the server dying, unplugs
 * it.
 *
 * <p>Gboard does the hiding, not Android (the Moto G84 on Android 15 keeps its configuration at
 * "no keys" even for a USB-bus device), and Gboard keeps a list, by device name, of keyboards for
 * which the person chose "show the on-screen keyboard" from its floating button. A name on that list
 * shows the on-screen keyboard forever, whatever MirrorPanel's preference says, so each plug gets a
 * new name: that choice then lasts one session. Android's descriptor stays the same across names
 * (the fixed uniq, and a product id: with vendor and product both 0 the name goes into it), so the
 * "keyboard configured" notification and the layout chosen in Android's settings come only once.
 */
final class HardKeyboard implements AutoCloseable {

    private static final int UHID_CREATE2 = 11,
        UHID_DESTROY = 1;
    private static final short BUS_VIRTUAL = 0x06;
    /** The standard boot keyboard from the HID specification, appendix B.1. */
    private static final byte[] DESCRIPTOR = bytes(
        0x05,
        0x01,
        0x09,
        0x06,
        0xa1,
        0x01,
        0x05,
        0x07,
        0x19,
        0xe0,
        0x29,
        0xe7,
        0x15,
        0x00,
        0x25,
        0x01,
        0x75,
        0x01,
        0x95,
        0x08,
        0x81,
        0x02,
        0x95,
        0x01,
        0x75,
        0x08,
        0x81,
        0x01,
        0x95,
        0x05,
        0x75,
        0x01,
        0x05,
        0x08,
        0x19,
        0x01,
        0x29,
        0x05,
        0x91,
        0x02,
        0x95,
        0x01,
        0x75,
        0x03,
        0x91,
        0x01,
        0x95,
        0x06,
        0x75,
        0x08,
        0x15,
        0x00,
        0x25,
        0x65,
        0x05,
        0x07,
        0x19,
        0x00,
        0x29,
        0x65,
        0x81,
        0x00,
        0xc0
    );

    private static final int UHID_GET_REPORT = 9,
        UHID_GET_REPORT_REPLY = 10;
    private static final int UHID_SET_REPORT = 13,
        UHID_SET_REPORT_REPLY = 14;

    private final FileDescriptor fd;
    private final Thread events;
    private volatile boolean open = true;

    private HardKeyboard(FileDescriptor fd) {
        this.fd = fd;
        events = new Thread(this::answerEvents, "keyboard-events");
        events.setDaemon(true);
        events.start();
    }

    /** The plugged-in keyboard, or null when the phone does not allow it; typing works either way. */
    static HardKeyboard plug() {
        FileDescriptor fd = null;
        try {
            fd = Os.open("/dev/uhid", OsConstants.O_RDWR | OsConstants.O_NONBLOCK, 0);
            write(fd, create());
            return new HardKeyboard(fd);
        } catch (Exception e) {
            System.err.println("HARD_KEYBOARD_UNAVAILABLE " + e.getClass().getSimpleName());
            if (fd != null) try {
                Os.close(fd);
            } catch (Exception ignored) {}
            return null;
        }
    }

    /**
     * Reads the kernel's notices. A report request must get an answer or the asking side waits 5 s:
     * this keyboard has no reports to give, so each one is refused at once. The read wakes every
     * 200 ms to notice close(), so the fd is never closed under a blocked read.
     */
    private void answerEvents() {
        byte[] buffer = new byte[4380];
        StructPollfd poll = new StructPollfd();
        poll.fd = fd;
        poll.events = (short) OsConstants.POLLIN;
        try {
            while (open) {
                if (Os.poll(new StructPollfd[] { poll }, 200) <= 0) continue;
                int size = Os.read(fd, buffer, 0, buffer.length);
                if (size < 8) continue;
                ByteBuffer event = ByteBuffer.wrap(buffer, 0, size).order(ByteOrder.nativeOrder());
                int type = event.getInt();
                int id = event.getInt();
                if (type == UHID_GET_REPORT) reply(UHID_GET_REPORT_REPLY, id, true);
                else if (type == UHID_SET_REPORT) reply(UHID_SET_REPORT_REPLY, id, false);
            }
        } catch (Exception ignored) {}
    }

    private synchronized void reply(int type, int id, boolean withSize) throws Exception {
        if (!open) return;
        ByteBuffer answer = ByteBuffer.allocate(withSize ? 12 : 10).order(ByteOrder.nativeOrder());
        answer
            .putInt(type)
            .putInt(id)
            .putShort((short) OsConstants.EIO);
        if (withSize) answer.putShort((short) 0);
        write(fd, answer.array());
    }

    @Override
    public void close() {
        synchronized (this) {
            if (!open) return;
            open = false;
            try {
                write(fd, ByteBuffer.allocate(4).order(ByteOrder.nativeOrder()).putInt(UHID_DESTROY).array());
            } catch (Exception ignored) {}
        }
        try {
            events.join(500);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
        try {
            Os.close(fd);
        } catch (Exception ignored) {}
    }

    /** struct uhid_event with a uhid_create2_req, packed, sized to this descriptor. */
    private static byte[] create() {
        ByteBuffer event = ByteBuffer.allocate(280 + DESCRIPTOR.length).order(ByteOrder.nativeOrder());
        event.putInt(UHID_CREATE2);
        event.put(
            padded(
                "MirrorPanel keyboard " + Integer.toHexString(ThreadLocalRandom.current().nextInt(0x100000, 0x1000000)),
                128
            )
        );
        event.put(new byte[64]); // phys
        event.put(padded("mirrorpanel-pc-keyboard", 64)); // uniq
        event.putShort((short) DESCRIPTOR.length);
        event.putShort(BUS_VIRTUAL);
        event.putInt(0); // vendor
        event.putInt(1); // product: not 0, so Android leaves the name out of the descriptor
        event.putInt(0); // version
        event.putInt(0); // country
        event.put(DESCRIPTOR);
        return event.array();
    }

    private static void write(FileDescriptor fd, byte[] data) throws Exception {
        if (Os.write(fd, data, 0, data.length) != data.length) throw new IllegalStateException("Short uhid write");
    }

    private static byte[] padded(String text, int size) {
        byte[] value = new byte[size];
        byte[] raw = text.getBytes(StandardCharsets.UTF_8);
        System.arraycopy(raw, 0, value, 0, Math.min(raw.length, size - 1));
        return value;
    }

    private static byte[] bytes(int... values) {
        byte[] result = new byte[values.length];
        for (int i = 0; i < values.length; i++) result[i] = (byte) values[i];
        return result;
    }
}
