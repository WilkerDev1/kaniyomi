# kaniyomi-anime-bridge — runs Aniyomi (anime) extension APKs on a JVM.
# dex2jar is a regular dependency of the application (see build.gradle.kts).

FROM eclipse-temurin:21-jdk AS builder
WORKDIR /src

# 1) Gradle and dependency layer (cached until the build files change).
COPY gradlew settings.gradle.kts build.gradle.kts gradle.properties ./
COPY gradle ./gradle
RUN ./gradlew --no-daemon --console=plain installDist

# 2) Application.
COPY src/main ./src/main
RUN ./gradlew --no-daemon --console=plain installDist

# glibc is required by QuickJS, so not the alpine flavour.
FROM eclipse-temurin:21-jre AS runtime
RUN groupadd --system --gid 10002 bridge \
 && useradd --system --uid 10002 --gid bridge --home-dir /data --no-create-home --shell /usr/sbin/nologin bridge \
 && mkdir /data \
 && chown bridge:bridge /data

COPY --from=builder /src/build/install/kaniyomi-anime-bridge/lib /app/lib
COPY NOTICE /app/NOTICE

# Sized for a 512 MB container: 256 of heap, up to 152 of code, and the rest for threads and buffers.
# After an OutOfMemoryError nothing can be trusted: exit and let Docker restart it.
ENV JAVA_OPTS="-Xmx256m" \
    MALLOC_ARENA_MAX=2 \
    ANIME_BRIDGE_DATA=/data \
    ANIME_BRIDGE_PORT=4568

USER bridge
VOLUME ["/data"]
EXPOSE 4568

# No curl in the image, and starting a second JVM would not fit in the memory limit.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["bash", "-c", "exec 3<>/dev/tcp/127.0.0.1/${ANIME_BRIDGE_PORT} && printf 'GET /api/health HTTP/1.0\\r\\n\\r\\n' >&3 && head -n 1 <&3 | grep -q ' 200 '"]

# -Xss64m: unlike Android's, Java's regular expressions recurse once per character, and extensions match
# whole pages with them. It only reserves addresses: memory is used if a call goes that deep.
CMD ["sh", "-c", "exec java -XX:+UseSerialGC -Xss64m -XX:MaxMetaspaceSize=112m -XX:ReservedCodeCacheSize=40m -XX:+ExitOnOutOfMemoryError $JAVA_OPTS -cp '/app/lib/*' com.ishiroart.kaniyomi.bridge.MainKt"]
