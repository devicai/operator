FROM alpine:3.23
RUN apk add --no-cache iptables
COPY --chmod=0555 network.sh /network.sh
ENTRYPOINT ["/network.sh"]
