package io.github.gmy977.soundshell.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files

class Mp4TagInjectorTest {

    private fun runCmd(vararg args: String): String {
        val pb = ProcessBuilder(*args).redirectErrorStream(true)
        val p = pb.start()
        val out = p.inputStream.bufferedReader(Charsets.UTF_8).readText()
        val code = p.waitFor()
        assertEquals("Command failed (${args.joinToString(" ")}): $out", 0, code)
        return out
    }

    private fun packetMd5s(path: String): List<String> =
        runCmd("ffmpeg", "-v", "error", "-i", path, "-map", "0:a:0", "-c:a", "copy", "-f", "framemd5", "-")
            .lines()
            .filter { it.isNotBlank() && !it.startsWith("#") }
            .map { it.split(",")[5].trim() }

    @Test
    fun injectsUtf8TagsAndCoverIntoBothMoovEndAndFaststartM4aWithZeroAudioLoss() {
        val dir = Files.createTempDirectory("soundshell_tag_test").toFile()
        try {
            val cover = File(dir, "cover.jpg")
            runCmd("ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", "color=c=#d4a853:s=64x64", "-frames:v", "1", cover.absolutePath)

            for (faststart in listOf(false, true)) {
                val src = File(dir, if (faststart) "fast.m4a" else "endmoov.m4a")
                val out = File(dir, if (faststart) "fast_tagged.m4a" else "endmoov_tagged.m4a")

                val cmd = mutableListOf(
                    "ffmpeg", "-y", "-v", "error",
                    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2.0",
                    "-ac", "2", "-c:a", "aac", "-b:a", "192k",
                )
                if (faststart) {
                    cmd += listOf("-movflags", "+faststart")
                }
                cmd += src.absolutePath
                runCmd(*cmd.toTypedArray())

                Mp4TagInjector.injectTags(
                    inputFile = src,
                    outputFile = out,
                    meta = Mp4TagInjector.TagMetadata(
                        title = "晚风测试曲",
                        artist = "高铭岳",
                        album = "音壳安卓端验证",
                        coverBytes = cover.readBytes(),
                        coverMime = "image/jpeg",
                    ),
                )

                // Verify tags & attached cover via ffprobe
                val probe = runCmd("ffprobe", "-v", "error", "-show_format", "-show_streams", out.absolutePath)
                assertTrue("title missing (faststart=$faststart)", probe.contains("TAG:title=晚风测试曲"))
                assertTrue("artist missing (faststart=$faststart)", probe.contains("TAG:artist=高铭岳"))
                assertTrue("album missing (faststart=$faststart)", probe.contains("TAG:album=音壳安卓端验证"))
                assertTrue("cover art missing (faststart=$faststart)", probe.contains("DISPOSITION:attached_pic=1"))

                // Full decode check
                val decOut = runCmd("ffmpeg", "-v", "error", "-i", out.absolutePath, "-f", "null", "-")
                assertEquals("", decOut.trim())

                // Bit-for-bit audio packet MD5 proof!
                assertEquals(packetMd5s(src.absolutePath), packetMd5s(out.absolutePath))
            }
        } finally {
            dir.deleteRecursively()
        }
    }
}
