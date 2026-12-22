## MUST（本番運用でこれが無いと事故る）

- [x] **セキュリティヘッダー**（helmet相当）— 「これなしで公開するのはほぼありえない」と明言
- [x] **CORS**
- [x] **構造化ロギング**（JSON、相関ID/Request ID込み）
- [x] **Body parsing**（サイズ制限込み）
- [x] **エラーハンドリング**（グローバルハンドラ）＋ **404ハンドラ**
- [x] **認証（Authentication）**／**認可（Authorization）**
- [x] **バリデーション**（スキーマ駆動、型推論と連動、"ほぼ必須級"）
- [x] **Context拡張**（user/requestId/loggerを型付きで流す仕組み）
- [x] **Middleware scope**（global / router / route の3段階composition）
- [x] **CSRF対策**（`csrf()`。Origin / Sec-Fetch-Site / Referer チェック方式、トークンなし）
- [x] **セッション**（`session()`。署名付きcookie＋ストアinterface、ローテーション/regenerate/destroy）
- [x] **クライアントIP＋trust proxy**（`ctx.clientIp` はソケットIP、`clientIp({ trustProxy })` が XFF 解釈を集約。rate-limit既定キーは XFF を信頼しない）
- [x] **ヘルスチェック＆Graceful Shutdown**（K8s/ECS運用前提なら必須、後付けだとライフサイクル設計をやり直す羽目になる）

## SHOULD（強く推奨。ただし条件付き／後付け可）

- [x] **Cookie対応**（`cookie()` でparse、`setCookie()` で書き込み。Web標準準拠）
- [x] **圧縮**（`compress()`。`Bun.gzipSync`利用、Vary/エンコード済みレスポンスはスキップ。※CDN/プロキシ層で担保済みなら不要）
- [x] **レート制限**（`rateLimit()`。`store`インターフェースで差し替え可能、デフォルトはメモリストア。マルチインスタンスならRedisストア実装を差し込む）
- [x] **Timeout / Request size limit**（`timeout()` で408+AbortSignal露出、bodyサイズ制限は `body()` に組み込み済み）
- [x] **Lifecycle hooks**（startup/shutdown。`onStart`/`onShutdown`/`app.start()`。DB・Redis・queue・telemetry絡みで必要）
- [x] **Plugin composition**（機能をパッケージ化して丸ごと登録できる仕組み。`app.plugin()`）
- [ ] **Streaming**（ReadableStream/AsyncIterableを第一級に扱う。"deeHonoの思想とかなり相性がいい"と明記）
- [ ] **Fastify流plugin encapsulation思想の輸入**（デフォルト隔離・共有は明示）
- [x] **Guard入力のStandard Schema準拠**（Zod依存を強制しない設計。`validate()` はStandard Schema V1に準拠）

## WANT（あれば便利、優先度は明確に低いと書かれている）

- [ ] Method override（必須でないと明記）
- [ ] Content negotiation（JSON API中心なら重要度は下がる）
- [ ] Static file配信（APIフレームワークなら必須ではない）
- [ ] WebSocket（Bunベースなら重要、という条件付き）
- [ ] SSE（LLM時代には重要度が上がる、という条件付き）
- [ ] OpenAPI自動生成（"必須ではないケースもある"と明記）
- [ ] Hono RPC的な型安全クライアント生成（"必須ではないけど魅力的"と明記）

## （+α）明確に入れては行けないもの。

MUST/SHOULD/WANTの枠には収まらないが、設計上重要な否定形の主張なので削らずに残す：

- DIコンテナ
- Fastifyの全ライフサイクルフックのフル移植（onRequest〜onResponse）
- Middleware priority system
- ディレクトリ自動探索によるMagic middleware登録
- ORM/DI/Validationをフレームワーク本体に結合させること

