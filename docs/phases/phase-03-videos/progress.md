# phase-03-videos — Progress

**Status:** in_progress
**SIs:** 13/13 completed

### SI-03.1 — Test-Harness Corrections for the Definition of Done
- **Status:** completed
- **Tests:** 23/23 suites, 144/144 tests — passing twice in a row and terminating on its own.
  e2e: 3/3 suites, 52/52 tests, terminating. `npx tsc --noEmit` exit 0. `npm run lint` exit 0
  (40 warnings, 0 errors). Verified with `docker compose exec nestjs-api npm test` and
  `npm run test:e2e`.
- **Observations:**
  - `npm test` never terminated because of a single `CustomGC` open handle from the native
    `@css-inline/css-inline`, reached through `@nestjs-modules/mailer`'s Handlebars adapter.
    Isolated with `--detectOpenHandles`; third-party native code, so `--forceExit` is the fix and
    the reason is recorded in `nestjs-project/CLAUDE.md` so a future leak is not ignored.
  - The migrations suite failed on any already-migrated database: its `beforeAll` dropped the
    four tables but PostgreSQL enum types outlive `DROP TABLE ... CASCADE`, so re-applying
    `CreateAuthTokens` hit `type "verification_tokens_type_enum" already exists`. The spec now
    drops the enum type too, which makes it order-independent. The migration files were not
    touched — executed migrations are immutable.
  - `npm run lint` was red on the delivered tree (151 errors). 144 were type-checked rules
    firing on test doubles; the 7 real ones were fixed in production code (`err as any` in
    `channels.service.ts` replaced by a typed `PgDriverError`; the helper's `Function`-typed
    parameter stays, because `Function` is TypeORM's own spelling for DataSourceOptions.entities
    and `EntityTarget` is not assignable to it). A scoped `files` override in
    `eslint.config.mjs` realigns the test-file posture with the convention the global CLAUDE.md
    already documents. Recorded as IC-3.
  - Found and fixed while reading the helper: `create-test-data-source.ts` read `DB_DATABASE`,
    a variable this project never defines (the key is `DB_NAME`). The `'streamtube'` fallback
    masked it, so a configured database name was silently ignored. Recorded as IC-4.

### SI-03.2 — Phase Dependencies, Configuration Namespaces and Environment Schema
- **Status:** completed
- **Tests:** 14/14 nos dois arquivos do SI (`videos.config.spec.ts` 10 unit +
  `env.validation.integration-spec.ts` 4 integration). Suíte completa: 24 suítes, 154 testes.
  e2e: 3 suítes, 52 testes. `npx tsc --noEmit` exit 0. `npm run lint` exit 0 (0 erros,
  40 warnings pré-existentes em arquivos herdados).
- **Observations:**
  - Conflito de peer-dependency genuíno: `typeorm@0.3.28` declara peer opcional
    `ioredis@^5.0.4` (para o result cache, não usado aqui) e o bullmq 6 da fase exige
    `ioredis@^6.2.0`. Sem resolução, `npm install` falha com ERESOLVE — e esse é o comando
    de setup documentado. O agente havia adicionado um `.npmrc` com `legacy-peer-deps=true`;
    testei e descartei: o flag resolve, mas desliga a checagem de peer na árvore inteira.
    A solução adotada é um `overrides` direcionado em `package.json`
    (`{"typeorm": {"ioredis": "^6.2.0"}}`), que resolve o mesmo conflito sem efeito
    colateral. `npm install` passou a ser idempotente (segunda execução: "up to date").
  - `queue.config.ts` usa atribuição direta para `password` (tipo `string | undefined`)
    em vez de spread condicional: o spread faria o tipo inferido da factory virar união e
    `ConfigType<typeof queueConfig>.password` ficaria inacessível no SI-03.7 sem cast.
    O comportamento é o mesmo — a variável é opcional e nenhum valor é inventado.
  - `package-lock.json` foi re-resolvido pelo npm (não editado à mão); a árvore direta
    resolve nas versões exatas pretendidas.
  - Bônus verificado pelo agente: boot real do app (`nest build` + `node dist/main`) sobe
    sem erro de Joi/DI, e com `STORAGE_ACCESS_KEY` vazio o boot falha com
    `"STORAGE_ACCESS_KEY" is not allowed to be empty` — o critério negativo do SI.

### SI-03.3 — Docker Compose Infrastructure: Object Storage and Queue
- **Status:** completed
- **Tests:** nenhum teste próprio (o SI é infraestrutura, e o plano já registra isso).
  Verificado pelos critérios do SI e depois exercitado de verdade pelas suítes de integração
  de storage, fila e isolamento (SI-03.5, SI-03.7 e SI-03.10). Gates após a mudança:
  `npx tsc --noEmit` exit 0; `npm run lint` exit 0; suíte completa e e2e verdes.
- **Observations:**
  - `storage` roda `rustfs/rustfs:latest`, o substituto do MinIO validado no spike (TD-10).
    O bucket é criado pelo entrypoint a partir de `nestjs-project/docker/rustfs/`,
    versionado no repositório — **sem container de init e sem passo manual**.
  - O bind de bootstrap precisa vir de um caminho do repositório. Montar de `/tmp` falha
    neste host: `/tmp` não é caminho compartilhado e aparece vazio dentro do container, o que
    faz o entrypoint sair com código 1.
  - `redis` fixa `--maxmemory-policy noeviction` no comando. Sem isso o Redis pode descartar
    chaves de job silenciosamente — requisito do BullMQ, não preferência estética.
  - A porta 6379 **não** é publicada: nada fora da rede do Compose precisa dela, e publicá-la
    colidiria com um `redis-server` nativo desta máquina, que já escuta em 127.0.0.1:6379.
    O 9000/9001 do storage é publicada apenas por conveniência do console.
  - Verificação independente (minha, não do agente): `ListBucketsCommand` de dentro do
    container da API retorna `streamtube`; `CONFIG GET maxmemory-policy` retorna `noeviction`;
    `docker compose config` sai 0; os cinco serviços ficam `running` com os healthchecks
    `healthy`. O container de outro projeto que ocupa a 5432 não foi tocado.
  - O servidor HTTP da API não fica de pé por padrão (`Dockerfile.dev` mantém o container vivo
    com `tail -f /dev/null`); subir a aplicação é comando manual, conforme a convenção do
    projeto. O container estar `running` é o que o critério pede.

### SI-03.4 — Video Entity, Migration and Channel Ownership Lookup
- **Status:** completed
- **Tests:** 14/14 nos três arquivos do SI (`video.entity.integration-spec.ts`,
  `channels.service.integration-spec.ts` estendido, `videos.module.spec.ts`). Suíte completa:
  26 suítes, 165 testes. e2e: 3 suítes, 52 testes. `npx tsc --noEmit` exit 0.
  `npm run lint` exit 0 (0 erros; 40 warnings pré-existentes).
- **Observations:**
  - Migration gerada pela CLI e verificada nos dois estados exigidos: em banco **já migrado**
    (run → revert → run, conferindo no psql que a tabela, o enum, a FK e os dois índices
    aparecem e somem) e em banco **novo** (as três migrations aplicam limpas). Deixada aplicada.
  - `src/database/migrations.integration-spec.ts` **teve de mudar** e isso não estava na lista
    de ações do SI: uma terceira migration quebra as expectativas dele (`toHaveLength(2)`, quatro
    tabelas) e, pior, ele derrubava só quatro tabelas — `videos` sobrevivia a um CASCADE de
    `channels` enquanto a linha de `migrations` sumia, o que faria o próximo `migration:run`
    estourar com `type "videos_status_enum" already exists`. O spec agora inclui `videos` nas
    tabelas gerenciadas, `videos_status_enum` nos tipos, e a `CreateVideos` no array de
    migrations.
  - O `beforeAll` desse spec precisou trocar os `DROP TABLE` concorrentes por **um único**
    `DROP TABLE IF EXISTS` com a lista: com a FK de `videos` para `channels`, derrubar as duas
    em paralelo trava em lock compartilhado (`QueryFailedError: deadlock detected`). É a regra
    "Migration Tests Must Restore DB State" do `typeorm-migrations.md` aplicada à tabela nova.
  - `cleanAllTables` (helper compartilhado em `src/test/create-test-data-source.ts`) ganhou
    `DELETE FROM "videos"` **como primeira** operação. Sem isso, uma linha de vídeo
    remanescente faz o `DELETE FROM "channels"` violar a FK e quebra suítes de outras fases —
    inclusive a e2e, que usa o mesmo helper. É a fatia de banco do gap DG-3; a parte de fila e
    storage fica no SI-03.10.
  - Erro de domínio novo: `ChannelsService.findByUserId` lança `ChannelNotFoundException`
    (`CHANNEL_NOT_FOUND`, 404). O plano previa `VIDEO_NOT_FOUND` nesse caso, e o código novo é
    semanticamente melhor (é o domínio de canais falando). Em vez de criar uma camada de
    tradução, o **plano foi alinhado**: `CHANNEL_NOT_FOUND` entrou no Error Catalog e o contrato
    de `POST /videos` passou a citá-lo. O SI-03.6 usa esse código.
  - A relação `Video → Channel` foi declarada em um lado só, como o plano especifica
    (`Video → Channel (many-to-one, owning side via channel_id)`) e como já faz o
    `RefreshToken → User` herdado. Não foi adicionado `@OneToMany` inverso em `Channel`: isso
    criaria um import de `Channel` para a entity do módulo de vídeos, contrariando a
    separação de módulos. Registrado aqui porque a rule `nestjs-entities.md` fala em definir os
    dois lados — o plano e o limite de módulo prevaleceram, consciente.
  - `size_bytes` (bigint) e `duration_seconds` (numeric) voltam como **string** pelo driver do
    Postgres; a entity usa um transformer de coluna para expor `number` em TypeScript, com
    asserção dedicada no spec da entity.

### SI-03.5 — Object Storage Adapter
- **Status:** completed
- **Tests:** 13/13 nos três arquivos de storage (`storage.keys.spec.ts` unit,
  `storage.service.spec.ts` unit, `storage.service.integration-spec.ts` contra o storage real do
  Compose). Suíte completa: 29 suítes, 178 testes. e2e: 3 suítes, 52 testes.
  `npx tsc --noEmit` exit 0. `npm run lint` exit 0 (0 erros; 40 warnings pré-existentes).
  Limpeza conferida dentro do container do storage: nenhum objeto de fixture deixado.
- **Observations:**
  - A prova do multipart **não é vacuosa**: as duas partes de 5 MiB produzem ETags
    **distintos** e `listParts` devolve cada um por parte (a fixture foi ajustada de propósito
    para não gerar metades idênticas, com asserção de que o conjunto de ETags tem tamanho 2) —
    é a evidência de que a retomada funciona.
  - O client é construído com `forcePathStyle` e **os dois flags de checksum**
    (`requestChecksumCalculation` e `responseChecksumValidation` em `WHEN_REQUIRED`). A
    asserção do spec de unidade captura a configuração efetivamente passada ao `new S3Client`,
    em vez de checar de novo o objeto de config — senão provaria nada.
  - Bucket garantido de forma idempotente em `onModuleInit` (trata "já existe"/409 como
    sucesso). O `StorageService` **não** foi registrado no `VideosModule`: esse é o wiring do
    consumidor (SI-03.6), e registrá-lo agora forçaria `ConfigModule` no teste de unidade do
    módulo, levando I/O para dentro de um teste unitário.
  - `onModuleDestroy` com `s3.destroy()` foi acrescentado (não é um dos 8 métodos do contrato)
    porque os sockets keep-alive de um client vivo impedem o processo do Jest de encerrar —
    exatamente o tipo de vazamento que o SI-03.1 documentou no `CLAUDE.md`.
  - **Revisão após a primeira entrega:** o adaptador tratava "upload não existe" igual a
    "storage indisponível", devolvendo sempre 503. Isso obriga o SI-03.6 a responder erro de
    servidor para o que é erro do cliente (uma conclusão de upload obsoleta, com upload id
    abortado ou expirado). Foi pedido o refinamento: `StorageObjectNotFoundException`
    (`STORAGE_OBJECT_NOT_FOUND`, 404) para `NoSuchUpload`/`NoSuchKey`/`NotFound` ou HTTP 404, e
    `StorageException` (`STORAGE_ERROR`, 503) para o resto. O plano foi alinhado em três pontos
    (Error Catalog, action técnica e dois critérios de aceite do SI-03.5) em vez de deixar a
    documentação divergir do código.
  - A limpeza do suite usa um client S3 cru local para `ListObjectsV2`/`DeleteObject`, porque o
    adaptador deliberadamente não expõe delete; ele apaga só sob o prefixo da sua suíte. O
    helper compartilhado de isolamento é o SI-03.10, que vai adotar os prefixos daqui.

### SI-03.6 — Video Draft Lifecycle and Upload Handshake API
- **Status:** completed
- **Tests:** 18/18 nos dois specs do SI (`videos.service.spec.ts` unit e
  `videos.service.integration-spec.ts` com banco e storage reais); 14 no e2e próprio
  (`test/videos.e2e-spec.ts`). Suíte completa: 31 suítes, 198 testes. e2e: 4 suítes, 66 testes.
  `npx tsc --noEmit` exit 0. `npm run lint` exit 0 (0 erros; 40 warnings pré-existentes).
- **Observations:**
  - Os cinco endpoints batem com o contrato do plano: `POST /videos` 201; parts 200;
    complete **202**; `DELETE` 204; `GET` 200; todos protegidos pelo guard global, com
    `@ApiBearerAuth`, `ParseUUIDPipe` no `:id` e um `@ApiResponse` por erro referenciando
    `ApiErrorEnvelope`. O status permanece `draft` por todo o handshake — quem o move para
    `processing` é o worker (SI-03.8), como o TD-09 define.
  - Os ETags **não** são persistidos: o Data Model não tem coluna para eles, então eles só
    são enviados ao `CompleteMultipartUpload` e o `multipart_upload_id` é limpo na conclusão.
    O texto antigo do plano dizia "persists the ETags"; era incoerência minha, corrigida no
    próprio plano.
  - `title` é obrigatório, como o contrato diz (1 a 200). A nota do Data Model falava em
    derivar do filename quando ausente — também incoerência minha, alinhada ao contrato.
  - **Ponto de atenção (desvio consciente de uma rule):** a checagem "parte além do
    `part_count`" é feita no serviço e lança `BadRequestException`, porque o limite depende de
    estado por vídeo que o `ValidationPipe` não enxerga. O desvio é o único caminho que produz
    a forma exata que o contrato documenta (400 com `error: "VALIDATION_ERROR"` e `message`
    como **array** de strings — o `ValidationExceptionFilter` herdado garante isso, e uma
    exceção de domínio produziria `message` como string). A rule "service nunca lança exceção
    HTTP" fica violada em um ponto, com comentário no código explicando. Fix futuro preferível:
    um par exceção-de-domínio + filtro que reproduza o envelope de validação.
  - **Refinamento após a primeira entrega:** o critério pede que uma conclusão com lista de
    partes incompatível retorne 409 `VIDEO_UPLOAD_INCOMPLETE`. A primeira versão só chegava
    nesse 409 quando o storage não conhecia o upload; uma parte com ETag errado viraria 503
    (o storage responde `InvalidPart`, que o adaptador classifica como falha genérica). Agora o
    serviço faz a decisão: chama `listParts`, compara as partes submetidas com as reais
    (normalizando as aspas do ETag) e lança `VIDEO_UPLOAD_INCOMPLETE` na divergência, antes de
    concluir. Com isso o 409 é uma decisão do nosso domínio, testável sem depender de qual
    código o storage devolve — provado em unidade, integração (com `headObject` confirmando que
    o objeto **não** foi finalizado) e e2e.
  - `StorageService` passou a ser provider/export do `VideosModule` — o consumidor que faltava
    desde o SI-03.5. Sem esse wiring o `onModuleInit` de garantia de bucket não rodava na
    aplicação. O teste de unidade do módulo ganhou `ConfigModule` global por causa disso.
  - A allowlist de tipos (AMB-1) é a configurada, validada antes de qualquer chamada ao
    storage; o caminho de abort (AMB-2) existe e é provado. A regra de lifecycle do storage para
    uploads nunca concluídos continua registrada como follow-up de produção, não como entregue.

### SI-03.7 — Queue Producer: The Processing Job
- **Status:** completed
- **Tests:** 5/5 nos dois specs do SI (`videos-queue.service.spec.ts` unit e
  `videos-queue.integration-spec.ts` contra o Redis real do Compose), passando em duas
  execuções seguidas. Suíte completa: 33 suítes, 203 testes. e2e: 4 suítes, 66 testes.
  `npx tsc --noEmit` exit 0. `npm run lint` exit 0 (0 erros; 40 warnings pré-existentes).
  Fila conferida vazia após a execução (`LLEN bull:video-processing:wait` = 0).
- **Observations:**
  - **Achado que a pesquisa não tinha pego:** `@nestjs/bullmq@12.1.0` é **ESM-only** (declara
    `"type": "module"` e a condição `require` também aponta para o `dist/index.js` ESM). O
    runtime do Jest não faz `require()` de ESM, então **toda** suíte que carrega o pacote —
    direto ou por tabela através do `AppModule`, que registra a raiz do Bull — falhava ao
    carregar. A correção foi deixar o `ts-jest` transpilar o pacote em vez de ignorá-lo
    (`transformIgnorePatterns`), nos **dois** configs de Jest (`package.json` e
    `test/jest-e2e.json`). O fato e o ajuste foram registrados no `library-refs.md`, que é onde
    fatos verificados de biblioteca vivem.
  - O nome da fila **não** pode ser injetado pela config: `registerQueue`, `registerQueueAsync`
    e `@InjectQueue` recebem o nome como `string` avaliada na definição da classe. O projeto
    resolve `VIDEO_QUEUE_NAME` uma única vez via a factory da config
    (`src/videos/videos.constants.ts`), mantendo o literal num lugar só, no `queue.config.ts`.
  - O `attempts` fica no job e não no `defaultJobOptions` do `forRoot`: o `forRootAsync` injeta
    só o `queueConfig`, e a contagem de tentativas mora no `videosConfig`
    (`VIDEO_PROCESSING_MAX_ATTEMPTS`). O backoff e as retenções ficam em constantes exportadas,
    para não duplicar valor.
  - A ordem que o TD-01 exige está provada por teste: o enqueue acontece **depois** do `save`
    que limpa o upload id, e o spec assere a ordem de invocação
    (`save.invocationCallOrder[0] < enqueueProcessing.invocationCallOrder[0]`). Um commit que
    falha deixa a fila vazia, como o critério pede.
  - `app.enableShutdownHooks()` foi para o `main.ts`. O comportamento de drenar job em
    andamento num SIGTERM **não** é provado aqui — quem prova é o caminho do worker (SI-03.8).
  - Edições colaterais obrigatórias para manter a suíte verde: `VideosModule` agora registra a
    fila e `VideosService` injeta o produtor, então os specs que importam o módulo/serviço
    precisaram de raiz do Bull e de um mock do produtor. O spec de integração do serviço passou a
    enfileirar job de verdade e ainda **não** limpa — isso é exatamente o gap DG-3, e é o que o
    SI-03.10 passa a resolver de forma explícita (hoje o verde depende da ordem de descoberta das
    suítes).

### SI-03.8 — Video Worker Runtime and Processing Pipeline
- **Status:** completed
- **Tests:** 10/10 nos quatro arquivos do SI (`metadata-extractor.integration-spec.ts`,
  `thumbnail-generator.integration-spec.ts`, `video-processing.integration-spec.ts` e
  `worker.module.spec.ts`), contra ffmpeg/ffprobe reais e banco, storage e Redis reais.
  Suíte completa: 37 suítes, 218 testes. e2e: 4 suítes, 66 testes. `npx tsc --noEmit` exit 0.
  `npm run lint` exit 0 (0 erros; 40 warnings pré-existentes).
- **Observations:**
  - **Prova de infraestrutura, não só de unidade:** o container `video-worker` sobe pelo
    Compose e consome a fila de verdade. Com um rascunho semeado e uma fixture real enviada ao
    storage, a linha foi observada `draft duration=null thumbnail_key=null` **antes** e
    `ready duration=3 thumbnail_key=videos/.../thumbnail.jpg` com metadados preenchidos
    **depois**, e a thumbnail foi confirmada no storage real (`headObject`,
    `contentType=image/jpeg`). O log do worker prova que foi o **worker** que tratou o job, não
    a API: `[VideoProcessingProcessor] No-op: video ... is already "ready"` no job reentregue.
  - As fixtures são **geradas pelo próprio ffmpeg no setup** do teste (testsrc curto) e o caso
    terminal usa um arquivo que não é vídeo decodificável — nada de binário commitado no
    repositório.
  - Mensagem de falha redatada de propósito: só entram no banco mensagens de uma allowlist de
    exceções de domínio (com texto fixo). Qualquer outra virou `'Video processing failed'`. O
    teste assere que `error_message` **não** contém `workDir`, `ffprobe`, `ffmpeg` nem `/tmp`, e
    que `thumbnail_key` continua nulo no caso de erro.
  - **Revisão de um ponto do plano:** o texto do SI dizia "confirme que a linha ainda está
    `draft`", mas um guard literal de draft **quebraria os retries** do BullMQ (após a primeira
    tentativa a linha está `processing`, então a segunda seria pulada e a linha nunca chegaria a
    `error`). O guard segue o TD-09 (nenhuma transição sai de `ready`/`error`; um job
    reentregue apenas refaz seus próprios artefatos): ele só retorna cedo para `ready`/`error`.
    Ambos os comportamentos estão provados.
  - `UsersModule` precisou ser importado no `worker.module.ts` (não estava no plano):
    `VideosModule` puxa `Channel` via `ChannelsModule`, e `Channel` tem `@ManyToOne(() => User)`;
    sem registrar `User`, o TypeORM estoura `Entity metadata for Channel#user was not found` na
    conexão. `TypeOrmModule.forFeature([Video])` também foi importado direto porque o
    `VideosModule` não re-exporta o token do repositório que o processor injeta.
  - O `Dockerfile.dev` ganhou o mesmo `apt-get install ffmpeg` do `Dockerfile.worker`, para que
    o comando de teste documentado (`npm test` dentro do container da API) exercite o caminho
    real do ffmpeg em vez de mockar os binários (proibido pelo guia de testes). Custo: imagem de
    dev mais pesada.
  - `start:worker` roda de `ts-node` sobre o código montado, não de `dist`, no mesmo estilo do
    script `seed` existente.
  - **Não verificado:** o comportamento de drenar job em andamento num **SIGTERM**. Os dois
    roots chamam `enableShutdownHooks()`, mas ninguém matou o container no meio de um job para
    observar. Fica registrado como não verificado, não como entregue.

### SI-03.9 — Streaming, Download and Thumbnail Delivery
- **Status:** completed
- **Tests:** 15 testes em `test/video-streaming.e2e-spec.ts`. e2e: 5 suítes, 81 testes.
  `npx tsc --noEmit` exit 0. `npm run lint` exit 0 (0 erros; 40 warnings pré-existentes).
  Suíte completa: 37 suítes, 218 testes — **com o worker parado**, ver a observação crítica.
- **Observations:**
  - **ACHADO CRÍTICO para a DoD:** com o container `video-worker` no ar, a suíte de integração
    do SI-03.7 **falha** (2 testes: `expect(getJobs(['waiting'])).toHaveLength(1)` recebe `[]`),
    porque o worker vivo consome o job antes da asserção. O agente contornou parando o worker
    para rodar a suíte, mas isso **não** é aceitável como estado final: o fluxo natural do
    avaliador é `docker compose up -d` (que sobe o worker) e depois `npm test`, e a Definition of
    Done tem de valer com a stack inteira de pé. É exatamente o gap DG-3, e o SI-03.10 passa a
    ter de fechá-lo de forma **determinística**, não por ordem de descoberta das suítes.
  - Autenticação **opcional** implementada como terceiro estado do guard, com invariantes
    documentados nas rules: `@Public()` não inspeciona token; `@OptionalAuth()` verifica o token
    quando ele vem e segue anônimo quando não vem; protegido continua rejeitando. Token presente
    e **inválido** continua dando 401 nos dois estados — "opcional" significa ausente, nunca
    inválido aceito. Há teste e2e para isso, justamente para que a distinção não seja
    reinterpretada depois.
  - Comportamento por rota, conferido contra a matriz: `stream` 200/206 para qualquer um quando
    `ready` e 200/206 só para o dono nos demais status; `thumbnail` 302 quando `ready` e 404 se
    ainda não foi gerada; `download` 302 só para o dono **e** `ready`, 401 anônimo, 404 para
    não-dono. Em nenhum caminho há 403 — não-dono e id inexistente são indistinguíveis.
  - O stream monta **todos** os headers antes do corpo começar e destrói o stream de origem no
    `close` da resposta quando ela não terminou, para não vazar socket do storage. O 206 dinâmico
    sobrevive ao `@Res({ passthrough: true })` — conferido no e2e, que assere
    `Content-Range: bytes 0-99/1024`, `Content-Length: 100`, `Accept-Ranges: bytes` e igualdade
    byte a byte com o prefixo da fixture.
  - O download exige `ready`: a matriz não qualificava a linha, mas o contrato lista "o vídeo não
    está pronto" entre os gatilhos de 404. O contrato prevaleceu e a **matriz foi qualificada**
    para não ficar discordando do contrato.
  - **Não verificado:** o `destroy()` no disconnect real do cliente — o e2e cobre a conclusão
    normal e o encerramento limpo, mas não aborta um stream no meio, então esse ramo é verificado
    por código, não por teste.
  - **Ponto levantado e não resolvido aqui (vai para o SI-03.12):** o `ThrottlerGuard` global
    limita 10 requisições por minuto por IP, e um player de vídeo faz **muitas** requisições com
    `Range`. Se a política global alcança as rotas de mídia, isso estrangula a reprodução em
    produção. O agente não mexeu (não era ação do SI) e as suítes e2e passam porque limpam o
    storage do throttler entre testes — ou seja, o e2e verde **não** prova que a política está
    certa. Precisa ser decidido com evidência.

### SI-03.10 — Suite Isolation for the Shared Queue and Storage State
- **Status:** completed
- **Tests:** 5/5 nos dois specs novos (`src/test/queue-isolation.integration-spec.ts` 3 e
  `src/test/storage-isolation.integration-spec.ts` 2, contra Redis e storage reais).
  Suíte completa: 39 suítes, 223 testes — **passando duas vezes seguidas com o container
  `video-worker` NO AR**. e2e: 5 suítes, 81 testes. `npx tsc --noEmit` exit 0.
  `npm run lint` exit 0 (0 erros; 40 warnings pré-existentes).
- **Observations:**
  - **O "antes", reproduzido com o worker vivo:** a suíte de integração do produtor (SI-03.7)
    falhava com 2 testes (`expect(getJobs(['waiting'])).toHaveLength(1)` recebendo `[]`);
    suíte completa: 1 suíte falha, 216/218. Depois, 39/39 suítes e 223/223 testes, duas
    execuções consecutivas verdes — é o critério de aceite e o fluxo exato do avaliador
    (`docker compose up -d` && `npm test`).
  - **Mecanismo:** uma fila de teste `video-processing-spec` (derivada do nome de produção,
    `VIDEO_QUEUE_NAME + '-spec'`) que **nenhum worker consome**. Asserção sobre fila só
    acontece nela; a suíte que exercita o *serviço* mantém o comportamento de produção
    ligando o token da fila de produção a uma `Queue` crua da fila de teste
    (`overrideProvider(getQueueToken(VIDEO_QUEUE_NAME)).useValue(testQueue.queue)`). O
    serviço continua exercitado de verdade (mesmo nome de job, payload e opções), mas nada
    que ele enfileira é drenado por um consumidor vivo. A receita e o porquê ficaram
    documentados no cabeçalho de `src/test/queue-isolation.ts` e na seção de testes do
    `nestjs-project/CLAUDE.md`.
  - **Refinamento num segundo passo, por um risco que o agente levantou:** a suíte do worker
    publicava na fila de **produção**, então o worker do container podia pegar o job no lugar do
    worker in-process — passar duas vezes não é determinismo. Agora ela usa a fila de teste e um
    **subclasse** do processor com `@Processor(VIDEO_TEST_QUEUE_NAME)`: o nome da fila é fixado na
    definição da classe, então subclasse é o único jeito de mover um worker sem duplicar a lógica,
    e a lógica sob teste fica intacta.
  - **Prova de determinismo, não de sorte:** um job colocado à mão na fila de teste ficou
    `waiting` durante **8 segundos** com o worker do container no ar, provando que ele não alcança
    essa fila; e **três** execuções completas seguidas passaram (39 suítes, 223 testes), cada uma
    registrando o estado intermediário `processing` da linha — que só é observável enquanto o
    consumidor da própria suíte segura o job. A cadeia fecha: o worker do container provadamente
    não consome a fila de teste, a suíte enfileira nela, e as asserções exigem um consumidor.
  - Risco registrado, não escondido: os três testes da suíte do worker são ordenados e
    compartilham estado de propósito (o teste 2 reusa o vídeo pronto do teste 1). É determinístico
    sob execução sequencial dentro do arquivo e a suíte já exige `--runInBand`, mas significa que
    ela não pode ser dividida ou reordenada.
  - Efeito colateral verificado: a suíte de integração do **serviço** enfileirava job de
    produção que o worker vivo podia processar e **mutar a linha** no meio da asserção (o
    risco que o SI-03.9 levantou). Com o override, a linha fica `draft` de forma
    determinística — a suíte não depende mais de o worker estar parado.
  - **Desvio consciente da lista literal do plano:** o plano nomeia funções livres
    (`createTestQueue()`, `enqueueTestJob(payload, jobId?)`, `drainTestQueue()`,
    `obliterateTestQueue()`), mas o carimbo do namespace do suite exige um ponto de ligação
    por suíte. O helper entrega `createTestQueue(suite)` devolvendo um handle cujos métodos
    têm exatamente esses nomes (mais `jobId()`), e mantém `drainProductionQueue()` como
    função livre. Registrado para quem for estender o mecanismo nas fases seguintes.
  - **Export extra necessário:** `cleanupObjects(keys)` foi acrescentado ao helper de storage
    (além de `cleanupSuiteObjects(prefix)` e `ensureBucket()`). A suíte de integração do
    serviço gera o `public_id` por conta própria (cuid2), então seus objetos vivem em
    `videos/<cuid>/...` e **não** caem sob um prefixo de suíte; ela apaga por chave rastreada
    — mas pelo client único do helper, em vez de construir um segundo.
  - Sem helper oficial de teste no BullMQ (confirmado no `library-refs.md`): os handles crus
    `Queue`/`QueueEvents` são fechados em `afterAll`, e o client S3 do helper é destruído
    (`closeStorageIsolation()`) — objeto aberto impede o Jest de encerrar.
  - Fila e bucket conferidos após as execuções dentro do Redis e do storage: nenhum job de
    teste remanescente (`bull:video-processing-spec` zerado em todos os estados) e nenhum
    objeto de fixture deixado.
  - **O risco residual foi eliminado, não registrado.** A suíte do worker/processamento
    publicava na fila de **produção** e o worker do container podia consumir o job em vez do
    worker in-process (o gate que torna o estado intermediário observável só existe
    in-process), o que tornava "quem chega primeiro" parte do resultado. Agora ela entrega o
    job na **fila de teste** e hospeda o **seu próprio** consumidor: `@Processor` fixa o nome
    na definição da classe, então a receita é uma subclasse decorada com
    `VIDEO_TEST_QUEUE_NAME` (`SuiteVideoProcessingProcessor extends VideoProcessingProcessor`)
    provada **sozinha** — prover a classe pai (decorada com a fila de produção) faria a suíte
    hospedar de novo um worker de produção. O `BullExplorer` cria um `Worker` por metadata
    `@Processor` entre os providers, então são exatamente os processors providos que a suíte
    hospeda; o worker do container segue como único consumidor da fila de produção e os dois
    não se cruzam.
  - **Prova de que o container não consome a fila de teste (não é suposição):** com o
    `video-worker` no ar, um job colocado à mão em `video-processing-spec` permaneceu
    `waiting` por 8 segundos — `TEST-QUEUE states over 8s: waiting,waiting,...` (8/8). Logo o
    job da suíte só pode ser pego pelo worker in-process dela.
  - **Determinismo provado em três execuções completas consecutivas** com o worker vivo: as
    três verdes (39/39 suítes, 223/223 testes, exit 0) e, em cada uma, o estado `processing`
    foi observado no gate e a linha de erro foi observada — o consumidor in-process venceu o
    job nas três, sem depender de ordem de descoberta nem de sorte.

### SI-03.11 — OpenAPI Artifact Regeneration and Mirroring
- **Status:** completed
- **Tests:** `src/openapi-export.integration-spec.ts` 14/14 (5 asserções novas sobre os
  `/videos`), dentro do container. `nestjs-project/openapi.json` e
  `next-frontend/openapi.json` byte-idênticos (`cmp` exit 0). Gates completos no fim das
  três partes.
- **Observations:**
  - **Divergência do passo literal do plano (reportada, não escondida):** o SI diz
    "rebuild so the plugin regenerates `src/metadata.ts`". Neste projeto o `metadata.ts`
    **não é regenerado** — ele é um *stub* deliberado (cabeçalho do arquivo e comentário
    no `main.ts`): o plugin do `@nestjs/swagger` roda pelo caminho do **AST transformer do
    tsc** e injeta `_OPENAPI_METADATA_FACTORY` **dentro das classes compiladas**, então
    nenhum arquivo separado é gerado. `npm run build` não altera o md5 do arquivo
    (`4b6422c659d495b1321907609ede2e87`, igual antes e depois). A capacidade que o critério
    pede — "nenhum controller novo fora dos metadados gerados" — **está satisfeita por outro
    meio**, provado: `dist/videos/dto/{create-video,sign-parts,complete-upload}.dto.js`
    contêm o factory com os campos novos (`title`/`filename`/`content_type`/`size_bytes`…),
    e os schemas `CreateVideoDto`/`SignPartsDto`/`CompleteUploadDto` aparecem no documento
    exportado. Ou seja, o artefato gerado (o `openapi.json`) reflete os DTOs; o arquivo
    `metadata.ts` é um stub por desenho e não é o lugar onde os DTOs vivem.
  - **Antes:** `nestjs-project/openapi.json` (versionado, único commit `2953d69`) estava
    **stale** — só as 10 rotas de auth, zero `/videos`. Depois de `npm run openapi:export`
    no container: **8 operações de `/videos`** (as 5 do handshake + `GET :id`, `stream`,
    `download`, `thumbnail`), `tags: ['videos']`, `summary` não-vazio em todas, e
    `components.schemas` agora inclui os três DTOs de vídeo.
  - Esquemas de segurança conferidos no artefato: as 6 rotas protegidas exigem
    `access-token`; `stream` e `thumbnail` (optional-auth) **não** declararam `security` —
    ambos os estados assertados no spec novo.
  - Toda resposta de erro documentada das operações de vídeo referencia
    `#/components/schemas/ApiErrorEnvelope` (400/401/404/409/413/415), conferido por
    asserção não-vacuosa (cada operação tem ≥1 erro documentado antes do loop de refs).
  - **`next-frontend/openapi.json` é gitignored** (`next-frontend/.gitignore:42`) — é o
    espelho local, não um arquivo versionado; o script de host `scripts/sync-openapi.sh`
    copia `nestjs-project/openapi.json` → `next-frontend/openapi.json` a partir da raiz do
    repositório (caminhos relativos). Rodado; `cmp` sai 0; md5 dos dois =
    `48f01c3da45d529557378bbd8ae5424a`.
  - **Não verificado:** o workflow de CI citado pelo `next-frontend/CLAUDE.md`
    (`.github/workflows/openapi-freshness.yml`) **não existe** neste checkout —
    `next-frontend/.github/` não está presente. O espelho foi deixado byte-idêntico (que é
    o que o check exigiria), mas não observei o check rodando.

### SI-03.12 — Documentation for the Videos Capability
- **Status:** completed
- **Tests:** nenhum teste próprio (SI de documentação; os critérios são de coerência com o
  código). Coerência provada por varredura: todos os caminhos, scripts e nomes citados
  existem (ver Observações — cada afirmação conferida no arquivo-fonte).
- **Observations:**
  - Arquivos atualizados: `nestjs-project/CLAUDE.md`, `CLAUDE.md` (raiz),
    `nestjs-project/README.md`, `docs/phases/phase-03-videos/context.md`. **Extra, fora da
    lista literal:** `README.md` (raiz) — três linhas marcavam worker/storage/fila como
    *"(planejado — Fase 03)"* e a lista de containers estava stale; corrijo-as para o estado
    entregue porque o critério de coerência cobre "nenhum documento pode afirmar [estado
    stale]" e o próprio enunciado fala em trocar o object storage "planejado". Reportado aqui.
  - **`nestjs-project/CLAUDE.md`:** lista de serviços passa a nomear os seis serviços do
    `compose.yaml` (`nestjs-api`, `video-worker`, `db`, `redis`, `storage`, `mailpit`) com
    portas reais; comando `npm run start:worker` adicionado ao bloco container-only; nova
    seção **Videos Capability (Fase 03)** com o layout de `src/videos/`, o worker root
    `src/worker/`, a divisão fila/worker, a tabela de 8 endpoints e o ciclo de status
    (`draft → processing → ready | error`). As seções de `--forceExit` (SI-03.1) e de
    isolamento de suítes (SI-03.10) **não foram tocadas** — não duplicadas nem contrariadas.
  - **`CLAUDE.md` da raiz:** `Message Queue (TBD)` → `redis + BullMQ`; `Object Storage
    (S3/MinIO)` → `storage`, RustFS (S3-compatible); demais containers nomeados com os
    serviços do `compose.yaml` (o `redis` deixou de ser um "TBD" abstrato e virou o container
    real). Nova seção com o módulo `videos`, os 8 endpoints e o ciclo de status, marcando
    explicitamente que edição/visibilidade/página do player são da Fase 04/05.
  - **`nestjs-project/README.md`:** infra up (stack de seis serviços), fluxo ponta a ponta
    (upload → processamento → streaming), tabela de endpoints e exemplos `curl` de cada um
    (draft, parts, complete, abort, poll, stream com `Range`, download, thumbnail). Os
    exemplos usam os campos reais dos DTOs (`title`/`filename`/`content_type`/`size_bytes`;
    `part_numbers`; `parts[].part_number`/`etag`) e os status reais (201/200/202/204/200/206/302).
  - **`context.md`:** o bullet stale do guard em `## Inherited Conventions` foi corrigido —
    de "public routes opt out with `@Public()`" (dois estados) para os **três** estados
    (`@Public()`, `@OptionalAuth()` e protegido por padrão), com a regra "token presente e
    inválido continua 401", conferida em `src/auth/guards/jwt-auth.guard.ts` e
    `src/auth/decorators/optional-auth.decorator.ts`.
  - **Conferência item a item (afirmação → arquivo onde verifiquei):**
    - `src/videos/*` (módulo, controller, service, producer, constants, dto×3, entity) e
      `src/videos/storage/{storage.service,storage.keys}.ts` e
      `src/videos/processing/{video-processing.processor,metadata-extractor,thumbnail-generator}.ts`
      → `ls` do diretório (todos OK).
    - `src/worker/{main,worker.module}.ts` e providers `MetadataExtractor`/`ThumbnailGenerator`/
      `VideoProcessingProcessor` → `worker.module.ts` (providers) e `ls src/worker`.
    - Endpoints `/videos/...` e status HTTP → `src/videos/videos.controller.ts`.
    - Auth por rota (`access-token` vs optional) → decorators no controller (`@OptionalAuth()`
      em `stream`/`thumbnail`; `@ApiBearerAuth('access-token')` nas demais).
    - Ciclo de status → `enum VideoStatus` em `src/videos/entities/video.entity.ts`
      (`draft`/`processing`/`ready`/`error`) e `@Processor(VIDEO_QUEUE_NAME)` no processor.
    - Serviços/portas → `compose.yaml`; comandos (`start:worker`, `start:dev`, `build`,
      `start:prod`, `test`, `test:e2e`, `test:cov`, `migration:run`, `openapi:export`)
      → `package.json` `scripts`; `SWAGGER_ENABLED` → `src/config/env.validation.ts`;
      constantes `VIDEO_QUEUE_NAME`/`PROCESS_VIDEO_JOB_NAME`/`MEDIA_PRESIGN_EXPIRATION_SECONDS`
      → `src/videos/videos.constants.ts`; `docs/diagrams/software-arch.mermaid` → `ls docs/diagrams`.
    - Varredura scriptada: 20/20 caminhos OK, 9/9 scripts OK, `SWAGGER_ENABLED` presente,
      3/3 constantes presentes.
  - **Ponto não tocado (fora do escopo pedido, registrado):** outro bullet de
    `## Inherited Conventions` afirma que `src/metadata.ts` "is produced by the `@nestjs/swagger`
    CLI plugin". Conforme o SI-03.11 provou, neste projeto `metadata.ts` é um *stub* deliberado
    e os metadados são injetados nas classes compiladas. O enunciado do SI-03.12 mandava corrigir
    **o bullet do guard** (feito); este outro bullet é pré-existente (herdado das decisões
    correlatas) e **não** foi alterado — fica registrado como incoerência residual, não escondida.
  - **Nada foi inventado:** nenhum endpoint, arquivo, env ou comando citado é hipotético. Onde
    a Fase 04/05 aparece, foi dito explicitamente que está fora desta fase.

### SI-03.13 — Throttling Policy for the Media Delivery Routes
- **Status:** completed
- **Tests:** `test/video-streaming.e2e-spec.ts` agora 16 testes (1 novo:
  "exempts media delivery while an auth endpoint under the same storage still throttles").
  e2e: 5 suítes, 82 testes. Suíte completa: 39 suítes, 228 testes — **com o container
  `video-worker` NO AR**. `npx tsc --noEmit` exit 0. `npm run lint` exit 0 (0 erros,
  40 warnings pré-existentes).
- **Observations:**
  - **Saída crua do caso novo** (storage do throttler deliberadamente **não** limpo durante o
    caso, e restaurado no `finally`):
    - `SI-03.13 stream: 12 range requests → [206,206,206,206,206,206,206,206,206,206,206,206]`
      — **doze** requisições `Range` na rota de stream, nenhuma 429 (todas 206).
    - `SI-03.13 thumbnail: 12 requests → [302,302,302,302,302,302,302,302,302,302,302,302]`
      — a rota de thumbnail se comporta igual (nenhuma 429).
    - `SI-03.13 auth: 12 login requests → [401,401,401,401,401,401,401,401,401,429,429,429]`
      — o endpoint de auth sob o **mesmo** storage ainda estoura 429 após o limite de dez,
      provando que a isenção é **escopada** e não um desligamento global.
  - **A mudança é deliberadamente estreita:** `@SkipThrottle()` só nas três rotas de entrega
    de mídia (`GET /videos/:id/stream`, `:id/download`, `:id/thumbnail`), cada uma com
    comentário registrando o porquê (alto volume, repetível, somente-leitura, contra um limite
    de 10/min pensado para auth). **Nada mais** foi isentado — o handshake de upload e os
    endpoints de auth seguem sob o default global (o teste companheiro prova isso). O
    `ThrottlerGuard` continua `APP_GUARD` global em `src/auth/auth.module.ts`
    (`[{ ttl: 60000, limit: 10 }]`), junto da única isenção anterior (`@SkipThrottle()` no
    `AppController`).
  - **Restauração de estado:** o caso limpa `throttlerStorage.storage.clear()` num `finally`;
    o `beforeEach` da suíte já limpa antes de cada teste. Sem isso, os contadores do
    companheiro vazariam para os outros testes da suíte (é exatamente o motivo de o verde
    anterior **não** provar a política — os e2e limpavam o storage entre testes).
  - **Como o companheiro é não-vacuoso:** `POST /auth/login` é `@Public()`, então o
    `JwtAuthGuard` (registrado antes do `ThrottlerGuard`) libera e o throttler **contabiliza**
    a requisição mesmo quando ela falha (401 credenciais) — logo o 429 aparece de fato, em vez
    de o endpoint nunca chegar ao throttle. Os requests de mídia, por estarem isentos, não
    contam; por isso os 12 de stream e os 12 de thumbnail não derrubam o orçamento de auth.
  - Arquivos alterados: `src/videos/videos.controller.ts` (import de `SkipThrottle` + os três
    decorators com comentário) e `test/video-streaming.e2e-spec.ts` (novo `describe`).
  - **Não alterados (por limite do SI):** `auth.module.ts`, `app.controller.ts`, a config e
    qualquer outro endpoint — o SI pede a mudança estreita, não um redesenho da política.

## Final gates (após as três partes, com o container `video-worker` NO AR)

- `npx tsc --noEmit` → exit 0.
- `npm run lint` → exit 0 (0 erros, 40 warnings pré-existentes).
- `npm test` (unit + integration) → exit 0, **39/39 suítes, 228/228 testes**.
- `npm run test:e2e` → exit 0, **5/5 suítes, 82/82 testes**.
