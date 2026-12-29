ARG TARGETARCH
FROM scratch AS blood-amd64
ADD --checksum=sha256:0c5e90877eda2a174500dbe02f37b35b0c5e771a7e60919b3eb42cb517fd7e84 https://github.com/anomalyco/blood/releases/download/v0.0.25/blood-0.0.25-linux-x86_64.tar.gz /blood.tar.gz
FROM scratch AS blood-arm64
ADD --checksum=sha256:68a0dd09f4386ee8a39c4120857e015fc94afa1830ca98341bb7a0fb294b2249 https://github.com/anomalyco/blood/releases/download/v0.0.25/blood-0.0.25-linux-arm64.tar.gz /blood.tar.gz
FROM blood-${TARGETARCH} AS compiler

FROM debian:bookworm-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl git clang-19 lld-19 build-essential wabt patchelf \
    libssl-dev libsqlite3-dev libargon2-dev libcurl4-openssl-dev libuv1-dev
COPY --from=compiler /blood.tar.gz /tmp/
RUN mkdir -p /opt/blood && tar -xzf /tmp/blood.tar.gz -C /opt/blood
ENV PATH="/opt/blood:/usr/lib/llvm-19/bin:${PATH}"
WORKDIR /src
COPY . .
RUN blood pkg fetch && blood build build.main --dev -o /usr/local/bin/lumen-build
# Avoid rotating the default Blood store across overlay layers. Only builds in /src can share this store.
RUN BLOOD_DB=/tmp/lumen-build-store lumen-build server
RUN cd apps/server/out && mkdir /gpu-notices \
    && sed -n '1,/\*\//p' nvEncodeAPI.h > /gpu-notices/nvEncodeAPI \
    && cd libva-2.17.0/va \
    && for h in va.h va_enc_h264.h drm/va_drm.h; do sed -n '1,/\*\//p' "$h" || exit 1; done > /gpu-notices/libva

FROM scratch AS app
COPY --from=build /src/out/lumen-server /bin/lumen-server
COPY --from=build /src/apps/web/dist /apps/web/dist
COPY packages/database/drizzle /packages/database/drizzle
COPY LICENSE /LICENSE
COPY packages/net/LICENSE.civetweb /licenses/civetweb
COPY --from=build /gpu-notices/ /licenses/

FROM build AS service
RUN BLOOD_DB=/tmp/lumen-build-store lumen-build service

FROM scratch AS linux-package
COPY --from=app / /
COPY --from=service /src/out/service/ /
COPY apps/server/linux/systemd /apps/server/linux/systemd
COPY apps/server/package.json /apps/server/package.json

FROM service AS successor
RUN lumen-build ci upgrade-package

FROM linux-package AS linux-upgrade
COPY --from=successor /src/out/successor/ /

FROM debian:bookworm-slim
WORKDIR /app
ENV LUMEN_HOST=0.0.0.0 \
    LUMEN_DATA_DIR=/data \
    LUMEN_DATABASE_PATH=/data/lumen.sqlite \
    LUMEN_WEB_APP=required \
    NVIDIA_DRIVER_CAPABILITIES=compute,video,utility
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl libssl3 libsqlite3-0 libargon2-1 libcurl4 libuv1 libva2 libva-drm2 mesa-va-drivers \
    && if [ "$(dpkg --print-architecture)" = amd64 ]; then apt-get install -y --no-install-recommends intel-media-va-driver; fi \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --system --gid 10001 lumen \
    && useradd --system --uid 10001 --gid 10001 --create-home lumen \
    && install -d -o 10001 -g 10001 /data /media
COPY --from=app / /app/
USER lumen
VOLUME ["/data","/media"]
EXPOSE 3210 3211
HEALTHCHECK --interval=30s --timeout=5s CMD ["curl","--fail","--silent","--show-error","http://127.0.0.1:3210/health/ready"]
CMD ["/app/bin/lumen-server"]
