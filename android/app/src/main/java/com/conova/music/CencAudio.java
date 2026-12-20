package com.conova.music;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import javax.crypto.Cipher;
import javax.crypto.spec.IvParameterSpec;
import javax.crypto.spec.SecretKeySpec;

// Local decryption of the standard CENC (AES-128-CTR) AAC container returned
// by Qishui's official playback grant. The content key stays in memory and is
// never written to disk or logged.
final class CencAudio {
    private static final int MAX_SAMPLES = 1024 * 1024;
    private static final int MAX_SAMPLE_BYTES = 32 * 1024 * 1024;

    private static final class Box {
        final int offset, size, header, content, end;
        final String type;
        Box(int offset, int size, int header, String type) {
            this.offset = offset;
            this.size = size;
            this.header = header;
            this.content = offset + header;
            this.end = offset + size;
            this.type = type;
        }
    }

    private static final class SampleRecord {
        byte[] iv;
        int[] clear;
        int[] encrypted;
    }

    private static final class Location {
        int offset, size;
    }

    private static final class StscEntry {
        final int firstChunk, samplesPerChunk;
        StscEntry(int firstChunk, int samplesPerChunk) {
            this.firstChunk = firstChunk;
            this.samplesPerChunk = samplesPerChunk;
        }
    }

    private CencAudio() {}

    static byte[] parseKey(String hex) throws IOException {
        if (hex == null || !hex.matches("[0-9a-fA-F]{32}")) throw new IOException("音频授权数据无效。");
        byte[] key = new byte[16];
        for (int index = 0; index < 16; index++) {
            key[index] = (byte) Integer.parseInt(hex.substring(index * 2, index * 2 + 2), 16);
        }
        return key;
    }

    private static IOException corrupt() {
        return new IOException("音频解密失败。");
    }

    private static int u16(byte[] data, int position) throws IOException {
        if (position < 0 || position + 2 > data.length) throw corrupt();
        return ((data[position] & 0xff) << 8) | (data[position + 1] & 0xff);
    }

    private static long u32(byte[] data, int position) throws IOException {
        if (position < 0 || position + 4 > data.length) throw corrupt();
        return ((long) (data[position] & 0xff) << 24)
            | ((long) (data[position + 1] & 0xff) << 16)
            | ((long) (data[position + 2] & 0xff) << 8)
            | (long) (data[position + 3] & 0xff);
    }

    private static Box readBox(byte[] data, int position, int end) throws IOException {
        if (position + 8 > end) return null;
        long size = u32(data, position);
        int header = 8;
        if (size == 1) {
            if (position + 16 > end) return null;
            long high = u32(data, position + 8), low = u32(data, position + 12);
            if (high != 0 || low > Integer.MAX_VALUE || low > end - position) return null;
            size = low;
            header = 16;
        } else if (size == 0) {
            size = end - position;
        }
        if (size < header || size > end - position) return null;
        String type = new String(data, position + 4, 4, StandardCharsets.ISO_8859_1);
        return new Box(position, (int) size, header, type);
    }

    private static List<Box> childBoxes(byte[] data, Box parent) throws IOException {
        List<Box> boxes = new ArrayList<>();
        int position = parent.content;
        while (position + 8 <= parent.end) {
            Box box = readBox(data, position, parent.end);
            if (box == null) throw corrupt();
            boxes.add(box);
            position = box.end;
        }
        return boxes;
    }

    private static Box childBox(byte[] data, Box parent, String type) throws IOException {
        int position = parent.content;
        while (position + 8 <= parent.end) {
            Box box = readBox(data, position, parent.end);
            if (box == null) return null;
            if (box.type.equals(type)) return box;
            position = box.end;
        }
        return null;
    }

    private static Box findDeep(byte[] data, String type, int start, int end, int depth) throws IOException {
        if (depth > 8) return null;
        int position = start;
        while (position + 8 <= end) {
            Box box = readBox(data, position, end);
            if (box == null) return null;
            if (box.type.equals(type)) return box;
            int childStart = -1;
            if (box.type.equals("stsd")) childStart = box.content + 8;
            else if (box.type.equals("enca") || box.type.equals("mp4a") || box.type.equals("alac") || box.type.equals("fLaC")) childStart = box.content + 28;
            else if (box.type.equals("moov") || box.type.equals("trak") || box.type.equals("mdia") || box.type.equals("minf")
                || box.type.equals("stbl") || box.type.equals("sinf") || box.type.equals("schi")) childStart = box.content;
            if (childStart >= 0 && childStart < box.end) {
                Box found = findDeep(data, type, childStart, box.end, depth + 1);
                if (found != null) return found;
            }
            position = box.end;
        }
        return null;
    }

    private static int tableCount(byte[] data, Box box, int entrySize) throws IOException {
        if (box.end - box.content < 8) return 0;
        long declared = u32(data, box.content + 4);
        long available = (box.end - box.content - 8) / entrySize;
        if (declared > available || declared > MAX_SAMPLES) throw corrupt();
        return (int) declared;
    }

    private static int[] parseStsz(byte[] data, Box box) throws IOException {
        if (box.end - box.content < 12) throw corrupt();
        long fixed = u32(data, box.content + 4);
        long declared = u32(data, box.content + 8);
        if (declared > MAX_SAMPLES) throw corrupt();
        int count = (int) declared;
        int[] sizes = new int[count];
        if (fixed != 0) {
            if (fixed > MAX_SAMPLE_BYTES) throw corrupt();
            for (int index = 0; index < count; index++) sizes[index] = (int) fixed;
        } else {
            if ((long) box.content + 12 + (long) count * 4 > box.end) throw corrupt();
            for (int index = 0; index < count; index++) {
                long size = u32(data, box.content + 12 + index * 4);
                if (size > MAX_SAMPLE_BYTES) throw corrupt();
                sizes[index] = (int) size;
            }
        }
        return sizes;
    }

    private static StscEntry[] parseStsc(byte[] data, Box box) throws IOException {
        int count = tableCount(data, box, 12);
        StscEntry[] entries = new StscEntry[count];
        for (int index = 0; index < count; index++) {
            int position = box.content + 8 + index * 12;
            long firstChunk = u32(data, position), samplesPerChunk = u32(data, position + 4);
            if (firstChunk > Integer.MAX_VALUE || samplesPerChunk > Integer.MAX_VALUE) throw corrupt();
            entries[index] = new StscEntry((int) firstChunk, (int) samplesPerChunk);
        }
        return entries;
    }

    private static int[] parseChunks(byte[] data, Box box, boolean wide) throws IOException {
        int entrySize = wide ? 8 : 4;
        int count = tableCount(data, box, entrySize);
        int[] chunks = new int[count];
        for (int index = 0; index < count; index++) {
            int position = box.content + 8 + index * entrySize;
            long offset;
            if (wide) {
                long high = u32(data, position), low = u32(data, position + 4);
                if (high != 0) throw corrupt();
                offset = low;
            } else offset = u32(data, position);
            if (offset > Integer.MAX_VALUE) throw corrupt();
            chunks[index] = (int) offset;
        }
        return chunks;
    }

    private static int tencIvSize(byte[] data, Box stsd) throws IOException {
        Box tenc = findDeep(data, "tenc", stsd.content + 8, stsd.end, 1);
        if (tenc == null || tenc.end - tenc.content < 8) return 8;
        int size = data[tenc.content + 7] & 0xff;
        return size == 16 ? 16 : 8;
    }

    private static SampleRecord[] parseSenc(byte[] data, Box box, int ivSize, int needed) throws IOException {
        if (box.end - box.content < 8) throw corrupt();
        long flags = u32(data, box.content) & 0xffffffL;
        boolean hasSubsamples = (flags & 2) != 0;
        long declared = u32(data, box.content + 4);
        if (declared < needed) throw corrupt();
        int position = box.content + 8;
        SampleRecord[] records = new SampleRecord[needed];
        for (int index = 0; index < needed; index++) {
            SampleRecord record = new SampleRecord();
            if (position + ivSize > box.end) throw corrupt();
            record.iv = new byte[ivSize];
            System.arraycopy(data, position, record.iv, 0, ivSize);
            position += ivSize;
            if (hasSubsamples) {
                if (position + 2 > box.end) throw corrupt();
                int count = u16(data, position);
                position += 2;
                if ((long) position + (long) count * 6 > box.end) throw corrupt();
                if (count > 0) {
                    record.clear = new int[count];
                    record.encrypted = new int[count];
                    for (int item = 0; item < count; item++) {
                        record.clear[item] = u16(data, position);
                        long encrypted = u32(data, position + 2);
                        if (encrypted > MAX_SAMPLE_BYTES) throw corrupt();
                        record.encrypted[item] = (int) encrypted;
                        position += 6;
                    }
                }
            }
            records[index] = record;
        }
        return records;
    }

    private static Location[] sampleLocations(int[] sizes, StscEntry[] stsc, int[] chunks) throws IOException {
        Location[] locations = new Location[sizes.length];
        if (sizes.length == 0) return locations;
        if (stsc.length == 0 || chunks.length == 0) throw corrupt();
        int index = 0, entryIndex = 0;
        for (int chunkIndex = 0; chunkIndex < chunks.length; chunkIndex++) {
            int chunkNumber = chunkIndex + 1;
            while (entryIndex + 1 < stsc.length && stsc[entryIndex + 1].firstChunk <= chunkNumber) entryIndex++;
            StscEntry entry = stsc[entryIndex];
            if (entry.firstChunk > chunkNumber || entry.samplesPerChunk == 0) throw corrupt();
            long offset = chunks[chunkIndex];
            for (int item = 0; item < entry.samplesPerChunk && index < sizes.length; item++, index++) {
                int size = sizes[index];
                if (offset > Integer.MAX_VALUE || offset + size > Integer.MAX_VALUE) throw corrupt();
                Location location = new Location();
                location.offset = (int) offset;
                location.size = size;
                locations[index] = location;
                offset += size;
            }
            if (index >= sizes.length && chunkIndex + 1 < chunks.length) throw corrupt();
        }
        if (index != sizes.length) throw corrupt();
        return locations;
    }

    private static void restoreFormat(byte[] data, Box stsd) throws IOException {
        int position = stsd.content + 8;
        while (position + 8 <= stsd.end) {
            Box entry = readBox(data, position, stsd.end);
            if (entry == null) return;
            if (entry.type.equals("enca")) {
                Box frma = findDeep(data, "frma", entry.content + 28, entry.end, 1);
                if (frma != null && frma.end - frma.content >= 4) {
                    System.arraycopy(data, frma.content, data, entry.offset + 4, 4);
                } else {
                    byte[] format = "mp4a".getBytes(StandardCharsets.ISO_8859_1);
                    System.arraycopy(format, 0, data, entry.offset + 4, 4);
                }
                return;
            }
            position = entry.end;
        }
    }

    private static void decryptSample(byte[] data, Location location, SampleRecord record, Cipher cipher, SecretKeySpec key) throws IOException {
        if (location.offset < 0 || location.size < 0 || location.offset + location.size > data.length) throw corrupt();
        byte[] iv = new byte[16];
        System.arraycopy(record.iv, 0, iv, 0, Math.min(16, record.iv.length));
        try {
            cipher.init(Cipher.DECRYPT_MODE, key, new IvParameterSpec(iv));
            if (record.clear == null) {
                byte[] plain = cipher.doFinal(data, location.offset, location.size);
                if (plain.length != location.size) throw corrupt();
                System.arraycopy(plain, 0, data, location.offset, plain.length);
                return;
            }
            int end = location.offset + location.size;
            int total = 0;
            int cursor = location.offset;
            for (int index = 0; index < record.clear.length && cursor < end; index++) {
                cursor += Math.min(record.clear[index], end - cursor);
                if (cursor >= end) break;
                int length = Math.min(record.encrypted[index], end - cursor);
                total += length;
                cursor += length;
            }
            if (total == 0) return;
            byte[] encrypted = new byte[total];
            int[] positions = new int[record.clear.length];
            int[] lengths = new int[record.clear.length];
            int copied = 0;
            cursor = location.offset;
            for (int index = 0; index < record.clear.length && cursor < end; index++) {
                cursor += Math.min(record.clear[index], end - cursor);
                if (cursor >= end) break;
                int length = Math.min(record.encrypted[index], end - cursor);
                if (length > 0) {
                    positions[index] = cursor;
                    lengths[index] = length;
                    System.arraycopy(data, cursor, encrypted, copied, length);
                    copied += length;
                }
                cursor += length;
            }
            byte[] plain = cipher.doFinal(encrypted, 0, copied);
            int source = 0;
            for (int index = 0; index < lengths.length; index++) {
                if (lengths[index] > 0) {
                    System.arraycopy(plain, source, data, positions[index], lengths[index]);
                    source += lengths[index];
                }
            }
        } catch (IOException error) {
            throw error;
        } catch (Exception error) {
            throw corrupt();
        }
    }

    static byte[] decrypt(byte[] encrypted, byte[] key) throws IOException {
        if (encrypted == null || key == null || key.length != 16) throw corrupt();
        byte[] data = encrypted.clone();
        Box moov = null;
        int position = 0;
        while (position + 8 <= data.length) {
            Box box = readBox(data, position, data.length);
            if (box == null) throw corrupt();
            if (box.type.equals("moov")) { moov = box; break; }
            position = box.end;
        }
        if (moov == null) throw corrupt();
        Cipher cipher;
        try { cipher = Cipher.getInstance("AES/CTR/NoPadding"); }
        catch (Exception error) { throw corrupt(); }
        SecretKeySpec keySpec = new SecretKeySpec(key, "AES");
        boolean anySenc = false;
        for (Box trak : childBoxes(data, moov)) {
            if (!trak.type.equals("trak")) continue;
            Box mdia = childBox(data, trak, "mdia");
            Box minf = mdia != null ? childBox(data, mdia, "minf") : null;
            Box stbl = minf != null ? childBox(data, minf, "stbl") : null;
            if (stbl == null) throw corrupt();
            Box stsz = childBox(data, stbl, "stsz");
            if (stsz == null) throw corrupt();
            int[] sizes = parseStsz(data, stsz);
            Box senc = childBox(data, stbl, "senc");
            Box stsd = childBox(data, stbl, "stsd");
            if (senc == null) continue;
            anySenc = true;
            if (stsd == null) throw corrupt();
            SampleRecord[] records = parseSenc(data, senc, tencIvSize(data, stsd), sizes.length);
            Location[] locations;
            if (sizes.length == 0) locations = new Location[0];
            else {
                Box stsc = childBox(data, stbl, "stsc");
                Box co64 = childBox(data, stbl, "co64");
                Box stco = childBox(data, stbl, "stco");
                if (stsc == null || (co64 == null && stco == null)) throw corrupt();
                locations = sampleLocations(sizes, parseStsc(data, stsc), parseChunks(data, co64 != null ? co64 : stco, co64 != null));
            }
            for (int index = 0; index < locations.length; index++) {
                decryptSample(data, locations[index], records[index], cipher, keySpec);
            }
            restoreFormat(data, stsd);
        }
        if (!anySenc) throw corrupt();
        return data;
    }
}
