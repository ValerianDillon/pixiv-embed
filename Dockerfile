# 依存の取得はシェルが要るので slim で行い、実行は同じバージョンの distroless で行う。
# distroless はシェル、apt、perl などを持たず、bun が読み込む libc 以外の Debian パッケージの脆弱性を抱えない。
FROM oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d AS install
RUN mkdir -p /temp/prod
# bun.lock は各パッケージの取得元の URL を持つので、手元と同じ取得元から取る。
COPY package.json bun.lock /temp/prod/
# --ignore-scripts: prepare (lefthook install) は開発用で、本番イメージでは要らず、devDependency が無いので失敗する。
RUN cd /temp/prod && bun install --frozen-lockfile --production --ignore-scripts

FROM oven/bun:1.5.0-distroless@sha256:68cb4fac8a13b70a8f4921ef471fef7978959debf5b7381210665a873b354df2 AS release
WORKDIR /app
# distroless には bun ユーザーが無いので、slim の bun ユーザーと同じ 1000:1000 を数値で指定する。
COPY --from=install --chown=1000:1000 /temp/prod/node_modules node_modules
COPY --chown=1000:1000 src ./src
COPY --chown=1000:1000 package.json .

ENV NODE_ENV=production
# Release の tag。publish-image.yml が渡し、bot が利用者の一覧に出す。
ARG APP_VERSION=""
ENV APP_VERSION=${APP_VERSION}
# distroless は SSL_CERT_FILE に Debian の CA 束を設定し、Bun はそこにある証明書を内蔵のルート証明書に足して信頼する。
# 信頼するルートを Bun が内蔵する NSS のバージョンにとどめるため、空にして読ませない。
ENV SSL_CERT_FILE=

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["bun", "-e", "fetch(`http://localhost:${process.env.PORT ?? 3000}/health`).then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

USER 1000:1000

# distroless の ENTRYPOINT は bun なので、CMD の bun と重ならないよう空にする。
ENTRYPOINT []
CMD ["bun", "run", "src/index.ts"]
