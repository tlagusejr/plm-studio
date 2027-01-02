package studio.plm.pdm.shared

import org.springframework.beans.factory.config.BeanFactoryPostProcessor
import org.springframework.beans.factory.config.ConfigurableListableBeanFactory
import org.springframework.context.EnvironmentAware
import org.springframework.core.env.Environment
import org.springframework.stereotype.Component
import java.nio.file.Path

/** 로컬 금고 설정과 독립된 명시적 선택. 경로가 toString이나 바인딩 오류에 포함되지 않게 한다. */
class SharedVolumeSettings(
    val root: String,
    val id: String,
    val isolated: Boolean,
    val mysql: Boolean,
    /** 운영자가 명시한 파일시스템 내부 경로. 생략하면 장치 루트만 허용한다. */
    val bindRoot: String? = null,
    /** 쓰기 전에 모든 문서가 아니라 그 쓰기가 다루는 문서의 파일만 확인한다. 기본은 전체 확인이다. */
    val relevantWrites: Boolean = false,
) {
    companion object {
        const val PREFIX = "plm.pdm.volume"

        // mountinfo에서 이스케이프가 필요 없는 정규 절대 경로만 비교한다. 호스트 경로를 앱에서 해석하지 않는다.
        private val absolutePath = Regex("/[A-Za-z0-9_./-]+")
        private val temporaryPaths = listOf("/tmp", "/var/tmp", "/run", "/dev/shm")

        internal fun canonicalDirectory(value: String): Boolean {
            if (!absolutePath.matches(value)) return false
            val path = Path.of(value)
            return path.normalize().toString() == value && temporaryPaths.none { path.startsWith(it) }
        }

        private fun temporaryH2(url: String): Boolean {
            if (!url.startsWith("jdbc:h2:file:")) return false
            return runCatching {
                val db = Path.of(url.removePrefix("jdbc:h2:file:").substringBefore(';'))
                val temp = Path.of(System.getProperty("java.io.tmpdir")).toRealPath()
                db.isAbsolute && db.normalize() == db && db.parent.toRealPath() == db.parent && db.parent.startsWith(temp) && db.parent != temp
            }.getOrDefault(false)
        }

        fun selected(env: Environment): SharedVolumeSettings? {
            val provider = env.getProperty("$PREFIX.provider")
            val root = env.getProperty("$PREFIX.root")
            val id = env.getProperty("$PREFIX.id")
            val test = env.getProperty("$PREFIX.isolated-test")
            val bindRoot = env.getProperty("$PREFIX.bind-root")
            val writeCheck = env.getProperty("$PREFIX.write-check")
            if (provider == null && root == null && id == null && test == null && bindRoot == null && writeCheck == null &&
                !env.containsProperty("$PREFIX.inspect")) return null
            check(provider == "shared") { "공유 저장소 제공자를 명시하세요." }
            check(!env.getProperty("plm.pdm.vault.enabled", Boolean::class.java, false)) { "두 문서 저장소를 함께 켤 수 없습니다." }
            check(!root.isNullOrBlank() && id != null && id.matches(Regex("[A-Za-z0-9][A-Za-z0-9_-]{0,63}"))) {
                "공유 저장소 루트와 볼륨 식별자가 필요합니다."
            }
            check(writeCheck == null || writeCheck == "full" || writeCheck == "relevant") { "공유 저장소 쓰기 확인은 full 또는 relevant여야 합니다." }
            val profiles = env.activeProfiles.toSet()
            val url = env.getProperty("spring.datasource.url").orEmpty()
            val mysql = url.startsWith("jdbc:mysql://") && env.getProperty("spring.datasource.driver-class-name") == "com.mysql.cj.jdbc.Driver"
            val isolated = profiles == setOf("test") && test == "true"
            if (isolated) {
                check(url.startsWith("jdbc:h2:mem:") || temporaryH2(url) ||
                    (mysql && url.substringBefore('?').endsWith("/plm_test"))) { "격리 시험 DB가 필요합니다." }
            } else {
                check(profiles == setOf("prod", "mysql") && mysql && (test == null || test == "false")) {
                    "공유 저장소는 prod의 MySQL 또는 격리 시험에서만 허용합니다."
                }
            }
            if (bindRoot != null) {
                check(!isolated && canonicalDirectory(bindRoot) && canonicalDirectory(root)) {
                    "공유 저장소 바인드 설정에는 운영용 정규 절대 경로가 필요합니다."
                }
            }
            return SharedVolumeSettings(root, id, isolated, mysql, bindRoot, relevantWrites = writeCheck == "relevant")
        }
    }
}

/** 기존 StartupSafetyGuard가 끝난 뒤, 테스트 속성까지 반영된 환경을 DB 빈 생성 전에 검사한다. */
@Component
class SharedVolumeGuard : EnvironmentAware, BeanFactoryPostProcessor {
    private lateinit var env: Environment

    override fun setEnvironment(environment: Environment) {
        env = environment
    }

    override fun postProcessBeanFactory(beanFactory: ConfigurableListableBeanFactory) {
        SharedVolumeSettings.selected(env)?.let { beanFactory.registerSingleton("sharedVolumeSettings", it) }
    }
}
