# Use providers/hetzner as the build context. Supply the matching controller image.
ARG OPERATOR_IMAGE=operator:local
FROM golang:1.26.10-alpine@sha256:87c65a688975c0b1d4585d204874c45ca78354670e3a5f11368c5a492303d696 AS helper
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download && go mod verify
COPY main.go ./
RUN CGO_ENABLED=0 go build -mod=readonly -trimpath -ldflags="-s -w" -o /operator-hcloud .

FROM ${OPERATOR_IMAGE}
COPY --from=helper /operator-hcloud /usr/local/bin/operator-hcloud
