package com.conova.music;

import static org.junit.Assert.*;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import javax.crypto.Cipher;
import javax.crypto.spec.IvParameterSpec;
import javax.crypto.spec.SecretKeySpec;
import org.junit.Test;

public class CencAudioTest {
    private static final byte[] KEY = new byte[]{
        0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77,
        (byte) 0x88, (byte) 0x99, (byte) 0xaa, (byte) 0xbb,
        (byte) 0xcc, (byte) 0xdd, (byte) 0xee, (byte) 0xff
    };

    private static byte[] concat(byte[]... parts) {
        ByteArrayOutputStream output = new ByteArrayOutputStream();
        for (byte[] part : parts) output.write(part, 0, part.length);
        return output.toByteArray();
    }

    private static byte[] u32(long value) {
        return new byte[]{(byte) (value >>> 24), (byte) (value >>> 16), (byte) (value >>> 8), (byte) value};
    }

    private static byte[] u16(int value) {
        return new byte[]{(byte) (value >>> 8), (byte) value};
    }

    private static byte[] box(String type, byte[]... parts) {
        byte[] body = concat(parts);
        return concat(u32(8 + body.length), type.getBytes(StandardCharsets.ISO_8859_1), body);
    }

    private static byte[] fullBox(String type, int flags, byte[]... parts) {
        byte[] head = new byte[]{0, (byte) (flags >>> 16), (byte) (flags >>> 8), (byte) flags};
        List<byte[]> all = new ArrayList<>();
        all.add(head);
        for (byte[] part : parts) all.add(part);
        return box(type, all.toArray(new byte[0][]));
    }

    private static byte[] encrypt(byte[] plain, byte[] iv8, int[] clears, int[] encrypted) throws Exception {
        byte[] iv = new byte[16];
        System.arraycopy(iv8, 0, iv, 0, 8);
        Cipher cipher = Cipher.getInstance("AES/CTR/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, new SecretKeySpec(KEY, "AES"), new IvParameterSpec(iv));
        if (clears == null) return cipher.doFinal(plain);
        byte[] output = plain.clone();
        int position = 0;
        for (int index = 0; index < clears.length && position < plain.length; index++) {
            position += Math.min(clears[index], plain.length - position);
            if (position >= plain.length) break;
            int length = Math.min(encrypted[index], plain.length - position);
            byte[] part = cipher.update(plain, position, length);
            System.arraycopy(part, 0, output, position, length);
            position += length;
        }
        cipher.doFinal();
        return output;
    }

    private static byte[] fixture(boolean subsamples, byte[][] expected) throws Exception {
        byte[][] plains = new byte[][]{
            "first-aac-frame".getBytes(StandardCharsets.ISO_8859_1),
            "second-frame-data-12345".getBytes(StandardCharsets.ISO_8859_1),
            new byte[]{0, 1, 2, 3, 4, 5, 6, 7}
        };
        byte[][] ivs = new byte[][]{
            new byte[]{10, 0, 0, 0, 0, 0, 0, 1},
            new byte[]{10, 0, 0, 0, 0, 0, 0, 2},
            new byte[]{10, 0, 0, 0, 0, 0, 0, 3}
        };
        int[][] clears = subsamples ? new int[][]{null, new int[]{4, 3}, null} : new int[][]{null, null, null};
        int[][] encrypted = subsamples ? new int[][]{null, new int[]{6, 2}, null} : new int[][]{null, null, null};
        ByteArrayOutputStream payload = new ByteArrayOutputStream();
        for (int index = 0; index < plains.length; index++) {
            expected[index] = plains[index];
            byte[] part = encrypt(plains[index], ivs[index], clears[index], encrypted[index]);
            payload.write(part, 0, part.length);
        }

        byte[] tenc = box("tenc", new byte[]{0, 0, 0, 0, 0, 0, 1, 8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0});
        byte[] frma = box("frma", "mp4a".getBytes(StandardCharsets.ISO_8859_1));
        byte[] schm = box("schm", new byte[]{0, 0, 0, 0}, "cenc".getBytes(StandardCharsets.ISO_8859_1), new byte[]{0, 1, 0, 0});
        byte[] sinf = box("sinf", frma, schm, box("schi", tenc));
        byte[] entry = box("enca", new byte[28], box("esds", new byte[4]), sinf);
        byte[] stsd = fullBox("stsd", 0, u32(1), entry);

        ByteArrayOutputStream sizes = new ByteArrayOutputStream();
        sizes.write(u32(plains.length), 0, 4);
        for (byte[] plain : plains) sizes.write(u32(plain.length), 0, 4);
        byte[] stsz = fullBox("stsz", 0, u32(0), sizes.toByteArray());
        byte[] stsc = fullBox("stsc", 0, u32(1), u32(1), u32(plains.length), u32(1));

        ByteArrayOutputStream sencBody = new ByteArrayOutputStream();
        sencBody.write(u32(ivs.length), 0, 4);
        for (int index = 0; index < ivs.length; index++) {
            sencBody.write(ivs[index], 0, 8);
            if (subsamples) {
                int[] ruleClears = clears[index] == null ? new int[0] : clears[index];
                int[] ruleEncrypted = encrypted[index] == null ? new int[0] : encrypted[index];
                sencBody.write(u16(ruleClears.length), 0, 2);
                for (int item = 0; item < ruleClears.length; item++) {
                    sencBody.write(u16(ruleClears[item]), 0, 2);
                    sencBody.write(u32(ruleEncrypted[item]), 0, 4);
                }
            }
        }
        byte[] senc = fullBox("senc", subsamples ? 2 : 0, sencBody.toByteArray());

        byte[] ftyp = box("ftyp", "M4A ".getBytes(StandardCharsets.ISO_8859_1), new byte[4], "M4A mp42isom".getBytes(StandardCharsets.ISO_8859_1));
        byte[] probe = fullBox("stco", 0, u32(1), u32(0));
        byte[] probeMoov = box("moov", box("trak", box("mdia", box("minf", box("stbl", stsd, stsz, stsc, probe, senc)))));
        int mdatOffset = ftyp.length + probeMoov.length + 8;
        byte[] stco = fullBox("stco", 0, u32(1), u32(mdatOffset));
        byte[] moov = box("moov", box("trak", box("mdia", box("minf", box("stbl", stsd, stsz, stsc, stco, senc)))));
        assertEquals(probeMoov.length, moov.length);
        return concat(ftyp, moov, box("mdat", payload.toByteArray()));
    }

    @Test public void parsesStrictContentKeysOnly() throws Exception {
        assertArrayEquals(KEY, CencAudio.parseKey("00112233445566778899aabbccddeeff"));
        for (String invalid : new String[]{null, "", "0011", "zz112233445566778899aabbccddeeff", "00112233445566778899aabbccddeeff00"}) {
            try {
                CencAudio.parseKey(invalid);
                fail("accepted " + invalid);
            } catch (IOException expected) {
                // expected
            }
        }
    }

    @Test public void decryptsSamplesAndRestoresMp4aFormat() throws Exception {
        byte[][] expected = new byte[3][];
        byte[] encrypted = fixture(false, expected);
        byte[] decrypted = CencAudio.decrypt(encrypted, KEY);
        assertEquals(encrypted.length, decrypted.length);
        String text = new String(decrypted, StandardCharsets.ISO_8859_1);
        int stsd = text.indexOf("stsd");
        assertEquals("mp4a", text.substring(stsd + 16, stsd + 20));
        int mdat = text.indexOf("mdat");
        assertTrue(mdat > 0);
        byte[] payload = new byte[expected[0].length + expected[1].length + expected[2].length];
        int cursor = 0;
        for (byte[] part : expected) {
            System.arraycopy(part, 0, payload, cursor, part.length);
            cursor += part.length;
        }
        for (int index = 0; index < payload.length; index++) {
            assertEquals(payload[index], decrypted[mdat + 4 + index]);
        }
    }

    @Test public void supportsClearAndEncryptedSubsamples() throws Exception {
        byte[][] expected = new byte[3][];
        byte[] encrypted = fixture(true, expected);
        byte[] decrypted = CencAudio.decrypt(encrypted, KEY);
        int mdat = new String(decrypted, StandardCharsets.ISO_8859_1).indexOf("mdat");
        int cursor = mdat + 4;
        for (byte[] part : expected) {
            for (int index = 0; index < part.length; index++) assertEquals(part[index], decrypted[cursor + index]);
            cursor += part.length;
        }
    }

    @Test public void rejectsInvalidKeysAndCorruptContainers() {
        byte[][] expected = new byte[3][];
        try {
            fixture(false, expected);
        } catch (Exception error) {
            fail(error.toString());
        }
        try {
            CencAudio.decrypt(new byte[]{0, 0, 0, 8, 'f', 't', 'y', 'p'}, KEY);
            fail("accepted a file without moov");
        } catch (IOException expectedError) {
            // expected
        }
        try {
            CencAudio.decrypt(new byte[0], new byte[15]);
            fail("accepted a short key");
        } catch (IOException expectedError) {
            // expected
        }
    }
}
