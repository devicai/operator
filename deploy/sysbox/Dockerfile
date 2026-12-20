# Optional host runtime build. The build context only includes the two patches.
FROM golang:1.26.12-bookworm@sha256:d82c8c8dab5c865232fec0667bc1d1e7796800739ec1cac0c9ba88dd744adeb0 AS build
RUN apt-get update && apt-get install -y --no-install-recommends libseccomp-dev patch && rm -rf /var/lib/apt/lists/*
WORKDIR /src
# Submodule commits pinned by nestybox/sysbox v0.7.2.
RUN set -eu; fetch_source() { \
      curl -fsSL --retry 3 "https://codeload.github.com/nestybox/$1/tar.gz/$2" -o source.tgz; \
      echo "$3  source.tgz" | sha256sum -c -; \
      mkdir "$1"; tar -xzf source.tgz --strip-components=1 --no-same-owner -C "$1"; rm source.tgz; \
    }; \
    fetch_source sysbox-runc 583e8008fcf5018a40201c28505a500292fe2c83 fb31fbac9d9250d78e4903aa8107e2afa9d7e184dfdf31dfbc79c5619b7963e5; \
    fetch_source sysbox-ipc 2e39ef01a0aace7fb3c599c97a5f82d1e7117773 bd6667d610d94b439f6cd9204165fc67153959a00c6df758f42b647c6894b817; \
    fetch_source sysbox-libs af547406cfca19a8a41f5830e06791d776f9ab7e 5d673c515656ee02cdf28b1a2f99da182fd260f0988422af3212669719e9853b
WORKDIR /src/sysbox-runc
ENV GOTOOLCHAIN=local GOMAXPROCS=2
RUN go mod download && go mod verify
RUN apt-get update && apt-get install -y --no-install-recommends protobuf-compiler libprotobuf-dev && rm -rf /var/lib/apt/lists/*
RUN --network=none go install -mod=readonly google.golang.org/protobuf/cmd/protoc-gen-go && \
    for dir in ../sysbox-ipc/*Grpc/*Protobuf; do \
      (cd "$dir" && protoc -I. -I/usr/include --go_out=. *.proto) || exit 1; \
    done
COPY sysfs-netns.patch /src/
RUN --network=none patch --batch --fuzz=0 -p1 < /src/sysfs-netns.patch && \
    CGO_ENABLED=1 go build -mod=readonly -buildvcs=false -trimpath \
      -tags 'seccomp apparmor idmapped_mnt netgo osusergo' \
      -ldflags '-extldflags -static -X main.edition=CE -X main.version=0.7.2+operator.netns.1 -X main.commitId=583e8008fcf5018a40201c28505a500292fe2c83 -X main.builtBy=Operator' \
      -o /out/sysbox-runc . && /out/sysbox-runc --version
WORKDIR /src/sysbox-fs
RUN curl -fsSL --retry 3 https://codeload.github.com/nestybox/sysbox-fs/tar.gz/201ec1380ba5af0c8a677b718c7c3805af2b280c -o source.tgz && \
    echo "0de0fda95686c0c118640616ed40da8f244b2f7a267e9c220f7ffdd544680c87  source.tgz" | sha256sum -c - && \
    tar -xzf source.tgz --strip-components=1 --no-same-owner && rm source.tgz
RUN curl -fsSL --retry 3 https://codeload.github.com/nestybox/fuse/tar.gz/5ce319439091b08f33b149cb2482039f1b0a24fe -o source.tgz && \
    echo "91e00b9d6626dd8988683bc67048cfa6d2a62bfdf3295749eac9bd30409863b6  source.tgz" | sha256sum -c - && \
    tar -xzf source.tgz --strip-components=1 --no-same-owner -C bazil && rm source.tgz && go mod download && go mod verify
COPY sysfs-readonly.patch /src/
RUN --network=none patch --batch --fuzz=0 -p1 < /src/sysfs-readonly.patch && \
    CGO_ENABLED=1 go build -mod=readonly -buildvcs=false -trimpath \
      -tags 'netgo osusergo' \
      -ldflags '-extldflags -static -X main.edition=CE -X main.version=0.7.2+operator.netns.1 -X main.commitId=201ec1380ba5af0c8a677b718c7c3805af2b280c -X main.builtBy=Operator' \
      -o /out/sysbox-fs ./cmd/sysbox-fs && /out/sysbox-fs --version
FROM scratch
COPY --from=build /out/sysbox-runc /sysbox-runc
COPY --from=build /out/sysbox-fs /sysbox-fs
COPY --from=build /src/sysbox-runc/LICENSE /LICENSE
COPY --from=build /src/sysbox-fs/LICENSE /LICENSE.sysbox-fs
