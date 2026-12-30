package io.github.gmy977.soundshell.core

import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.charset.StandardCharsets

/**
 * Pure-Kotlin ISO BMFF tag injector.
 * Injects M4A brand + UTF-8 metadata (title, artist, album) + JPEG/PNG cover art
 * into an existing .m4a without modifying a single byte of audio payload (mdat).
 * Streams mdat directly on disk so even large files use minimal RAM.
 */
object Mp4TagInjector {

    data class TagMetadata(
        val title: String = "",
        val artist: String = "",
        val album: String = "",
        val coverBytes: ByteArray? = null,
        val coverMime: String = "image/jpeg",
    )

    private data class BoxRef(
        val type: String,
        val start: Long,
        val headerSize: Int,
        val size: Long,
    ) {
        val bodyStart: Long get() = start + headerSize
        val end: Long get() = start + size
    }

    private data class MemBox(
        val type: String,
        val start: Int,
        val headerSize: Int,
        val size: Int,
    ) {
        val bodyStart: Int get() = start + headerSize
        val end: Int get() = start + size
    }

    private val FOURCC_NAM = byteArrayOf(0xA9.toByte(), 'n'.code.toByte(), 'a'.code.toByte(), 'm'.code.toByte())
    private val FOURCC_ART = byteArrayOf(0xA9.toByte(), 'A'.code.toByte(), 'R'.code.toByte(), 'T'.code.toByte())
    private val FOURCC_ALB = byteArrayOf(0xA9.toByte(), 'a'.code.toByte(), 'l'.code.toByte(), 'b'.code.toByte())
    private val FOURCC_TOO = byteArrayOf(0xA9.toByte(), 't'.code.toByte(), 'o'.code.toByte(), 'o'.code.toByte())
    private val FOURCC_COVR = ascii("covr")

    fun injectTags(inputFile: File, outputFile: File, meta: TagMetadata) {
        RandomAccessFile(inputFile, "r").use { raf ->
            val fileLen = raf.length()
            val topBoxes = parseTopLevelBoxes(raf, fileLen)
            val moovRef = topBoxes.firstOrNull { it.type == "moov" }
                ?: throw IllegalArgumentException("输入 M4A 缺少 moov 索引头")

            // Read moov into memory (small metadata tree)
            if (moovRef.size > 32L * 1024 * 1024) {
                throw IllegalArgumentException("moov 索引过大，无法安全写入标签")
            }
            val oldMoovBytes = ByteArray(moovRef.size.toInt())
            raf.seek(moovRef.start)
            raf.readFully(oldMoovBytes)

            val newFtyp = buildM4aFtyp()
            val newUdta = buildUdta(meta)
            val rebuiltMoov = rebuildMoovWithUdta(oldMoovBytes, newUdta)

            // Compute exact new positions of every top-level box
            val oldStarts = LongArray(topBoxes.size)
            val oldEnds = LongArray(topBoxes.size)
            val newStarts = LongArray(topBoxes.size)
            var cursor = 0L
            for (i in topBoxes.indices) {
                val b = topBoxes[i]
                oldStarts[i] = b.start
                oldEnds[i] = b.end
                newStarts[i] = cursor
                cursor += when (b.type) {
                    "ftyp" -> newFtyp.size.toLong()
                    "moov" -> rebuiltMoov.size.toLong()
                    else -> b.size
                }
            }

            // Shift stco / co64 chunk offsets if any payload box moved
            patchChunkOffsets(rebuiltMoov) { oldOffset ->
                var mapped = oldOffset
                for (i in topBoxes.indices) {
                    if (oldOffset >= oldStarts[i] && oldOffset < oldEnds[i]) {
                        mapped = oldOffset + (newStarts[i] - oldStarts[i])
                        break
                    }
                }
                mapped
            }

            // Stream boxes in order into outputFile
            FileOutputStream(outputFile).use { fos ->
                val copyBuf = ByteArray(64 * 1024)
                for (b in topBoxes) {
                    when (b.type) {
                        "ftyp" -> fos.write(newFtyp)
                        "moov" -> fos.write(rebuiltMoov)
                        else -> {
                            raf.seek(b.start)
                            var remaining = b.size
                            while (remaining > 0) {
                                val toRead = minOf(copyBuf.size.toLong(), remaining).toInt()
                                val n = raf.read(copyBuf, 0, toRead)
                                if (n <= 0) break
                                fos.write(copyBuf, 0, n)
                                remaining -= n
                            }
                        }
                    }
                }
            }
        }
    }

    private fun parseTopLevelBoxes(raf: RandomAccessFile, fileLen: Long): List<BoxRef> {
        val list = mutableListOf<BoxRef>()
        val hdr = ByteArray(16)
        var pos = 0L
        while (pos + 8 <= fileLen) {
            raf.seek(pos)
            raf.readFully(hdr, 0, 8)
            var size = readU32(hdr, 0)
            val type = String(hdr, 4, 4, StandardCharsets.US_ASCII)
            var headerSize = 8
            if (size == 1L) {
                if (pos + 16 > fileLen) break
                raf.readFully(hdr, 8, 8)
                size = readU64(hdr, 8)
                headerSize = 16
            } else if (size == 0L) {
                size = fileLen - pos
            }
            if (size < headerSize || pos + size > fileLen) break
            list.add(BoxRef(type, pos, headerSize, size))
            pos += size
        }
        return list
    }

    private fun parseMemBoxes(data: ByteArray, start: Int, end: Int): List<MemBox> {
        val list = mutableListOf<MemBox>()
        var pos = start
        while (pos + 8 <= end) {
            var size = readU32(data, pos)
            val type = String(data, pos + 4, 4, StandardCharsets.US_ASCII)
            var headerSize = 8
            if (size == 1L) {
                if (pos + 16 > end) break
                size = readU64(data, pos + 8)
                headerSize = 16
            } else if (size == 0L) {
                size = (end - pos).toLong()
            }
            if (size < headerSize || pos + size > end) break
            list.add(MemBox(type, pos, headerSize, size.toInt()))
            pos += size.toInt()
        }
        return list
    }

    private fun rebuildMoovWithUdta(oldMoov: ByteArray, newUdta: ByteArray): ByteArray {
        val headerSize = if (readU32(oldMoov, 0) == 1L) 16 else 8
        val children = parseMemBoxes(oldMoov, headerSize, oldMoov.size)
        val out = ByteArrayOutputStream(oldMoov.size + newUdta.size)
        for (child in children) {
            if (child.type == "udta") continue // replace existing udta cleanly
            out.write(oldMoov, child.start, child.size)
        }
        out.write(newUdta)
        return makeBox(ascii("moov"), out.toByteArray())
    }

    private fun patchChunkOffsets(moov: ByteArray, mapper: (Long) -> Long) {
        val moovHdr = if (readU32(moov, 0) == 1L) 16 else 8
        val bb = ByteBuffer.wrap(moov).order(ByteOrder.BIG_ENDIAN)
        for (trak in parseMemBoxes(moov, moovHdr, moov.size).filter { it.type == "trak" }) {
            val mdia = parseMemBoxes(moov, trak.bodyStart, trak.end).firstOrNull { it.type == "mdia" } ?: continue
            val minf = parseMemBoxes(moov, mdia.bodyStart, mdia.end).firstOrNull { it.type == "minf" } ?: continue
            val stbl = parseMemBoxes(moov, minf.bodyStart, minf.end).firstOrNull { it.type == "stbl" } ?: continue
            for (box in parseMemBoxes(moov, stbl.bodyStart, stbl.end)) {
                if (box.type == "stco") {
                    val count = bb.getInt(box.bodyStart + 4)
                    var p = box.bodyStart + 8
                    for (i in 0 until count) {
                        if (p + 4 > box.end) break
                        val oldOff = bb.getInt(p).toLong() and 0xFFFFFFFFL
                        val newOff = mapper(oldOff)
                        require(newOff in 0L..0xFFFFFFFFL) { "stco 偏移越界" }
                        bb.putInt(p, newOff.toInt())
                        p += 4
                    }
                } else if (box.type == "co64") {
                    val count = bb.getInt(box.bodyStart + 4)
                    var p = box.bodyStart + 8
                    for (i in 0 until count) {
                        if (p + 8 > box.end) break
                        val oldOff = bb.getLong(p)
                        bb.putLong(p, mapper(oldOff))
                        p += 8
                    }
                }
            }
        }
    }

    private fun buildM4aFtyp(): ByteArray {
        val payload = ByteArrayOutputStream(20)
        payload.write(ascii("M4A "))
        payload.write(ByteArray(4))
        payload.write(ascii("M4A "))
        payload.write(ascii("mp42"))
        payload.write(ascii("isom"))
        return makeBox(ascii("ftyp"), payload.toByteArray())
    }

    private fun buildUdta(meta: TagMetadata): ByteArray {
        val ilstBody = ByteArrayOutputStream()
        val t = meta.title.trim()
        val a = meta.artist.trim()
        val al = meta.album.trim()
        if (t.isNotEmpty()) ilstBody.write(makeTextAtom(FOURCC_NAM, t))
        if (a.isNotEmpty()) ilstBody.write(makeTextAtom(FOURCC_ART, a))
        if (al.isNotEmpty()) ilstBody.write(makeTextAtom(FOURCC_ALB, al))
        ilstBody.write(makeTextAtom(FOURCC_TOO, "SoundShell Android lossless"))
        val cover = meta.coverBytes
        if (cover != null && cover.isNotEmpty()) {
            val flag = if (meta.coverMime.equals("image/png", ignoreCase = true)) 14 else 13
            ilstBody.write(makeBox(FOURCC_COVR, makeFullBox(ascii("data"), 0, flag, ByteArray(4) + cover)))
        }

        val hdlrPayload = ByteArrayOutputStream(25).apply {
            write(ByteArray(4)) // pre_defined
            write(ascii("mdir"))
            write(ascii("appl"))
            write(ByteArray(8))
            write(0)
        }.toByteArray()

        val metaBody = ByteArrayOutputStream().apply {
            write(makeFullBox(ascii("hdlr"), 0, 0, hdlrPayload))
            write(makeBox(ascii("ilst"), ilstBody.toByteArray()))
        }.toByteArray()

        return makeBox(ascii("udta"), makeFullBox(ascii("meta"), 0, 0, metaBody))
    }

    private fun makeTextAtom(fourcc: ByteArray, text: String): ByteArray {
        val utf8 = text.toByteArray(StandardCharsets.UTF_8)
        return makeBox(fourcc, makeFullBox(ascii("data"), 0, 1, ByteArray(4) + utf8))
    }

    private fun makeFullBox(type: ByteArray, version: Int, flags: Int, payload: ByteArray): ByteArray {
        val hdr = byteArrayOf(
            (version and 0xFF).toByte(),
            ((flags ushr 16) and 0xFF).toByte(),
            ((flags ushr 8) and 0xFF).toByte(),
            (flags and 0xFF).toByte(),
        )
        return makeBox(type, hdr + payload)
    }

    private fun makeBox(type: ByteArray, payload: ByteArray): ByteArray {
        val total = 8 + payload.size
        val out = ByteArray(total)
        out[0] = ((total ushr 24) and 0xFF).toByte()
        out[1] = ((total ushr 16) and 0xFF).toByte()
        out[2] = ((total ushr 8) and 0xFF).toByte()
        out[3] = (total and 0xFF).toByte()
        System.arraycopy(type, 0, out, 4, 4)
        System.arraycopy(payload, 0, out, 8, payload.size)
        return out
    }

    private fun ascii(s: String): ByteArray = s.toByteArray(StandardCharsets.US_ASCII)

    private fun readU32(buf: ByteArray, off: Int): Long =
        ((buf[off].toLong() and 0xFF) shl 24) or
            ((buf[off + 1].toLong() and 0xFF) shl 16) or
            ((buf[off + 2].toLong() and 0xFF) shl 8) or
            (buf[off + 3].toLong() and 0xFF)

    private fun readU64(buf: ByteArray, off: Int): Long =
        (readU32(buf, off) shl 32) or readU32(buf, off + 4)
}
