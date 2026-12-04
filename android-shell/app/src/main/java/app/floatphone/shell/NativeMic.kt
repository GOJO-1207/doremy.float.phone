package app.floatphone.shell

import android.annotation.SuppressLint
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.util.Base64
import java.io.ByteArrayOutputStream

/**
 * 壳内原生麦克风录音（16k / 单声道 / 16bit PCM，输出 WAV）。
 *
 * 存在的原因：网页在部分机型的 WebView 里拿不到麦克风流（getUserMedia 直接 NotAllowedError，
 * 而同一台机器的 Chrome 完全正常）。走到这一步说明 WebView 的授权链已经不可靠，
 * 那就不再依赖它：网页调用说明里注入的 JS 垫片后，录音落到原生侧，
 * 原生只需要系统级的 RECORD_AUDIO（这条一直是允许的），绕开 WebView 的 PermissionRequest。
 *
 * 只做「按一下录、松手取 WAV」这件事，不常驻、不留后台线程。
 */
object NativeMic {
    private const val SAMPLE_RATE = 16_000
    /** 兜底上限：与网页侧 MAX_RECORDING_MS 对齐，防止忘记松手时无限占用麦克风。 */
    private const val MAX_DURATION_MS = 60_000

    private val lock = Any()
    private var record: AudioRecord? = null
    private var worker: Thread? = null
    private var pcm: ByteArrayOutputStream? = null

    @Volatile
    private var running = false

    /** 开始录音。已经在录就直接返回 true；设备没有可用输入或初始化失败返回 false。 */
    @SuppressLint("MissingPermission")
    fun start(): Boolean = synchronized(lock) {
        if (running) return true
        val minBuffer = AudioRecord.getMinBufferSize(
            SAMPLE_RATE,
            AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT,
        )
        if (minBuffer <= 0) return false
        val bufferSize = minBuffer * 2

        val recorder = createRecorder(bufferSize) ?: return false
        if (recorder.state != AudioRecord.STATE_INITIALIZED) {
            runCatching { recorder.release() }
            return false
        }
        val sink = ByteArrayOutputStream(SAMPLE_RATE * 2 * 8)
        runCatching { recorder.startRecording() }.onFailure {
            runCatching { recorder.release() }
            return false
        }

        record = recorder
        pcm = sink
        running = true
        val thread = Thread({
            val buffer = ByteArray(bufferSize)
            val startedAt = System.currentTimeMillis()
            try {
                while (running) {
                    val read = recorder.read(buffer, 0, buffer.size)
                    if (read > 0) sink.write(buffer, 0, read)
                    if (System.currentTimeMillis() - startedAt > MAX_DURATION_MS) break
                }
            } catch (_: Throwable) {
                // 读失败（被抢占/设备拔出）就按「到此为止」处理，已读到的部分仍然有效
            }
        }, "FloatNativeMic")
        thread.isDaemon = true
        worker = thread
        thread.start()
        true
    }

    /** 停止录音并返回 WAV 的 base64（没有录到内容返回空串）。 */
    fun stop(): String = synchronized(lock) {
        if (!running) return ""
        running = false
        val thread = worker
        worker = null
        runCatching { thread?.join(800) }
        val recorder = record
        record = null
        val sink = pcm
        pcm = null
        runCatching { recorder?.stop() }
        runCatching { recorder?.release() }
        val data = sink?.toByteArray() ?: return ""
        if (data.size < SAMPLE_RATE / 4) return "" // 不足 0.25 秒当没录到
        Base64.encodeToString(wrapWav(data), Base64.NO_WRAP)
    }

    /** 丢弃当前录音（页面取消时用），不返回内容。 */
    fun cancel(): Boolean = synchronized(lock) {
        if (!running) return true
        running = false
        val thread = worker
        worker = null
        runCatching { thread?.join(400) }
        val recorder = record
        record = null
        pcm = null
        runCatching { recorder?.stop() }
        runCatching { recorder?.release() }
        true
    }

    private fun createRecorder(bufferSize: Int): AudioRecord? {
        // VOICE_RECOGNITION：不做通话音效处理，转写更准；个别机型不支持时退回 MIC
        for (source in intArrayOf(
            MediaRecorder.AudioSource.VOICE_RECOGNITION,
            MediaRecorder.AudioSource.MIC,
        )) {
            val created = runCatching {
                AudioRecord(
                    source,
                    SAMPLE_RATE,
                    AudioFormat.CHANNEL_IN_MONO,
                    AudioFormat.ENCODING_PCM_16BIT,
                    bufferSize,
                )
            }.getOrNull() ?: continue
            if (created.state == AudioRecord.STATE_INITIALIZED) return created
            runCatching { created.release() }
        }
        return null
    }

    /** 给裸 PCM 套一个标准 44 字节 WAV 头，任何转写接口都认。 */
    private fun wrapWav(pcmData: ByteArray): ByteArray {
        val byteRate = SAMPLE_RATE * 2
        val total = pcmData.size + 44
        val header = ByteArray(44)
        fun putAscii(offset: Int, text: String) {
            text.forEachIndexed { index, ch -> header[offset + index] = ch.code.toByte() }
        }
        fun putIntLE(offset: Int, value: Int) {
            header[offset] = (value and 0xFF).toByte()
            header[offset + 1] = ((value shr 8) and 0xFF).toByte()
            header[offset + 2] = ((value shr 16) and 0xFF).toByte()
            header[offset + 3] = ((value shr 24) and 0xFF).toByte()
        }
        fun putShortLE(offset: Int, value: Int) {
            header[offset] = (value and 0xFF).toByte()
            header[offset + 1] = ((value shr 8) and 0xFF).toByte()
        }
        putAscii(0, "RIFF")
        putIntLE(4, 36 + pcmData.size)
        putAscii(8, "WAVE")
        putAscii(12, "fmt ")
        putIntLE(16, 16)
        putShortLE(20, 1)          // PCM
        putShortLE(22, 1)          // 单声道
        putIntLE(24, SAMPLE_RATE)
        putIntLE(28, byteRate)
        putShortLE(32, 2)          // block align
        putShortLE(34, 16)         // bits per sample
        putAscii(36, "data")
        putIntLE(40, pcmData.size)
        val out = ByteArray(total)
        System.arraycopy(header, 0, out, 0, 44)
        System.arraycopy(pcmData, 0, out, 44, pcmData.size)
        return out
    }
}
