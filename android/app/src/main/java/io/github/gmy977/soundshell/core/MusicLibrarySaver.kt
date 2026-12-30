package io.github.gmy977.soundshell.core

import android.content.ContentValues
import android.content.Context
import android.media.MediaScannerConnection
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

/**
 * Saves extracted audio directly into the Android public music library (`Music/SoundShell/`)
 * and triggers MediaStore indexing so system player / NetEase Cloud Music / QQ Music find it immediately.
 */
object MusicLibrarySaver {

    data class SavedAudio(
        val contentUri: Uri,
        val displayName: String,
        val displayPath: String,
    )

    fun sanitizeFileName(raw: String): String {
        val cleaned = raw.replace(Regex("[\\\\/:*?\"<>|\\x00-\\x1f]"), "_").trim()
        return if (cleaned.isEmpty()) "音壳导出歌曲" else cleaned
    }

    fun saveToMusicLibrary(
        context: Context,
        sourceFile: File,
        title: String,
        artist: String,
        album: String,
        mime: String,
        extension: String,
    ): SavedAudio {
        val safeBase = sanitizeFileName(title)
        val fileName = "$safeBase.$extension"

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val resolver = context.contentResolver
            val values = ContentValues().apply {
                put(MediaStore.Audio.Media.DISPLAY_NAME, fileName)
                put(MediaStore.Audio.Media.MIME_TYPE, mime)
                put(MediaStore.Audio.Media.RELATIVE_PATH, "${Environment.DIRECTORY_MUSIC}/SoundShell")
                put(MediaStore.Audio.Media.TITLE, title.trim().ifEmpty { safeBase })
                if (artist.isNotBlank()) put(MediaStore.Audio.Media.ARTIST, artist.trim())
                if (album.isNotBlank()) put(MediaStore.Audio.Media.ALBUM, album.trim())
                put(MediaStore.Audio.Media.IS_MUSIC, 1)
                put(MediaStore.Audio.Media.IS_PENDING, 1)
            }

            val collection = MediaStore.Audio.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
            val itemUri = resolver.insert(collection, values)
                ?: throw IllegalStateException("无法写入手机音乐库（MediaStore 返回空）")

            try {
                resolver.openOutputStream(itemUri)?.use { out ->
                    FileInputStream(sourceFile).use { input -> input.copyTo(out, 64 * 1024) }
                } ?: throw IllegalStateException("无法打开音乐库写入通道")

                val done = ContentValues().apply { put(MediaStore.Audio.Media.IS_PENDING, 0) }
                resolver.update(itemUri, done, null, null)
            } catch (e: Exception) {
                resolver.delete(itemUri, null, null)
                throw e
            }

            return SavedAudio(
                contentUri = itemUri,
                displayName = fileName,
                displayPath = "Music/SoundShell/$fileName",
            )
        } else {
            @Suppress("DEPRECATION")
            val musicDir = File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_MUSIC), "SoundShell")
            if (!musicDir.exists()) musicDir.mkdirs()
            var target = File(musicDir, fileName)
            var suffix = 1
            while (target.exists()) {
                target = File(musicDir, "${safeBase}_$suffix.$extension")
                suffix++
            }
            FileInputStream(sourceFile).use { input ->
                FileOutputStream(target).use { out -> input.copyTo(out, 64 * 1024) }
            }
            val scannedUri = AtomicReference<Uri?>(null)
            val latch = CountDownLatch(1)
            MediaScannerConnection.scanFile(context, arrayOf(target.absolutePath), arrayOf(mime)) { _, uri ->
                scannedUri.set(uri)
                latch.countDown()
            }
            latch.await(3, TimeUnit.SECONDS)
            return SavedAudio(
                contentUri = scannedUri.get() ?: Uri.fromFile(target),
                displayName = target.name,
                displayPath = "Music/SoundShell/${target.name}",
            )
        }
    }
}
