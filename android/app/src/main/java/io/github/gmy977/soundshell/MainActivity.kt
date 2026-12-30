package io.github.gmy977.soundshell

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.BitmapFactory
import android.media.MediaPlayer
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.View
import android.widget.SeekBar
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.content.IntentCompat
import androidx.lifecycle.lifecycleScope
import io.github.gmy977.soundshell.core.AudioExtractorEngine
import io.github.gmy977.soundshell.core.MusicLibrarySaver
import io.github.gmy977.soundshell.databinding.ActivityMainBinding
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.util.Locale

class MainActivity : AppCompatActivity() {

    private lateinit var binding: ActivityMainBinding

    private var currentUri: Uri? = null
    private var currentSummary: AudioExtractorEngine.MediaSummary? = null
    private var coverBytes: ByteArray? = null
    private var coverMime: String = "image/jpeg"
    private var lastSaved: MusicLibrarySaver.SavedAudio? = null
    private var lastSavedMime: String = "audio/mp4"

    private var batchUris: List<Uri> = emptyList()
    private var pendingLegacyAction: (() -> Unit)? = null

    private var player: MediaPlayer? = null
    private var playerTickJob: Job? = null
    private var isExtracting = false

    private val pickMediaLauncher = registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri != null) {
            try { contentResolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION) } catch (_: Exception) {}
            loadSelectedMedia(uri)
        }
    }

    private val pickBatchLauncher = registerForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
        if (uris.size == 1) {
            loadSelectedMedia(uris[0])
        } else if (uris.size > 1) {
            openBatchQueue(uris)
        }
    }

    private val pickCoverLauncher = registerForActivityResult(ActivityResultContracts.GetContent()) { uri ->
        if (uri != null) {
            lifecycleScope.launch(Dispatchers.IO) {
                val bytes = contentResolver.openInputStream(uri)?.use { it.readBytes() }
                val mime = contentResolver.getType(uri) ?: "image/jpeg"
                if (bytes != null && bytes.isNotEmpty()) {
                    withContext(Dispatchers.Main) {
                        applyCover(bytes, if (mime.contains("png", true)) "image/png" else "image/jpeg")
                    }
                }
            }
        }
    }

    private val legacyStoragePermLauncher = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        val action = pendingLegacyAction
        pendingLegacyAction = null
        if (granted) action?.invoke()
        else showError("需要允许存储权限，才能把歌曲存进 Music 文件夹。")
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        binding = ActivityMainBinding.inflate(layoutInflater)
        setContentView(binding.root)

        bindEvents()
        handleIncomingIntent(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIncomingIntent(intent)
    }

    override fun onStop() {
        super.onStop()
        pausePreview()
    }

    override fun onDestroy() {
        super.onDestroy()
        releasePreview()
    }

    private fun handleIncomingIntent(incoming: Intent?) {
        when (incoming?.action) {
            Intent.ACTION_SEND -> {
                val sharedUri = IntentCompat.getParcelableExtra(incoming, Intent.EXTRA_STREAM, Uri::class.java)
                if (sharedUri != null) loadSelectedMedia(sharedUri)
            }
            Intent.ACTION_SEND_MULTIPLE -> {
                val sharedUris = IntentCompat.getParcelableArrayListExtra(incoming, Intent.EXTRA_STREAM, Uri::class.java)
                if (!sharedUris.isNullOrEmpty()) {
                    if (sharedUris.size == 1) loadSelectedMedia(sharedUris[0])
                    else openBatchQueue(sharedUris)
                }
            }
        }
    }

    private fun runWithStoragePermission(action: () -> Unit) {
        if (Build.VERSION.SDK_INT <= Build.VERSION_CODES.P &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.WRITE_EXTERNAL_STORAGE) != PackageManager.PERMISSION_GRANTED
        ) {
            pendingLegacyAction = action
            legacyStoragePermLauncher.launch(Manifest.permission.WRITE_EXTERNAL_STORAGE)
        } else {
            action()
        }
    }

    private fun bindEvents() {
        binding.pickBtn.setOnClickListener { pickMediaLauncher.launch(arrayOf("video/*", "audio/*")) }
        binding.pickBatchBtn.setOnClickListener { pickBatchLauncher.launch(arrayOf("video/*", "audio/*")) }

        binding.changeVideoBtn.setOnClickListener { if (!isExtracting) resetToLanding() }
        binding.batchBackBtn.setOnClickListener { if (!isExtracting) resetToLanding() }
        binding.batchStartBtn.setOnClickListener {
            if (!isExtracting && batchUris.isNotEmpty()) {
                runWithStoragePermission { startBatchExtraction() }
            }
        }

        binding.playPauseBtn.setOnClickListener { togglePreview() }
        binding.previewSeekBar.setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
            override fun onProgressChanged(sb: SeekBar?, progress: Int, fromUser: Boolean) {
                if (fromUser) {
                    player?.seekTo(progress)
                    binding.previewTimeText.text = formatTimeMs(progress)
                }
            }
            override fun onStartTrackingTouch(sb: SeekBar?) {}
            override fun onStopTrackingTouch(sb: SeekBar?) {}
        })

        binding.trimToggle.setOnClickListener { toggleSection(binding.trimContent, binding.trimToggle, "剪掉开头 / 结尾（可选）") }
        binding.metaToggle.setOnClickListener { toggleSection(binding.metaContent, binding.metaToggle, "改歌手、专辑和封面（可选）") }
        binding.techToggle.setOnClickListener { toggleSection(binding.techText, binding.techToggle, "查看专业音质参数（懂行再看）") }

        binding.trimSlider.addOnChangeListener { slider, _, _ ->
            val vals = slider.values
            if (vals.size == 2) {
                binding.trimRangeText.text = String.format(
                    Locale.US,
                    "保留范围：%.1f 秒 — %.1f 秒（约 %s）",
                    vals[0], vals[1], formatDurationSec((vals[1] - vals[0]).toDouble()),
                )
            }
        }

        binding.trimTail2sBtn.setOnClickListener {
            val dur = currentSummary?.durationSec?.toFloat() ?: return@setOnClickListener
            val vals = binding.trimSlider.values
            if (vals.size == 2) {
                val start = vals[0]
                val targetEnd = (dur - 2.0f).coerceAtLeast(start + 0.5f)
                if (dur > 2.6f && targetEnd < dur) {
                    binding.trimSlider.values = listOf(start, targetEnd)
                } else {
                    showError("这段音频太短，不适合直接裁掉末尾 2 秒。")
                }
            }
        }

        binding.resetTrimBtn.setOnClickListener {
            val dur = currentSummary?.durationSec?.toFloat() ?: return@setOnClickListener
            if (dur > 0.2f) binding.trimSlider.values = listOf(0f, dur)
        }

        binding.coverFrameSeek.setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
            override fun onProgressChanged(sb: SeekBar?, progress: Int, fromUser: Boolean) {
                val sec = progress / 10.0
                binding.coverFrameTimeText.text = String.format(Locale.US, "拖动挑视频封面画面：%.1f 秒", sec)
            }
            override fun onStartTrackingTouch(sb: SeekBar?) {}
            override fun onStopTrackingTouch(sb: SeekBar?) {
                val sec = (sb?.progress ?: 5) / 10.0
                grabCoverAtSec(sec)
            }
        })

        binding.grabCoverBtn.setOnClickListener {
            val sec = binding.coverFrameSeek.progress / 10.0
            grabCoverAtSec(sec)
        }
        binding.pickCoverBtn.setOnClickListener { pickCoverLauncher.launch("image/*") }
        binding.clearCoverBtn.setOnClickListener { clearCover() }

        binding.saveBtn.setOnClickListener {
            if (!isExtracting) runWithStoragePermission { startSaveToLibrary() }
        }

        binding.openAudioBtn.setOnClickListener {
            val saved = lastSaved ?: return@setOnClickListener
            val viewIntent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(saved.contentUri, lastSavedMime)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            try { startActivity(Intent.createChooser(viewIntent, "选择音乐播放器")) }
            catch (_: Exception) { showError("没找到可用的音乐播放器，请打开网易云 / QQ 音乐扫描本地音乐。") }
        }

        binding.shareAudioBtn.setOnClickListener {
            val saved = lastSaved ?: return@setOnClickListener
            val shareIntent = Intent(Intent.ACTION_SEND).apply {
                type = lastSavedMime
                putExtra(Intent.EXTRA_STREAM, saved.contentUri)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            try { startActivity(Intent.createChooser(shareIntent, "分享这首歌")) }
            catch (_: Exception) { showError("无法调起系统分享，歌曲已经存在 Music/SoundShell 里了。") }
        }
    }

    private fun grabCoverAtSec(sec: Double) {
        val uri = currentUri ?: return
        val timeUs = (sec * 1_000_000.0).toLong().coerceAtLeast(0L)
        lifecycleScope.launch(Dispatchers.IO) {
            val jpg = AudioExtractorEngine.captureSquareCoverJpeg(this@MainActivity, uri, timeUs)
            withContext(Dispatchers.Main) {
                if (jpg != null) applyCover(jpg, "image/jpeg")
                else showError("没能截取这一秒的画面，可以换个位置或选相册图片。")
            }
        }
    }

    private fun openBatchQueue(uris: List<Uri>) {
        releasePreview()
        clearError()
        batchUris = uris
        binding.pickCard.visibility = View.GONE
        binding.resultCard.visibility = View.GONE
        binding.trimCard.visibility = View.GONE
        binding.metaCard.visibility = View.GONE
        binding.techCard.visibility = View.GONE
        binding.batchCard.visibility = View.VISIBLE
        binding.batchTitle.text = "已选 ${uris.size} 个文件 · 批量无损提取"
        binding.batchProgressGroup.visibility = View.GONE
        binding.batchLogText.visibility = View.GONE
        binding.batchLogText.text = ""
        binding.batchStartBtn.isEnabled = true
        binding.batchStartBtn.text = "全部存入 Music/SoundShell（${uris.size} 首）"
    }

    private fun startBatchExtraction() {
        val queue = batchUris
        if (queue.isEmpty()) return
        val trimTail2s = binding.batchTrimTailCheck.isChecked
        clearError()
        isExtracting = true
        binding.batchStartBtn.isEnabled = false
        binding.batchProgressGroup.visibility = View.VISIBLE
        binding.batchLogText.visibility = View.VISIBLE
        binding.batchLogText.text = ""

        lifecycleScope.launch {
            var okCount = 0
            var failCount = 0
            val log = StringBuilder()

            for ((idx, uri) in queue.withIndex()) {
                val n = idx + 1
                binding.batchProgress.progress = ((idx * 100) / queue.size)
                binding.batchProgressText.text = "正在处理第 $n / ${queue.size} 首…"
                try {
                    val savedLine = withContext(Dispatchers.IO) {
                        val s = AudioExtractorEngine.inspect(this@MainActivity, uri)
                        val title = s.displayName.replace(Regex("\\.[^.]+$"), "").ifBlank { "歌曲_$n" }
                        val endUs = if (trimTail2s && s.durationUs > 3_000_000L) s.durationUs - 2_000_000L else 0L
                        val cover = if (s.hasVideo && s.preferredMode == AudioExtractorEngine.Mode.LOSSLESS_M4A) {
                            AudioExtractorEngine.captureSquareCoverJpeg(this@MainActivity, uri, 500_000L)
                        } else null
                        val res = AudioExtractorEngine.extract(
                            context = this@MainActivity,
                            uri = uri,
                            summary = s,
                            options = AudioExtractorEngine.ExtractOptions(
                                trackIndex = s.audioTrackIndex,
                                title = title,
                                coverBytes = cover,
                                endUs = endUs,
                            ),
                        )
                        val saved = MusicLibrarySaver.saveToMusicLibrary(
                            context = this@MainActivity,
                            sourceFile = res.outputFile,
                            title = title,
                            artist = "",
                            album = "",
                            mime = res.mime,
                            extension = res.extension,
                        )
                        res.outputFile.delete()
                        "✓ ${saved.displayName} (${formatBytes(res.outputBytes)})"
                    }
                    okCount++
                    log.appendLine(savedLine)
                } catch (e: Exception) {
                    failCount++
                    log.appendLine("✕ 第 $n 个失败: ${e.message ?: "格式异常"}")
                }
                binding.batchLogText.text = log.toString().trimEnd()
            }

            binding.batchProgress.progress = 100
            binding.batchProgressText.text = "全部完成：成功 $okCount 首，失败 $failCount 首（已存入 Music/SoundShell/）"
            isExtracting = false
            binding.batchStartBtn.isEnabled = true
            binding.batchStartBtn.text = "再执行一次"
        }
    }

    private fun toggleSection(content: View, header: android.widget.TextView, baseLabel: String) {
        val open = content.visibility != View.VISIBLE
        content.visibility = if (open) View.VISIBLE else View.GONE
        header.text = "$baseLabel ${if (open) "▴" else "▾"}"
    }

    private fun resetToLanding() {
        releasePreview()
        clearError()
        clearCover()
        currentUri = null
        currentSummary = null
        lastSaved = null
        batchUris = emptyList()
        binding.savedBox.visibility = View.GONE
        binding.progressGroup.visibility = View.GONE
        binding.batchCard.visibility = View.GONE
        binding.resultCard.visibility = View.GONE
        binding.trimCard.visibility = View.GONE
        binding.metaCard.visibility = View.GONE
        binding.techCard.visibility = View.GONE
        binding.pickCard.visibility = View.VISIBLE
    }

    private fun loadSelectedMedia(uri: Uri) {
        releasePreview()
        clearError()
        clearCover()
        lastSaved = null
        binding.savedBox.visibility = View.GONE
        binding.batchCard.visibility = View.GONE

        lifecycleScope.launch {
            try {
                val summary = withContext(Dispatchers.IO) {
                    AudioExtractorEngine.inspect(this@MainActivity, uri)
                }
                currentUri = uri
                currentSummary = summary
                renderLoadedSummary(uri, summary)
            } catch (e: Exception) {
                showError(e.message ?: "无法读取这个文件，请确认它是常规视频或音频。")
            }
        }
    }

    private fun renderLoadedSummary(uri: Uri, s: AudioExtractorEngine.MediaSummary) {
        binding.pickCard.visibility = View.GONE
        binding.resultCard.visibility = View.VISIBLE
        binding.trimCard.visibility = if (s.durationSec > 1.0) View.VISIBLE else View.GONE
        binding.metaCard.visibility = if (s.preferredMode == AudioExtractorEngine.Mode.LOSSLESS_M4A) View.VISIBLE else View.GONE
        binding.techCard.visibility = View.VISIBLE

        if (s.preferredMode == AudioExtractorEngine.Mode.LOSSLESS_M4A) {
            binding.statusBanner.setBackgroundResource(R.drawable.bg_banner_ok)
            binding.statusTitle.text = "原音质已就绪，不会变糊"
            binding.statusSub.text = "直接取出视频里的原声封装为 .m4a，不做二次压缩。"
        } else {
            binding.statusBanner.setBackgroundResource(R.drawable.bg_banner_warn)
            binding.statusTitle.text = "兼容模式已就绪（通用原声 .wav）"
            binding.statusSub.text = "该视频声音格式较特殊，将转成所有播放器都能认的通用清晰格式。"
        }

        binding.statDuration.text = formatDurationSec(s.durationSec)
        binding.statSize.text = formatBytes(s.fileSizeBytes)
        binding.statQuality.text = qualityHint(s)

        val baseTitle = s.displayName.replace(Regex("\\.[^.]+$"), "").ifBlank { "我的歌曲" }
        binding.titleInput.setText(baseTitle)
        binding.artistInput.setText("")
        binding.albumInput.setText("")
        binding.grabCoverBtn.isEnabled = s.hasVideo

        if (s.hasVideo && s.durationSec > 0.3) {
            binding.coverSliderGroup.visibility = View.VISIBLE
            binding.coverFrameSeek.max = (s.durationSec * 10.0).toInt().coerceAtLeast(1)
            val defProg = minOf(5, binding.coverFrameSeek.max / 2)
            binding.coverFrameSeek.progress = defProg
            binding.coverFrameTimeText.text = String.format(Locale.US, "拖动挑视频封面画面：%.1f 秒", defProg / 10.0)
        } else {
            binding.coverSliderGroup.visibility = View.GONE
        }

        if (s.durationSec > 1.0) {
            val maxSec = s.durationSec.toFloat().coerceAtLeast(1f)
            binding.trimSlider.valueFrom = 0f
            binding.trimSlider.valueTo = maxSec
            binding.trimSlider.stepSize = 0f
            binding.trimSlider.values = listOf(0f, maxSec)
            binding.trimRangeText.text = String.format(Locale.US, "保留范围：0.0 秒 — %.1f 秒（完整）", maxSec)
        }

        binding.techText.text = buildTechSummary(s, null)
        preparePreview(uri)

        if (s.hasVideo && s.preferredMode == AudioExtractorEngine.Mode.LOSSLESS_M4A) {
            lifecycleScope.launch(Dispatchers.IO) {
                val autoCover = AudioExtractorEngine.captureSquareCoverJpeg(this@MainActivity, uri, 500_000L)
                if (autoCover != null) {
                    withContext(Dispatchers.Main) {
                        if (currentUri == uri && coverBytes == null) applyCover(autoCover, "image/jpeg")
                    }
                }
            }
        }
    }

    private fun startSaveToLibrary() {
        val uri = currentUri ?: return
        val summary = currentSummary ?: return
        clearError()
        pausePreview()

        val title = binding.titleInput.text?.toString()?.trim().orEmpty().ifBlank { "音壳歌曲" }
        val artist = binding.artistInput.text?.toString()?.trim().orEmpty()
        val album = binding.albumInput.text?.toString()?.trim().orEmpty()

        var startUs = 0L
        var endUs = 0L
        if (binding.trimCard.visibility == View.VISIBLE && binding.trimSlider.values.size == 2) {
            val v0 = binding.trimSlider.values[0]
            val v1 = binding.trimSlider.values[1]
            if (v0 > 0.1f) startUs = (v0 * 1_000_000f).toLong()
            if (v1 < summary.durationSec.toFloat() - 0.1f) endUs = (v1 * 1_000_000f).toLong()
        }

        isExtracting = true
        binding.saveBtn.isEnabled = false
        binding.savedBox.visibility = View.GONE
        binding.progressGroup.visibility = View.VISIBLE
        binding.extractProgress.progress = 5
        binding.progressText.text = "正在取出声音…"

        lifecycleScope.launch {
            try {
                val res = withContext(Dispatchers.IO) {
                    AudioExtractorEngine.extract(
                        context = this@MainActivity,
                        uri = uri,
                        summary = summary,
                        options = AudioExtractorEngine.ExtractOptions(
                            trackIndex = summary.audioTrackIndex,
                            title = title,
                            artist = artist,
                            album = album,
                            coverBytes = coverBytes,
                            coverMime = coverMime,
                            startUs = startUs,
                            endUs = endUs,
                        ),
                        onProgress = { pct ->
                            runOnUiThread {
                                binding.extractProgress.progress = pct
                                binding.progressText.text = "正在取出声音… $pct%"
                            }
                        },
                    )
                }

                val saved = withContext(Dispatchers.IO) {
                    MusicLibrarySaver.saveToMusicLibrary(
                        context = this@MainActivity,
                        sourceFile = res.outputFile,
                        title = title,
                        artist = artist,
                        album = album,
                        mime = res.mime,
                        extension = res.extension,
                    )
                }
                res.outputFile.delete()

                lastSaved = saved
                lastSavedMime = res.mime
                binding.progressGroup.visibility = View.GONE
                binding.savedPathText.text = "已存入 ${saved.displayPath}（${formatBytes(res.outputBytes)}）"
                binding.savedBox.visibility = View.VISIBLE
                binding.techText.text = buildTechSummary(summary, res)
            } catch (e: Exception) {
                binding.progressGroup.visibility = View.GONE
                showError("保存失败：${e.message ?: "请换一个常规 MP4 视频重试"}")
            } finally {
                isExtracting = false
                binding.saveBtn.isEnabled = true
            }
        }
    }

    private fun preparePreview(uri: Uri) {
        releasePreview()
        try {
            val mp = MediaPlayer().apply {
                setDataSource(this@MainActivity, uri)
                setOnPreparedListener {
                    binding.previewSeekBar.max = maxOf(1, it.duration)
                    binding.previewSeekBar.progress = 0
                    binding.previewTimeText.text = formatTimeMs(0)
                    binding.playPauseBtn.isEnabled = true
                    binding.playPauseBtn.text = "试听"
                }
                setOnCompletionListener {
                    binding.playPauseBtn.text = "试听"
                    binding.previewSeekBar.progress = 0
                    binding.previewTimeText.text = formatTimeMs(0)
                    playerTickJob?.cancel()
                }
                prepareAsync()
            }
            player = mp
        } catch (_: Exception) {
            binding.playPauseBtn.isEnabled = false
        }
    }

    private fun togglePreview() {
        val mp = player ?: return
        if (mp.isPlaying) {
            pausePreview()
        } else {
            mp.start()
            binding.playPauseBtn.text = "暂停"
            playerTickJob?.cancel()
            playerTickJob = lifecycleScope.launch {
                while (isActive && player?.isPlaying == true) {
                    val pos = player?.currentPosition ?: 0
                    binding.previewSeekBar.progress = pos
                    binding.previewTimeText.text = formatTimeMs(pos)
                    delay(200)
                }
            }
        }
    }

    private fun pausePreview() {
        playerTickJob?.cancel()
        if (player?.isPlaying == true) {
            player?.pause()
            binding.playPauseBtn.text = "试听"
        }
    }

    private fun releasePreview() {
        playerTickJob?.cancel()
        try { player?.stop() } catch (_: Exception) {}
        try { player?.release() } catch (_: Exception) {}
        player = null
    }

    private fun applyCover(bytes: ByteArray, mime: String) {
        coverBytes = bytes
        coverMime = mime
        val bmp = BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
        if (bmp != null) {
            binding.coverImage.setImageBitmap(bmp)
            binding.clearCoverBtn.visibility = View.VISIBLE
        }
    }

    private fun clearCover() {
        coverBytes = null
        binding.coverImage.setImageDrawable(null)
        binding.clearCoverBtn.visibility = View.GONE
    }

    private fun showError(msg: String) {
        binding.errorText.text = msg
        binding.errorText.visibility = View.VISIBLE
    }

    private fun clearError() {
        binding.errorText.text = ""
        binding.errorText.visibility = View.GONE
    }

    private fun qualityHint(s: AudioExtractorEngine.MediaSummary): String {
        if (s.preferredMode == AudioExtractorEngine.Mode.COMPAT_WAV) return "通用原声"
        val kbps = s.bitrateKbps
        return when {
            kbps <= 0 -> "${s.friendlyCodec} 原声"
            kbps >= 250 -> "很清晰 (${kbps}k)"
            kbps >= 155 -> "较高 (${kbps}k)"
            kbps >= 95 -> "标准 (${kbps}k)"
            else -> "偏普通 (${kbps}k)"
        }
    }

    private fun buildTechSummary(
        s: AudioExtractorEngine.MediaSummary,
        res: AudioExtractorEngine.ExtractResult?,
    ): String = buildString {
        appendLine("原音轨编码：${s.friendlyCodec} (${s.mime})")
        appendLine("采样率 / 声道：${s.sampleRate} Hz · ${if (s.channels == 1) "单声道" else "${s.channels} 声道"}")
        if (s.bitrateKbps > 0) appendLine("标称码率：${s.bitrateKbps} kbps")
        appendLine("导出模式：${if (s.preferredMode == AudioExtractorEngine.Mode.LOSSLESS_M4A) "原生零重编码直抽 (.m4a)" else "兼容解码导出 (.wav)"}")
        if (res != null) {
            appendLine("输出体积：${formatBytes(res.outputBytes)} · 音频包数：${res.packetCount}")
            append("校验指纹：${res.payloadSha256}")
        } else {
            append("点击「保存到手机音乐库」后生成逐包 SHA-256 指纹")
        }
    }

    private fun formatBytes(bytes: Long): String = when {
        bytes <= 0L -> "未知"
        bytes < 1024L -> "$bytes B"
        bytes < 1024L * 1024L -> String.format(Locale.US, "%.0f KB", bytes / 1024.0)
        else -> String.format(Locale.US, "%.2f MB", bytes / (1024.0 * 1024.0))
    }

    private fun formatDurationSec(sec: Double): String {
        if (sec <= 0.0) return "—"
        val total = sec.toInt()
        return String.format(Locale.US, "%d:%02d", total / 60, total % 60)
    }

    private fun formatTimeMs(ms: Int): String = formatDurationSec(ms / 1000.0)
}
