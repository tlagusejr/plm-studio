package studio.plm.app.observability

import java.nio.ByteBuffer
import java.nio.channels.FileChannel
import java.nio.file.Files
import java.nio.file.LinkOption.NOFOLLOW_LINKS
import java.nio.file.Path
import java.nio.file.StandardOpenOption.CREATE
import java.nio.file.StandardOpenOption.READ
import java.nio.file.StandardOpenOption.WRITE
import java.time.Duration
import java.time.Instant
import java.time.ZoneOffset
import java.util.UUID
import java.util.zip.GZIPInputStream
import java.util.zip.GZIPOutputStream

/** 한 인스턴스 전용 디렉터리. 호출자가 쓰기와 복원을 직렬화한다. */
internal class ClientErrorJournal(
    private val directory: Path,
    private val codec: ClientErrorCodec,
    private val fileBytes: Int = 10 * 1024 * 1024,
    private val archiveBytes: Long = 100L * 1024 * 1024,
) {
    private val active = directory.resolve("client-errors.jsonl")
    private val archive = Regex("""client-errors-[0-9]{13}-[0-9a-f-]{36}\.jsonl\.gz""")
    private val retention = Duration.ofDays(14)
    private var cleanedAt: Instant? = null

    private fun modified(path: Path) = Files.getLastModifiedTime(path, NOFOLLOW_LINKS).toInstant()

    fun maintain(now: Instant): List<Path> {
        Files.createDirectories(directory)
        check(Files.isDirectory(directory, NOFOLLOW_LINKS))
        val files = Files.newDirectoryStream(directory).use { entries ->
            entries.filter { archive.matches(it.fileName.toString()) && Files.isRegularFile(it, NOFOLLOW_LINKS) }
                .sortedByDescending { it.fileName.toString() }
        }
        var bytes = 0L
        val kept = files.filter { path ->
            val size = Files.size(path)
            if (size > archiveBytes - bytes || modified(path) <= now.minus(retention)) {
                Files.delete(path)
                false
            } else {
                bytes += size
                true
            }
        }
        if (Files.isRegularFile(active, NOFOLLOW_LINKS) && modified(active) <= now.minus(retention)) Files.delete(active)
        cleanedAt = now
        return kept
    }

    private fun rotate(now: Instant) {
        val target = directory.resolve("client-errors-${now.toEpochMilli()}-${UUID.randomUUID()}.jsonl.gz")
        val temp = Files.createTempFile(directory, ".rotate-", ".tmp")
        try {
            Files.newInputStream(active, NOFOLLOW_LINKS).use { input ->
                GZIPOutputStream(Files.newOutputStream(temp, WRITE, NOFOLLOW_LINKS)).use { input.copyTo(it) }
            }
            Files.setLastModifiedTime(temp, Files.getLastModifiedTime(active, NOFOLLOW_LINKS))
            Files.move(temp, target)
            Files.delete(active)
        } finally {
            Files.deleteIfExists(temp)
        }
        maintain(now)
    }

    fun append(event: ClientErrorEvent) {
        val bytes = codec.encode(event)
        val now = event.receivedAt
        if (cleanedAt?.isAfter(now.minus(Duration.ofHours(1))) != true) maintain(now)
        check(Files.isDirectory(directory, NOFOLLOW_LINKS))
        check(bytes.size <= fileBytes)
        var separate = false
        if (Files.exists(active, NOFOLLOW_LINKS)) {
            check(Files.isRegularFile(active, NOFOLLOW_LINKS))
            val size = Files.size(active)
            check(size <= fileBytes)
            // 중단된 쓰기나 개행 없이 끝난 정상 레코드를 그대로 두고 새 줄에서 시작한다.
            separate = size > 0 && FileChannel.open(active, READ, NOFOLLOW_LINKS).use { file ->
                val last = ByteBuffer.allocate(1)
                check(file.read(last, size - 1) == 1)
                last.get(0) != 10.toByte()
            }
            val required = size + bytes.size + if (separate) 1 else 0
            if (required > fileBytes || modified(active).atOffset(ZoneOffset.UTC).toLocalDate() != now.atOffset(ZoneOffset.UTC).toLocalDate()) {
                rotate(now)
                separate = false
            }
        }
        FileChannel.open(active, CREATE, WRITE, NOFOLLOW_LINKS).use { file ->
            val start = file.size()
            file.position(start)
            try {
                val data = ByteBuffer.wrap(if (separate) byteArrayOf(10) + bytes else bytes)
                while (data.hasRemaining()) file.write(data)
                file.force(false)
            } catch (failure: Exception) {
                file.truncate(start)
                throw failure
            }
        }
    }

    /** 시작할 때만 현재 파일과 직전 압축 파일을 각 10 MiB까지 읽는다. 조회 API는 디스크에 접근하지 않는다. */
    fun restore(
        now: Instant,
        capacity: Int,
        readFailed: () -> Unit = { error("로그 파일을 읽을 수 없습니다.") },
        dropped: () -> Unit,
    ): List<ClientErrorEvent> {
        val previous = maintain(now).firstOrNull()
        val events = mutableListOf<ClientErrorEvent>()
        for (path in listOfNotNull(active, previous)) {
            if (events.size == capacity || !Files.exists(path, NOFOLLOW_LINKS)) continue
            val bytes = try {
                check(Files.isRegularFile(path, NOFOLLOW_LINKS))
                Files.newInputStream(path, NOFOLLOW_LINKS).use { input ->
                    (if (path == active) input else GZIPInputStream(input)).use { it.readNBytes(fileBytes + 1) }
                }.also { check(it.size <= fileBytes) }
            } catch (_: Exception) {
                readFailed()
                continue
            }
            var end = bytes.size
            var inspected = 0
            while (end > 0 && events.size < capacity && inspected++ < capacity * 2) {
                val stop = if (bytes[end - 1] == 10.toByte()) end - 1 else end
                var start = stop
                while (start > 0 && bytes[start - 1] != 10.toByte()) start--
                val entry = if (stop - start in 1..1024) {
                    codec.decode(bytes.copyOfRange(start, stop), ClientErrorEvent::class.java)
                } else null
                if (entry != null && entry.receivedAt > now.minus(retention)) events.add(entry) else dropped()
                end = start
            }
        }
        return events
    }
}
