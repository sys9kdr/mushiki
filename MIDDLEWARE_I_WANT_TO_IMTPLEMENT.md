リアリスティックな開発で「絶対必要」なものは、どのフレームワークでも本番稼働に耐えるアプリを作るうえで欠かせない土台です。  
ここでは **Hono**, **Express**, **Fastify** それぞれの代表的なミドルウェア/プラグインを、必要機能ごとに並べます。

---

## リアリスティックな開発に必須のプラグイン・ミドルウェア

### 1. ロギング
- **Hono** : `hono/logger`（組み込み）
- **Express** : `morgan`
- **Fastify** : `pino`（デフォルトで内蔵） / 好みで `@fastify/logger` に上書き

### 2. CORS
- **Hono** : `hono/cors`
- **Express** : `cors`
- **Fastify** : `@fastify/cors`

### 3. セキュリティヘッダー（Helmet系）
- **Hono** : `hono/secure-headers`
- **Express** : `helmet`
- **Fastify** : `@fastify/helmet`

### 4. リクエストボディのパース
- **Hono** : `hono/body-parser` または組み込み `c.req.json()` 等
- **Express** : `express.json()`, `express.urlencoded({ extended: true })`（組み込み）
- **Fastify** : 組み込み（`fastify.addContentTypeParser` で拡張可能）、ファイルは `@fastify/multipart`

### 5. レート制限（Rate Limiting）
- **Hono** : `hono/rate-limiter`（Cloudflare Workersなどでも）
- **Express** : `express-rate-limit`
- **Fastify** : `@fastify/rate-limit`

### 6. 圧縮（Compression）
- **Hono** : `hono/compress`
- **Express** : `compression`
- **Fastify** : `@fastify/compress`

### 7. 認証（JWT / セッション / クッキー）
- **Hono** : `hono/jwt` / Cookie操作は `hono/cookie`
- **Express** : `jsonwebtoken`＋`cookie-parser`、セッションは `express-session`
- **Fastify** : `@fastify/jwt`、`@fastify/cookie`、セッションは `@fastify/secure-session` または `@fastify/session`

### 8. 入力バリデーション
- **Hono** : `hono/validator`（組み込み、Zodなどと統合可）
- **Express** : `express-validator`、または `zod` + カスタムミドルウェア
- **Fastify** : ルートスキーマ（JSON Schema）が標準。追加で `@fastify/type-provider-zod` など

### 9. エラーハンドリング
- **Hono** : `app.onError`（組み込み）
- **Express** : エラーハンドリングミドルウェアを自作（asyncエラーの捕捉に `express-async-errors` が事実上必須）
- **Fastify** : `setErrorHandler`（組み込み）

### 10. 静的ファイル配信（開発時・小規模本番）
- **Hono** : `hono/serve-static`
- **Express** : `express.static`（組み込み）
- **Fastify** : `@fastify/static`

これらは「ないと本番で困る」レベルのものです。

---

## 必須ではないが感動・感心したもの

### Hono の驚きポイント
- **`hono/jsx` / `hono/jsx-renderer`**  
  React無しでJSXをSSRできる軽量なテンプレートエンジン。パフォーマンスが非常に高く、エッジでも動く。
- **`hono/client` (RPCクライアント)**  
  サーバーの型定義をクライアントに共有し、APIコールを型安全に行える。tRPCライクな開発体験が信じられないほど薄く実現されている。
- **`hono/timeout`**  
  エッジ環境でタイムアウト制御が簡潔に書ける。短命なリクエストを捌くのに驚くほどマッチしている。
- **`hono/cache`**  
  非常にシンプルなキャッシュ制御ミドルウェア。CDNと連携しやすく、発想がエッジネイティブ。
- **驚異的なバンドルサイズとマルチランタイム対応**  
  ミドルウェアではないが、30KB未満でDeno、Bun、Cloudflare Workers、AWS Lambdaなどどこでも動く設計は感動的。

### Express の驚きポイント
- **`express-async-errors`**  
  非同期ルートのエラーを自動でキャッチし、一括ハンドリング可能にする。コード一行追加するだけで世界が変わる。必須に近いが、無くても（面倒だが）try-catchを書けば動くためこちらに。
- **`express-status-monitor`**  
  リアルタイムのサーバー状態（CPU、メモリ、レスポンスタイム、リクエスト数など）を `/status` で可視化。開発者体験が一段上がる。
- **`connect-flash`**  
  リダイレクト後の一時メッセージ表示が美しく書ける。古いが、シンプルなフォーム送信後のUXにいまだに光る。
- **`morgan` のカスタムフォーマット自由度**  
  小さいが、開発・デバッグ時にここまで細かくログ出力できるのはありがたい。`express` の精神「必要なものを自分で組み立てる」を感じる。

### Fastify の驚きポイント
- **スキーマベースの自動シリアライズ/バリデーション**  
  ルートにJSON Schemaを書くだけで、リクエスト検証とレスポンスの高速シリアライズが自動化される。生産性とパフォーマンスが両立する世界観に感心する。
- **`@fastify/swagger` + `@fastify/swagger-ui`**  
  スキーマ定義からOpenAPIドキュメントが自動生成され、`/documentation` でSwagger UIが即座に利用可能。ここまで統合が深いと、ドキュメントを書く習慣が自然と身につく。
- **`@fastify/reply-from`**  
  プロキシ機能。バックエンド・フォー・フロントエンド（BFF）やAPIゲートウェイを信頼できる速度で構築できる。
- **プラグインのカプセル化とスコープ**  
  機能そのものではないが、プラグインごとに独立したコンテキストを注入し、互いに影響を与えずに機能を組み合わせられる設計思想。大規模開発での破綻のしにくさは感動もの。
- **`fastify-now`（コミュニティ）**  
  ファイルベースルーティングを実現する。Next.js のような開発体験を Fastify 上で得られ、コードの見通しが劇的に良くなる。

---

どのフレームワークも「実戦で困らない」設計が進化していて、最低限の構成さえ押さえれば幸せに開発できます。特に Hono のエッジ特化設計、Fastify のスキーマ駆動、Express の膨大なエコシステムはそれぞれ唯一無二の魅力です。

---

必須（リアリスティック／本番向け開発でほぼ必ず入れるべきもの）

Express
helmet**  
  セキュリティ関連ヘッダーをまとめて設定。これなしで公開するのはほぼありえない。
cors**  
  フロントエンドが別ドメインの場合必須。設定をちゃんと書く。
express.json() / express.urlencoded()**（built-in）  
  bodyパース。limitを必ず設定する。
express-rate-limit**  
  公開APIなら必須レベル。DoSやブルートフォース対策。
morgan* または *pino + pino-http**  
  リクエストログ。本番では構造化ログ推奨。
compression**  
  レスポンス圧縮。帯域節約と体感速度向上。
カスタムエラーハンドリングミドルウェア**（最後に置く）  
  統一されたエラーレスポンスとログ。

Fastify
@fastify/cors**
@fastify/helmet**
@fastify/rate-limit**
内蔵ロガー（Pino）**  
  デフォルトで高性能。設定を本番向けにするだけで十分。
@fastify/sensible**  
  まともなHTTPエラーとユーティリティが揃う。ほぼ必須クラス。
JSON Schemaバリデーション**（Fastify本体機能）  
  リクエスト/レスポンスのスキーマを書く文化が強い。これを活かすのが現実的。

Hono
cors**（built-in）
logger**（built-in）
jwt / bearerAuth / basicAuth**（built-in）  
  認証の基本はこれで足りるケースが多い。
compress**（built-in）
requestId**（built-in）  
  トレーシングの基礎。
@hono/zod-validator**（またはValibotなど）  
  型安全バリデーション。現実的な開発ではほぼ必須。
hono-rate-limiter**（または同等）  
  レートリミット。

共通して「セキュリティ（ヘッダー・CORS・レートリミット）」「ログ」「body/validation」「エラーハンドリング」が最低ライン。

必須ではないが、使って感動・感心したもの

Express
passport**（特に戦略の柔軟性）  
  OAuthや複雑な認証フローをきれいに分離できる点に感心。
multer**  
  ファイルアップロードの扱いが素直で、長年使っても安心感がある。
express-zod-api** や類似の型安全ラッパー  
  Expressに型とOpenAPIを無理やり載せる試みが面白い（ただし重くなる）。

Fastify
@fastify/swagger + @fastify/swagger-ui**（またはScalar）  
  ルートスキーマからOpenAPIが自動生成される体験は本当に気持ちいい。スキーマ駆動の恩恵を最大限感じる。
@fastify/autoload**  
  ディレクトリ構造でプラグインとルートを自動ロードする仕組みが洗練されている。大規模化しても綺麗に保てる。
プラグインのencapsulation（スコープ）**  
  本体の設計思想。ミドルウェアがグローバルに漏れない点が非常に感心する。

Hono
hono/client（型安全RPC）**  
  サーバーのルート定義からクライアントの型がほぼ自動で出る体験は衝撃的。OpenAPIを書かなくても型が繋がる。
@hono/zod-validator + Zodの組み合わせ**  
  バリデーション結果がContextに型付きで入る流れが極めて自然で美しい。
built-in middlewareの軽さとWeb Standards準拠**  
  エッジで動くのに必要なものが全部揃っていて、依存が少ない点に感動する。
JSXサポート（サーバーサイド）**  
  フルスタック的な書き方が軽量にできる点。

まとめの感覚
Expressは「エコシステムの豊富さ」で勝てるが、必須ミドルウェアを自分で組み合わせる必要がある。
Fastifyは「スキーマとプラグイン設計」が優秀で、OpenAPI周りが特に感動しやすい。
Honoは「型と軽さ」が突出していて、zod-validatorとRPCクライアントが特に心に刺さる。

現実的な開発ではまず上の必須リストを固め、その後で感動系を入れていくのがおすすめです。

--- 

TypeScriptとNode.jsでのサーバーサイド開発を前提とした場合、堅牢なプロダクション運用に耐えうる構成として、以下の機能レイヤーごとのミドルウェア/プラグイン選定がリアリスティックな開発において不可欠だと考えています。

## 1. プロダクション開発で「絶対に外せない」必須レイヤー

| 機能（目的） | Hono | Fastify | Express |
| --- | --- | --- | --- |
| **バリデーション・型推論** | `@hono/zod-validator` | `fastify-type-provider-zod` | `zod-express-middleware` |
| **セキュリティ・CORS** | `hono/cors`<br>

<br>`hono/secure-headers` | `@fastify/cors`<br>

<br>`@fastify/helmet` | `cors`<br>

<br>`helmet` |
| **構造化ロギング** | `hono-pino` | (組み込みのPinoを利用) | `pino-http` |
| **レートリミット** | `hono-rate-limiter` | `@fastify/rate-limit` | `express-rate-limit` |
| **API仕様書自動生成** | `@hono/zod-openapi` | `@fastify/swagger` | `swagger-ui-express` |

* **バリデーション・型推論:** 外部からの入力を信用せず、スキーマ定義（Zodなど）で弾くのは必須です。同時に、それがそのままTypeScriptの型として推論されるエコシステムを選ぶことで、開発効率と安全性が劇的に向上します。
* **構造化ロギング:** 運用フェーズのトラブルシューティングにおいて、JSON形式の構造化ログ（Pino等）は必須です。Fastifyがフレームワーク本体に極めて高速なPinoを標準搭載しているのは、バックエンド開発において大きなアドバンテージです。
* **API仕様書自動生成:** 必須ではないケースもありますが、フロントエンド（あるいは外部の協業チーム）とのインターフェースの認識齟齬を防ぐため、コードの実装（バリデーションスキーマ）からOpenAPI仕様書を自動生成する仕組みは、現代の開発において標準的に組み込むべきです。

---

## 2. 必須ではないが、感動・感心したプラグイン / アプローチ

これらは「なくてもシステムは動く」ものの、アーキテクチャの美しさや開発体験（DX）を劇的に引き上げてくれると感じたものです。

* **Hono: RPC機能 (`hono/client` または `hc`)**
バックエンドで定義したルーティングとレスポンスの型情報を、そのままフロントエンドへ持ち込める機能です。GraphQLやtRPCのような巨大なツールセットを導入せずとも、数行でEnd-to-Endの型安全な通信が実現する体験は非常に秀逸です。
* **Hono: `hono/jsx**`
Reactなどの巨大なフロントエンドライブラリに依存せず、サーバーサイドで直接JSXをレンダリングできる組み込み機能です。HTMXなどと組み合わせることで、複雑なSPA（Single Page Application）を構築しなくてもリッチなUIを提供できます。最新のDXを持ちながらも、どこか「枯れた技術の水平思考」を感じさせる、シンプルで堅牢なアーキテクチャを実現できる点に感心しました。
* **Fastify: `@fastify/autoload**`
ディレクトリ構造をそのままルーティングやプラグインの登録にマッピングする公式プラグインです。規模が大きくなりやすいサーバーサイド開発において、ルーティングファイルの肥大化を防ぎ、モジュールを美しく分割・自動読み込みしてくれる思想のスマートさに感動します。
* **Fastify: `fastify-type-provider-zod**`
単なるバリデーションミドルウェアにとどまらず、Fastifyのコアの型システムにZodのスキーマを直接注入（Type Provider）できる仕組みです。リクエストのBodyやQueryから、レスポンスの型までが完全に推論されるようになり、開発中の認知負荷を大きく下げてくれます。

---

いい切り分けだね。三者三様の設計思想が透けて見えるリストになるから、機能単位でまとめて、フレームワークごとの実装差も添える。

## 絶対に必要なもの(本番でこれが無いと事故る)

- **CORS** — cors (Express) / @fastify/cors / hono/cors(Honoはコア内蔵)。設定ミスの温床なのでoriginをワイルドカードにしないことだけは死守。
- **セキュリティヘッダー** — helmet / @fastify/helmet / hono/secure-headers。CSP・HSTS等。セキュリティ監査で必ず突かれる。
- **構造化ロギング** — morgan/pino-http (Express) / hono/logger+pino。Fastifyは標準でpinoベースのロガーを内蔵していて、ここは後付けの2つと一線を画す。JSON構造化されてないログは本番のインシデント対応で実質使い物にならない。
- **バリデーション** — Express: zod手動 or express-validator。Hono: @hono/zod-validator。Fastifyだけはミドルウェアではなくコア機能で、ルートごとにJSON Schemaを宣言する設計になっている——ここは「後付け」と「コア機能」の思想差が一番出るポイント。
- **エラーハンドリング** — 現在デフォルトのExpress 5では非同期のミドルウェアやルートで発生した例外は自動的にエラーハンドリングミドルウェアに渡されるようになった。Fastify: setErrorHandler。Hono: app.onError()。かつて必須だったexpress-async-errorsは、v4のレガシー資産を触っているのでない限りもう不要。
- **レート制限** — express-rate-limit / @fastify/rate-limit / third-party or自前実装。マルチインスタンス運用ならRedisストア必須(メモリストアはインスタンス間で共有されず無意味)。
- **圧縮** — compression / @fastify/compress / hono/compress。ただしCDN/リバースプロキシ層で担保済みならアプリ層は不要なことも多い、思考停止で入れるものではない。
- **認証/JWT** — passport (Express) / @fastify/jwt / hono/jwt(これもHono内蔵)。
- **マルチパート/アップロード** — multer / @fastify/multipart。Honoは`c.req.parseBody()`がコアでmultipart/form-dataまで面倒を見るので、そもそも別パッケージが要らない。
- **ヘルスチェック & Graceful Shutdown** — K8s/ECS運用なら必須。terminus等。後から入れようとすると全体のライフサイクル設計をやり直すことになる。
- **リクエストID/相関ID** — AsyncLocalStorageベース。分散トレーシングの起点なので最初から仕込んでおくべき類のもの。

## 必須ではないが感心した設計

- **Fastifyのカプセル化コンテキスト** — avvioベースのプラグイン登録で、デコレーターやフックはデフォルトで親→子にしか伝播せず、子→親には漏れない。fastify-pluginで明示的にオプトインしない限りスコープが隔離される。「デフォルトは隔離、共有は明示」という思想はDIコンテナのスコープ管理に近く、ミドルウェアの副作用汚染を構造で防いでいる。
- **Fastifyのスキーマ駆動シリアライゼーション** — 同じJSON Schemaをバリデーションだけでなくfast-json-stringifyによるレスポンス高速化にも使い回す。ひとつの宣言がバリデーション・シリアライズ・OpenAPIドキュメントの3役を兼ねてコンパイル時最適化される設計は筋がいい。
- **HonoのRPCクライアント(hc)** — ルーター定義からTypeScriptの型だけで完全に型安全なクライアントを生成する。コード生成もOpenAPI specも不要。Web標準のRequest/Responseに完全に乗っているからこそ成立している。
- **Honoのランタイム非依存設計** — Node.js、Bun、Deno、Cloudflare Workers、AWS Lambda、Vercel、Netlify、Fastly Computeなど、Fetch APIを話すランタイムなら無改修で動く。ミドルウェアの合成可能性とランタイム抽象化を同時に達成している構造は素直に感心する。
- **Standard Schema** — Zod/Valibot/ArkTypeの作者たちが共同で策定したわずか60行程度のTypeScript仕様で、tRPCやTanStack Form、TanStack Routerなどが対応し始めている。バリデーションライブラリをフレームワーク非依存の差し替え可能な部品にした——個別のミドルウェア設計というより「エコシステム全体の抽象化契約」の設計として一番筋がいい。

正直、この2つのうち設計判断に効くのは後者だけだと思う。前者は既知のチェックボックス埋めで、Funaの意思決定には直結しない。

ひとつ気になる論点を投げておく。Guardフェーズの入力をStandard Schema準拠にしておけば、Zodへの依存を強制せずに済む。さらにFastifyのようにGuardの出力型をそのままシリアライズ側にも使い回せれば、「バリデーションとレスポンス整形を同じ宣言でコンパイルする」という筋の良さをFunaにも輸入できる。これ、すでに検討済み?それとも今のGuardは「ただの型付きミドルウェア」止まりのイメージ?

---

かなり実務寄りに切ると、**「middleware がある」だけでは全然足りない**。deeHonoを実用フレームワークとして成立させるなら、まず「アプリケーションを組み立てるための最低限の拡張点」を揃えるべき。

## 1. 絶対にリアリスティックな開発に必要

### Middleware

| 機能                           |   必須度 | 理由                                 |
| ---------------------------- | ----: | ---------------------------------- |
| **CORS**                     | ★★★★★ | APIをブラウザから叩くならほぼ必須                 |
| **Logger / Request logging** | ★★★★★ | 本番運用でリクエストを追えないと厳しい                |
| **Request ID**               | ★★★★★ | ログ・トレース・障害調査の基礎                    |
| **Error handling**           | ★★★★★ | 例外→HTTP responseの統一                |
| **Authentication**           | ★★★★★ | Bearer/JWT/API Key等                |
| **Authorization**            | ★★★★★ | role/permission等                   |
| **Body parsing**             | ★★★★★ | JSON / form / text等                |
| **Cookie**                   | ★★★★☆ | セッション・認証・CSRF等                     |
| **Compression**              | ★★★★☆ | gzip/br等                           |
| **Security headers**         | ★★★★☆ | CSP, HSTS, X-Content-Type-Options等 |
| **Rate limiting**            | ★★★★☆ | 公開APIならほぼ必須                        |
| **Timeout**                  | ★★★★☆ | ハングしたhandlerからサーバーを守る              |
| **Request size limit**       | ★★★★☆ | DoS対策として重要                         |
| **Method override**          | ★★☆☆☆ | REST/HTML form系では便利だが必須ではない        |

ここで重要なのは、**これらを全部「巨大なmiddleware framework」にする必要はない**ということ。

deeHonoの設計なら、

```ts
app.use(cors())
app.use(logger())
app.use(requestId())
app.use(auth())
app.use(rateLimit())
```

みたいなcompositionができれば十分。

---

# 2. Pluginとして絶対欲しいもの

Middlewareとは少し違って、**アプリケーション機能を拡張する仕組み**。

### 最重要

#### ① Global error handler

```ts
app.onError((error, c) => {
  ...
})
```

これはほぼ必須。

特に重要なのは、

```text
throw Error
      ↓
framework
      ↓
HTTP response
```

を一貫して制御できること。

---

#### ② 404 handler

```ts
app.notFound((c) => ...)
```

これも地味だけど必要。

---

#### ③ Lifecycle hooks

最低限、

```text
startup
shutdown
```

が欲しい。

DB connection、Redis、queue、telemetryなどを扱うときに必要。

理想的には：

```ts
app.onStart(...)
app.onStop(...)
```

程度でいい。

---

#### ④ Context extension

これがdeeHonoではかなり重要。

例えば、

```ts
app.use(auth())

app.get("/me", (c) => {
  const user = c.get("user")
})
```

みたいな、

```text
Request
  ↓
Context
  ├── user
  ├── requestId
  ├── logger
  ├── db
  └── ...
```

という拡張。

ただし**巨大なDI containerにはしない**ほうがいい。

---

#### ⑤ Middleware scope

これもかなり重要。

```ts
app.use(...)
router.use(...)
route.use(...)
```

の3段階。

特に、

```ts
app.use(auth())

api.use(rateLimit())

admin.use(adminAuth())
```

が自然にできること。

---

#### ⑥ Plugin composition

例えば、

```ts
app.use(auth())
app.use(cors())
app.use(observability())
```

だけでなく、

```ts
app.use(apiPlugin())
```

のようにpluginが内部で複数middleware/routes/hooksを登録できる。

これがあると、

```text
authentication
observability
database
OpenAPI
```

などを丸ごとパッケージ化できる。

---

# 3. Express / Fastify / Honoから見て「これは現実に欲しい」

ここは少し上の層。

### Validation

**ほぼ必須級。**

```ts
app.post("/users", {
  body: UserSchema
}, handler)
```

あるいは

```ts
app.post("/users", validate(UserSchema), handler)
```

。

ただしdeeHono自身がZod等に強く依存する必要はない。

```ts
type Validator<T> = ...
```

というinterfaceだけ提供するのが綺麗。

---

### Content negotiation

```text
Accept
Content-Type
```

の処理。

JSON APIだけなら重要度は落ちるけど、HTTP frameworkとしてはかなりまともな機能。

---

### Static files

API frameworkなら絶対ではない。

ただ、

```ts
app.static("/assets", "./public")
```

くらいは便利。

---

### WebSocket

現代のBunベースならかなり重要。

特にBun.serveのWebSocketと自然に繋がるなら強い。

---

### SSE

これは**LLM時代にはかなり重要**。

```ts
app.get("/stream", sse(...))
```

を綺麗に扱えるとかなり実用的。

---

### Streaming

SSEだけではなく、

```text
ReadableStream
AsyncIterable
Response
```

を第一級に扱えること。

これはdeeHonoの思想とかなり相性がいい。

---

# 4. 必須ではないけど「感動した / 感心した」もの

ここはかなり面白い。

## Fastify

### Plugin encapsulation

これ、かなり賢い。

```text
app
 ├── plugin A
 │    ├── routes
 │    └── decorators
 │
 └── plugin B
      ├── routes
      └── decorators
```

という**pluginごとのスコープ**。

単なるmiddlewareより遥かに強い。

deeHonoがplugin architectureを作るなら、ここは研究対象。

---

### Decorators

Fastifyの

```ts
fastify.decorate(...)
fastify.decorateRequest(...)
fastify.decorateReply(...)
```

はかなり良い。

ただしdeeHonoでは、

```ts
context
```

に寄せたほうがTypeScriptとの相性は良さそう。

---

### Lifecycle hooks

Fastifyの

```text
onRequest
preParsing
preValidation
preHandler
preSerialization
onSend
onResponse
onError
```

は凄い。

**ただし、deeHonoが全部真似する必要はない。**

これは典型的な「感心するけど実装すると複雑性が爆発する」機能。

deeHonoなら、

```text
request
 ↓
middleware
 ↓
handler
 ↓
response
```

という単純なモデルを維持したほうがいい。

---

# 5. Honoで感心するもの

## Middleware ecosystem

Honoはここが強い。

```ts
cors()
logger()
prettyJSON()
secureHeaders()
compress()
basicAuth()
bearerAuth()
jwt()
rateLimit()
```

という、

> 「HTTP middlewareを小さい部品として組み合わせる」

思想。

これはdeeHonoもかなり採用すべき。

ただし、**Hono middleware APIそのものをコピーする必要はない。**

---

## Context

HonoのContextはかなり上手い。

```ts
c.req
c.res
c.env
c.var
c.set()
c.get()
```

特に、

```ts
c.set("user", user)
```

→ downstream handlerで

```ts
c.get("user")
```

という流れは実用的。

---

## RPC

Hono RPCはかなり面白い。

```text
server route definition
        ↓
TypeScript type
        ↓
client
        ↓
fully typed API
```

という発想。

必須ではないけど、**生成AI時代のTypeScript frameworkとしては相当魅力的**。

---

# 6. Expressで感心するもの

Expressは古いけど、逆に、

> **極端に単純なextension modelが20年近く生き残っている**

のが凄い。

```ts
app.use(...)
router.use(...)
```

だけで巨大なecosystemを作った。

これはdeeHonoにとって重要な教訓。

**middleware APIは賢くしすぎないほうがいい。**

---

# 7. deeHonoなら最終的にこの程度でいい

俺なら最初の完成形をかなり絞る。

```text
Application
│
├── Router
│
├── Middleware
│   ├── global
│   ├── router
│   └── route
│
├── Error Handler
├── 404 Handler
│
├── Lifecycle
│   ├── startup
│   └── shutdown
│
├── Context
│   ├── get
│   └── set
│
└── Plugin
```

そして標準middlewareは、

```text
cors
logger
request-id
secure-headers
compression
body-parser
cookie
auth
rate-limit
timeout
```

くらい。

さらにHTTP機能として、

```text
WebSocket
SSE
Streaming
Static
```

を押さえる。

---

# 8. 逆に「絶対に入れないほうがいい」もの

ここはかなり重要。

deeHonoの強みを殺す可能性がある。

### ❌ DI Container

```ts
container.resolve(Database)
```

みたいなの。

要らない。

---

### ❌ 巨大Lifecycleシステム

Fastifyのhookを全部持ち込む。

これも要らない。

---

### ❌ Middleware priority system

```ts
use(foo, priority: 100)
```

みたいなの。

compositionが壊れる。

---

### ❌ Magic middleware auto-registration

```ts
plugins/
  auth.ts
  logger.ts
```

を勝手に探索して登録、とか。

AIにも人間にも追いにくい。

---

### ❌ Framework-level ORM / DI / validation coupling

```text
deeHono
 ├── ORM
 ├── Validator
 ├── DI
 ├── Auth
 └── Config
```

まで抱えると、Hono/Fastifyとの差別化が消える。

---

## 結論

deeHonoが狙うべきなのは、

> **Expressの単純さ + Honoのmiddleware composition + Fastifyのplugin encapsulationを、Bun.serveのprimitiveに近いところで実装する**

だと思う。

特に重要なのはこの5つ。

**① Middleware scope**
**② Plugin composition**
**③ Context extension**
**④ Error/404/Lifecycle**
**⑤ Streaming/WebSocket/SSE**

そしてFastifyのhook地獄は持ち込まず、**「middlewareで十分表現できるものはmiddlewareにする」**。

この設計なら、Bun.serveの`routes`を中心にしても、アプリケーション側はかなりExpress/Hono級の開発体験を維持できる。
