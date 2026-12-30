package io.github.gmy977.soundshell.core

import android.content.Context
import android.graphics.Bitmap
import android.media.AudioFormat
import android.media.MediaCodec
import android.media.MediaExtractor
import android.media.MediaFormat
import android.media.MediaMetadataRetriever
import android.media.MediaMuxer
import android.net.Uri
import android.provider.OpenableColumns
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.MessageDigest

/**
 * Native Android audio extractor:
 * - Path A (preferred): Lossless MediaExtractor -> MediaMuxer (.m4a) + Mp4TagInjector (0 generation loss).
 * - Path B (universal fallback): Native MediaCodec decode -> 16-bit PCM WAV for Opus/Vorbis/FLAC/etc.
 */
object AudioExtractorEngine {

    enum class Mode { LOSSLESS_M4A, COMPAT_WAV }

    data class MediaSummary(
        val displayName: String,
        val fileSizeBytes: Long,
        val hasVideo: Boolean,
        val audioTrackIndex: Int,
        val mime: String,
        val friendlyCodec: String,
        val sampleRate: Int,
        val channels: Int,
        val bitrateBps: Int,
        val durationUs: Long,
        val preferredMode: Mode,
    ) {
        val durationSec: Double get() = durationUs / 1_000_000.0
        val bitrateKbps: Int get() = if (bitrateBps > 0) bitrateBps / 1000 else 0
    }

    data class ExtractOptions(
        val trackIndex: Int,
        val title: String,
        val artist: String = "",
        val album: String = "",
        val coverBytes: ByteArray? = null,
        val coverMime: String = "image/jpeg",
        val startUs: Long = 0L,
        val endUs: Long = 0L, // 0 means until end
    )

    data class ExtractResult(
        val outputFile: File,
        val mode: Mode,
        val mime: String,
        val extension: String,
        val outputBytes: Long,
        val durationSec: Double,
        val packetCount: Int,
        val payloadSha256: String,
    )

    fun inspect(context: Context, uri: Uri): MediaSummary {
        var displayName = "我的歌曲"
        var fileSize = 0L
        context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { c ->
            if (c.moveToFirst()) {
                val nIdx = c.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                val sIdx = c.getColumnIndex(OpenableColumns.SIZE)
                if (nIdx >= 0 && !c.isNull(nIdx)) displayName = c.getString(nIdx)
                if (sIdx >= 0 && !c.isNull(sIdx)) fileSize = c.getLong(sIdx)
            }
        }

        val extractor = MediaExtractor()
        try {
            extractor.setDataSource(context, uri, null)
            var hasVideo = false
            var audioIdx = -1
            var audioFmt: MediaFormat? = null
            for (i in 0 until extractor.trackCount) {
                val fmt = extractor.getTrackFormat(i)
                val mime = fmt.getString(MediaFormat.KEY_MIME) ?: continue
                if (mime.startsWith("video/")) hasVideo = true
                if (mime.startsWith("audio/") && audioIdx < 0) {
                    audioIdx = i
                    audioFmt = fmt
                }
            }
            if (audioIdx < 0 || audioFmt == null) {
                throw IllegalArgumentException("这个文件里没有检测到声音轨道")
            }

            val mime = audioFmt.getString(MediaFormat.KEY_MIME) ?: "audio/unknown"
            val sampleRate = audioFmt.getIntOrDefault(MediaFormat.KEY_SAMPLE_RATE, 44100)
            val channels = audioFmt.getIntOrDefault(MediaFormat.KEY_CHANNEL_COUNT, 2)
            var bitrate = audioFmt.getIntOrDefault(MediaFormat.KEY_BIT_RATE, 0)
            var durationUs = audioFmt.getLongOrDefault(MediaFormat.KEY_DURATION, 0L)

            if (durationUs <= 0L || bitrate <= 0) {
                val mmr = MediaMetadataRetriever()
                try {
                    mmr.setDataSource(context, uri)
                    if (durationUs <= 0L) {
                        durationUs = (mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toLongOrNull() ?: 0L) * 1000L
                    }
                    if (bitrate <= 0 && !hasVideo) {
                        bitrate = mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_BITRATE)?.toIntOrNull() ?: 0
                    }
                } catch (_: Exception) {
                } finally {
                    mmr.release()
                }
            }

            val mode = if (mime == MediaFormat.MIMETYPE_AUDIO_AAC) Mode.LOSSLESS_M4A else Mode.COMPAT_WAV
            return MediaSummary(
                displayName = displayName,
                fileSizeBytes = fileSize,
                hasVideo = hasVideo,
                audioTrackIndex = audioIdx,
                mime = mime,
                friendlyCodec = friendlyMime(mime),
                sampleRate = sampleRate,
                channels = channels,
                bitrateBps = bitrate,
                durationUs = durationUs,
                preferredMode = mode,
            )
        } finally {
            extractor.release()
        }
    }

    fun captureSquareCoverJpeg(context: Context, uri: Uri, timeUs: Long = 500_000L): ByteArray? {
        val mmr = MediaMetadataRetriever()
        return try {
            mmr.setDataSource(context, uri)
            val frame = mmr.getFrameAtTime(timeUs, MediaMetadataRetriever.OPTION_CLOSEST_SYNC) ?: return null
            val side = minOf(frame.width, frame.height)
            val cropped = Bitmap.createBitmap(frame, (frame.width - side) / 2, (frame.height - side) / 2, side, side)
            val scaled = if (side > 512) Bitmap.createScaledBitmap(cropped, 512, 512, true) else cropped
            val baos = ByteArrayOutputStream()
            scaled.compress(Bitmap.CompressFormat.JPEG, 88, baos)
            if (scaled !== cropped) scaled.recycle()
            if (cropped !== frame) cropped.recycle()
            frame.recycle()
            baos.toByteArray()
        } catch (_: Exception) {
            null
        } finally {
            mmr.release()
        }
    }

    fun extract(
        context: Context,
        uri: Uri,
        summary: MediaSummary,
        options: ExtractOptions,
        onProgress: (Int) -> Unit = {},
    ): ExtractResult {
        val workDir = File(context.cacheDir, "soundshell_work").apply { mkdirs() }
        // Clean stale cache files from previous runs
        workDir.listFiles()?.forEach { it.delete() }

        return if (summary.preferredMode == Mode.LOSSLESS_M4A) {
            try {
                extractLosslessM4a(context, uri, summary, options, workDir, onProgress)
            } catch (_: Exception) {
                // If an OEM MediaMuxer rejects a quirky AAC track, transparently fall back to WAV
                extractCompatWav(context, uri, summary, options, workDir, onProgress)
            }
        } else {
            extractCompatWav(context, uri, summary, options, workDir, onProgress)
        }
    }

    private fun extractLosslessM4a(
        context: Context,
        uri: Uri,
        summary: MediaSummary,
        options: ExtractOptions,
        workDir: File,
        onProgress: (Int) -> Unit,
    ): ExtractResult {
        val rawM4a = File(workDir, "raw.m4a")
        val finalM4a = File(workDir, "tagged.m4a")
        val extractor = MediaExtractor()
        var muxer: MediaMuxer? = null
        val sha = MessageDigest.getInstance("SHA-256")
        var packetCount = 0
        var firstPts = -1L
        var lastPts = 0L

        try {
            extractor.setDataSource(context, uri, null)
            val format = extractor.getTrackFormat(options.trackIndex)
            extractor.selectTrack(options.trackIndex)

            if (options.startUs > 0L) {
                extractor.seekTo(options.startUs, MediaExtractor.SEEK_TO_CLOSEST_SYNC)
            }

            muxer = MediaMuxer(rawM4a.absolutePath, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4)
            val dstTrack = muxer.addTrack(format)
            muxer.start()

            val maxInput = maxOf(512 * 1024, format.getIntOrDefault(MediaFormat.KEY_MAX_INPUT_SIZE, 256 * 1024))
            val buffer = ByteBuffer.allocate(maxInput)
            val info = MediaCodec.BufferInfo()
            val endLimit = if (options.endUs > options.startUs) options.endUs else Long.MAX_VALUE
            val totalSpan = maxOf(1L, (if (endLimit < Long.MAX_VALUE) endLimit else summary.durationUs) - options.startUs)
            val hashChunk = ByteArray(64 * 1024)

            while (true) {
                val sampleSize = extractor.readSampleData(buffer, 0)
                if (sampleSize < 0) break
                val pts = extractor.sampleTime
                if (pts < 0L) {
                    extractor.advance()
                    continue
                }
                if (options.startUs > 0L && pts < options.startUs) {
                    extractor.advance()
                    continue
                }
                if (pts > endLimit) break

                if (firstPts < 0L) firstPts = pts
                val normPts = maxOf(lastPts, pts - firstPts)
                lastPts = normPts

                info.offset = 0
                info.size = sampleSize
                info.presentationTimeUs = normPts
                @Suppress("DEPRECATION")
                info.flags = mapExtractorFlags(extractor.sampleFlags)

                muxer.writeSampleData(dstTrack, buffer, info)

                // Hash exact copied audio bytes
                var rem = sampleSize
                var off = 0
                while (rem > 0) {
                    val n = minOf(hashChunk.size, rem)
                    System.arraycopy(buffer.array(), off, hashChunk, 0, n)
                    sha.update(hashChunk, 0, n)
                    off += n
                    rem -= n
                }

                packetCount++
                if (packetCount % 25 == 0) {
                    val pct = (((pts - options.startUs).coerceAtLeast(0L) * 90L) / totalSpan).toInt().coerceIn(5, 90)
                    onProgress(pct)
                }
                extractor.advance()
            }

            if (packetCount == 0) throw IllegalStateException("所选时间段内没有声音数据")
            muxer.stop()
            muxer.release()
            muxer = null
        } finally {
            try { muxer?.release() } catch (_: Exception) {}
            extractor.release()
        }

        onProgress(94)
        Mp4TagInjector.injectTags(
            inputFile = rawM4a,
            outputFile = finalM4a,
            meta = Mp4TagInjector.TagMetadata(
                title = options.title,
                artist = options.artist,
                album = options.album,
                coverBytes = options.coverBytes,
                coverMime = options.coverMime,
            ),
        )
        rawM4a.delete()
        onProgress(100)

        val actualDur = if (lastPts > 0L) lastPts / 1_000_000.0 else summary.durationSec
        return ExtractResult(
            outputFile = finalM4a,
            mode = Mode.LOSSLESS_M4A,
            mime = "audio/mp4",
            extension = "m4a",
            outputBytes = finalM4a.length(),
            durationSec = actualDur,
            packetCount = packetCount,
            payloadSha256 = sha.digest().joinToString("") { "%02x".format(it) },
        )
    }

    private fun extractCompatWav(
        context: Context,
        uri: Uri,
        summary: MediaSummary,
        options: ExtractOptions,
        workDir: File,
        onProgress: (Int) -> Unit,
    ): ExtractResult {
        val wavFile = File(workDir, "compat.wav")
        val extractor = MediaExtractor()
        var codec: MediaCodec? = null
        var sampleRate = summary.sampleRate
        var channels = summary.channels
        var pcmEncoding = AudioFormat.ENCODING_PCM_16BIT
        var pcmBytesWritten = 0L
        var packetCount = 0

        RandomAccessFile(wavFile, "rw").use { raf ->
            raf.setLength(0)
            raf.write(ByteArray(44)) // reserve WAV header

            try {
                extractor.setDataSource(context, uri, null)
                val format = extractor.getTrackFormat(options.trackIndex)
                val mime = format.getString(MediaFormat.KEY_MIME) ?: throw IllegalArgumentException("无法识别的声音格式")
                extractor.selectTrack(options.trackIndex)
                if (options.startUs > 0L) {
                    extractor.seekTo(options.startUs, MediaExtractor.SEEK_TO_CLOSEST_SYNC)
                }

                codec = MediaCodec.createDecoderByType(mime).apply {
                    configure(format, null, null, 0)
                    start()
                }
                val dec = codec!!
                val info = MediaCodec.BufferInfo()
                var inputDone = false
                var outputDone = false
                val endLimit = if (options.endUs > options.startUs) options.endUs else Long.MAX_VALUE
                val totalSpan = maxOf(1L, (if (endLimit < Long.MAX_VALUE) endLimit else summary.durationUs) - options.startUs)

                while (!outputDone) {
                    if (!inputDone) {
                        val inIdx = dec.dequeueInputBuffer(10_000)
                        if (inIdx >= 0) {
                            val inBuf = dec.getInputBuffer(inIdx)!!
                            val size = extractor.readSampleData(inBuf, 0)
                            val pts = extractor.sampleTime
                            if (size < 0 || pts > endLimit) {
                                dec.queueInputBuffer(inIdx, 0, 0, 0L, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
                                inputDone = true
                            } else {
                                dec.queueInputBuffer(inIdx, 0, size, pts, 0)
                                extractor.advance()
                            }
                        }
                    }

                    val outIdx = dec.dequeueOutputBuffer(info, 10_000)
                    when {
                        outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED -> {
                            val outFmt = dec.outputFormat
                            sampleRate = outFmt.getIntOrDefault(MediaFormat.KEY_SAMPLE_RATE, sampleRate)
                            channels = outFmt.getIntOrDefault(MediaFormat.KEY_CHANNEL_COUNT, channels)
                            pcmEncoding = outFmt.getIntOrDefault(MediaFormat.KEY_PCM_ENCODING, AudioFormat.ENCODING_PCM_16BIT)
                        }
                        outIdx >= 0 -> {
                            val outBuf = dec.getOutputBuffer(outIdx)
                            if (outBuf != null && info.size > 0 && info.presentationTimeUs >= options.startUs && info.presentationTimeUs <= endLimit) {
                                outBuf.position(info.offset)
                                outBuf.limit(info.offset + info.size)
                                val chunk = convertToPcm16(outBuf, info.size, pcmEncoding)
                                raf.write(chunk)
                                pcmBytesWritten += chunk.size
                                packetCount++
                                if (packetCount % 30 == 0) {
                                    val pct = (((info.presentationTimeUs - options.startUs).coerceAtLeast(0L) * 95L) / totalSpan).toInt().coerceIn(5, 95)
                                    onProgress(pct)
                                }
                            }
                            dec.releaseOutputBuffer(outIdx, false)
                            if ((info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) {
                                outputDone = true
                            }
                        }
                    }
                }
            } finally {
                try { codec?.stop() } catch (_: Exception) {}
                try { codec?.release() } catch (_: Exception) {}
                extractor.release()
            }

            if (pcmBytesWritten == 0L) throw IllegalStateException("未能解码出声音数据")
            raf.seek(0)
            raf.write(buildWavHeader(pcmBytesWritten, sampleRate, channels))
        }

        onProgress(100)
        val durSec = pcmBytesWritten.toDouble() / maxOf(1, sampleRate * channels * 2)
        return ExtractResult(
            outputFile = wavFile,
            mode = Mode.COMPAT_WAV,
            mime = "audio/wav",
            extension = "wav",
            outputBytes = wavFile.length(),
            durationSec = durSec,
            packetCount = packetCount,
            payloadSha256 = "兼容模式 PCM 16-bit WAV",
        )
    }

    private fun convertToPcm16(buf: ByteBuffer, size: Int, encoding: Int): ByteArray {
        if (encoding == AudioFormat.ENCODING_PCM_FLOAT) {
            val floatCount = size / 4
            val out = ByteArray(floatCount * 2)
            val le = buf.order(ByteOrder.LITTLE_ENDIAN)
            val outBb = ByteBuffer.wrap(out).order(ByteOrder.LITTLE_ENDIAN)
            for (i in 0 until floatCount) {
                val f = le.float.coerceIn(-1f, 1f)
                outBb.putShort((if (f < 0f) f * 32768f else f * 32767f).toInt().toShort())
            }
            return out
        }
        val out = ByteArray(size)
        buf.get(out)
        return out
    }

    private fun buildWavHeader(dataBytes: Long, sampleRate: Int, channels: Int): ByteArray {
        val bb = ByteBuffer.allocate(44).order(ByteOrder.LITTLE_ENDIAN)
        bb.put("RIFF".toByteArray(Charsets.US_ASCII))
        bb.putInt((36L + dataBytes).toInt())
        bb.put("WAVE".toByteArray(Charsets.US_ASCII))
        bb.put("fmt ".toByteArray(Charsets.US_ASCII))
        bb.putInt(16)
        bb.putShort(1) // PCM
        bb.putShort(channels.toShort())
        bb.putInt(sampleRate)
        bb.putInt(sampleRate * channels * 2)
        bb.putShort((channels * 2).toShort())
        bb.putShort(16)
        bb.put("data".toByteArray(Charsets.US_ASCII))
        bb.putInt(dataBytes.toInt())
        return bb.array()
    }

    private fun mapExtractorFlags(sampleFlags: Int): Int {
        var flags = 0
        if ((sampleFlags and MediaExtractor.SAMPLE_FLAG_SYNC) != 0) {
            flags = flags or MediaCodec.BUFFER_FLAG_KEY_FRAME
        }
        if ((sampleFlags and MediaExtractor.SAMPLE_FLAG_PARTIAL_FRAME) != 0) {
            flags = flags or MediaCodec.BUFFER_FLAG_PARTIAL_FRAME
        }
        return flags
    }

    private fun friendlyMime(mime: String): String = when (mime) {
        MediaFormat.MIMETYPE_AUDIO_AAC -> "AAC"
        MediaFormat.MIMETYPE_AUDIO_OPUS -> "Opus"
        MediaFormat.MIMETYPE_AUDIO_VORBIS -> "Vorbis"
        MediaFormat.MIMETYPE_AUDIO_FLAC -> "FLAC"
        MediaFormat.MIMETYPE_AUDIO_MPEG -> "MP3"
        MediaFormat.MIMETYPE_AUDIO_AMR_NB, MediaFormat.MIMETYPE_AUDIO_AMR_WB -> "AMR"
        else -> mime.removePrefix("audio/").uppercase()
    }

    private fun MediaFormat.getIntOrDefault(key: String, def: Int): Int =
        if (containsKey(key)) getInteger(key) else def

    private fun MediaFormat.getLongOrDefault(key: String, def: Long): Long =
        if (containsKey(key)) getLong(key) else def
}
