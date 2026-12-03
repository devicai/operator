ARG BASE_IMAGE=node:24-bookworm
FROM ${BASE_IMAGE}
USER root
RUN groupadd -g 18080 browserfiles && useradd --no-create-home --uid 18081 --gid 18080 --shell /usr/sbin/nologin browser \
    && usermod -a -G browserfiles node \
    && install -d -o root -g browserfiles -m 3770 /workspace \
    && install -d -o root -g root -m 0755 /opt/devic-browser
WORKDIR /opt/devic-browser
RUN if ! command -v chromium-headless-shell >/dev/null; then apt-get update && apt-get install -y --no-install-recommends chromium-headless-shell fonts-liberation ca-certificates && rm -rf /var/lib/apt/lists/*; fi \
    && if [ -d /home/pptruser/node_modules/puppeteer ]; then ln -s /home/pptruser/node_modules node_modules; else npm install --ignore-scripts --no-audit --no-fund puppeteer@25.18.1 && npm cache clean --force; fi
COPY --chown=root:root client.cjs stream-client.cjs server.cjs profile.cjs private-fields.cjs agent-cursor.cjs viewport-capture.cjs ./
ENV HOME=/home/node
USER 1000:18080
WORKDIR /workspace
