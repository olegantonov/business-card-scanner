# Scanner de Cartões de Visita

Aplicação web para quem volta de eventos com uma pilha de cartões de visita. Você
fotografa os cartões no celular, o Google Gemini lê e classifica cada contato, e uma
pessoa da equipe confere a leitura antes de gravar na base.

*English summary: [In English](#in-english).*

## Resumo

- **O que é:** um Cloudflare Worker que serve a interface e a API, guarda a fila e os
  contatos num banco D1 e as fotos num bucket R2. A leitura dos cartões usa a API do
  Google Gemini, chamada pelo servidor.
- **Para quem é:** gabinetes, assessorias e equipes que coletam cartões em eventos e
  precisam de uma lista de contatos conferida, com setor, prioridade e temas. A
  interface está em português e aceita uma faixa institucional opcional (brasão e
  nome do órgão).
- **Estado atual:** versão 1.2.0 no `package.json`. O fluxo funciona de ponta a ponta:
  captura, fila, leitura, conferência, planilha, API de consulta, webhooks e cópia
  opcional no Google Drive (fotos e planilha consolidada). Os testes automáticos cobrem só as funções puras (22
  testes em `npm test`). Fila, acesso e
  webhooks não têm teste automatizado.
- **Como rodar:** você precisa de uma conta na Cloudflare e de uma chave da API do
  Gemini. Instale com `npm install`, copie `wrangler.toml.example` para
  `wrangler.toml`, crie o banco e o bucket, aplique as quatro migrações e rode
  `npm run dev`. O passo a passo está em [Instalação](#instalação-passo-a-passo).

![Fluxo do cartão: o celular envia a foto ao Worker, que grava na fila (D1 e R2); o Gemini lê em segundo plano; uma pessoa confere; o contato vai para a tabela contatos, de onde saem planilha, API e webhooks](docs/fluxo-do-cartao.svg)

---

## O que ele faz

- Foto pela câmera ao vivo (a câmera fica aberta e você fotografa um cartão atrás do
  outro), upload de vários arquivos, arrastar e soltar, ou colar com Ctrl+V.
- **Envio sem espera:** o cartão entra numa fila e o servidor responde antes da
  leitura. O Gemini lê em segundo plano, e você segue fotografando.
- **Envio em lote:** escolha vários arquivos de uma vez; eles sobem em sequência, com
  o andamento na tela.
- **Frente e verso:** fotografe os dois lados e a leitura junta tudo num contato só.
- **Sigla separada do nome:** "CNPq" e "Conselho Nacional de Desenvolvimento
  Científico e Tecnológico" viram dois campos, e a busca encontra pelos dois.
- Leitura de nome, cargo, empresa, sigla, telefones, e-mails, site, endereço e redes
  sociais.
- Classificação de setor, segmento, prioridade, temas de interesse e um resumo de uma
  linha.
- **Aba de conferência:** a foto do cartão fica ao lado do que o Gemini leu, para você
  comparar campo por campo antes de salvar.
- **Conferência um a um:** ao salvar, a ficha seguinte da fila abre sozinha.
- **Aprovação em lote:** marque os cartões com leitura limpa e grave todos de uma vez.
  Descartar e mandar reler também funcionam em lote.
- Aviso de contato duplicado (mesmo e-mail, mesmo telefone ou mesmo nome e empresa) na
  hora da conferência.
- Cada pessoa da equipe entra com o **próprio código**, e o sistema registra quem
  cadastrou cada contato.
- Busca que ignora acentos e filtros por setor, segmento, prioridade e situação.
- Painel com totais por setor, prioridade e segmento.
- **Planilha de contatos em `.xlsx`** (abre no Excel com clique duplo) ou em CSV,
  respeitando os filtros da tela.
- **API de consulta** somente leitura e **webhooks** assinados para outros sistemas,
  com documentação em `/docs`.
- **Cópia no Google Drive (opcional):** as fotos de cada contato confirmado vão para
  uma pasta privada no Drive, com os dados na descrição do arquivo, e uma planilha do
  Google com todos os contatos fica na mesma pasta, atualizada sozinha.
- Campos de origem (evento e local): você preenche uma vez e eles valem para os
  cartões seguintes do mesmo evento.

## Como funciona

O diagrama acima resume o caminho. Em detalhe:

1. O navegador reduz a foto para 1600 px no lado maior, em JPEG, e envia para
   `POST /api/fila`.
2. O Worker grava a foto no R2 e uma linha na tabela `pendentes` do D1, com a situação
   `na_fila`, e responde `202`.
3. A leitura roda depois, dentro de `ctx.waitUntil()`. O Gemini devolve os campos e a
   classificação, e o cartão passa para `aguardando`.
4. Uma pessoa confere na aba de conferência. Ao aprovar, o cartão vira uma linha da
   tabela `contatos`.

Um deploy ou o fim do Worker pode interromper uma leitura. Para isso existe um Cron
Trigger que roda a cada minuto: ele devolve à fila o cartão parado em `lendo` há mais
de 2 minutos e retoma a leitura. Abrir a aba de conferência dispara a mesma varredura.

A chave da API do Gemini fica **no servidor** (Cloudflare secret) e não chega ao
navegador.

## Instalação passo a passo

### 1. Pré-requisitos

- Node.js 16.17 ou mais novo (exigência do wrangler 3 travado no `package-lock.json`).
- Conta na Cloudflare.
- Chave da API do Google Gemini, criada em <https://aistudio.google.com/apikey>.

### 2. Instalar as dependências

```bash
git clone https://github.com/olegantonov/business-card-scanner.git
cd business-card-scanner
npm install
```

A única dependência é o `wrangler`, como devDependency. Não há etapa de build.

### 3. Configuração

```bash
cp wrangler.toml.example wrangler.toml
```

Abra o `wrangler.toml` e preencha o `database_id` (passo seguinte), o domínio em
`[[routes]]` (ou deixe o bloco comentado para usar o endereço `workers.dev`) e
`ORGAO`/`NOME_GABINETE`. O `wrangler.toml` fica fora do Git porque identifica a sua
instalação.

### 4. Banco de dados e bucket

Crie o banco e o bucket na sua conta e copie o `database_id` para o `wrangler.toml`:

```bash
npx wrangler login
npx wrangler d1 create cartoes-visita         # copie o id impresso para o wrangler.toml
npx wrangler r2 bucket create cartoes-imagens
npx wrangler d1 execute cartoes-visita --remote --file=./migrations/0001_init.sql
npx wrangler d1 execute cartoes-visita --remote --file=./migrations/0002_fila_usuarios.sql
npx wrangler d1 execute cartoes-visita --remote --file=./migrations/0003_verso_sigla_api.sql
npx wrangler d1 execute cartoes-visita --remote --file=./migrations/0004_copia_drive.sql
```

### 5. Rodar na sua máquina

Crie o arquivo `.dev.vars` a partir de `.dev.vars.example`:

```
GEMINI_API_KEY="sua-chave-aqui"
ACCESS_CODE="um-codigo-de-teste"
```

Sem `ACCESS_CODE` e sem pessoas cadastradas, ninguém consegue entrar: é com esse
código que você abre a aba Equipe pela primeira vez.

Aplique as migrações no banco local e suba o servidor:

```bash
npx wrangler d1 execute cartoes-visita --local --file=./migrations/0001_init.sql
npx wrangler d1 execute cartoes-visita --local --file=./migrations/0002_fila_usuarios.sql
npx wrangler d1 execute cartoes-visita --local --file=./migrations/0003_verso_sigla_api.sql
npm run dev
```

Abra <http://localhost:8787>. Em modo local o banco é uma cópia na sua máquina. A
leitura dos cartões continua chamando a API do Gemini com a sua chave.

### 6. Publicar

```bash
npx wrangler secret put GEMINI_API_KEY     # cola a chave do Google
npx wrangler secret put ACCESS_CODE        # código mestre de administração
npm run deploy
```

O endereço aparece no fim do deploy. Se você configurou um domínio próprio no bloco
`[[routes]]`, o wrangler cria o registro DNS e desliga o endereço `workers.dev`.

Envie o link para a equipe e peça que adicionem o atalho à tela inicial do celular.

> A câmera ao vivo depende de HTTPS: o navegador bloqueia `getUserMedia` em HTTP. A
> camada de assets da Cloudflare responde os arquivos estáticos antes do Worker, então
> o redirecionamento para HTTPS em `src/index.js` só alcança as rotas de API. Para a
> página inicial, ligue **Always Use HTTPS** em SSL/TLS → Edge Certificates no painel
> da zona.

---

## Configuração

No `wrangler.toml`, seção `[vars]`:

| Variável | Para que serve | No `wrangler.toml.example` | Se ficar ausente |
|---|---|---|---|
| `GEMINI_MODEL` | Modelo do Gemini usado na leitura | `gemini-3.5-flash-lite` | `gemini-3.6-flash` |
| `GEMINI_API_MODE` | `auto`, `generate` (endpoint `generateContent`) ou `interactions` | `generate` | `auto` |
| `ORGAO` | Instituição na faixa do topo. Vazio = sem faixa | vazio | vazio |
| `NOME_GABINETE` | Nome exibido abaixo da instituição | `Gabinete` | `Gabinete` |

Segredos (via `wrangler secret put`, nunca no arquivo):

| Segredo | Para que serve |
|---|---|
| `GEMINI_API_KEY` | Chave da API do Google. Obrigatória |
| `ACCESS_CODE` | Código mestre de administração. Sem ele, você não cadastra a primeira pessoa da equipe |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN`, `DRIVE_PASTA_ID` | Cópia no Google Drive. Opcionais; o `scripts/conectar-drive.mjs` grava os quatro |

Para testes com um servidor falso, `GEMINI_BASE_URL` no `.dev.vars` troca o endereço
da API do Google.

**Sobre o modelo:** o `gemini-2.5-flash` deixou de aceitar contas novas em agosto de
2026 (a API responde 404 pedindo migração). O exemplo usa `gemini-3.5-flash-lite`
pelo endpoint `generateContent` e fixa `GEMINI_API_MODE = "generate"`. Em `auto`, o
código tenta primeiro o endpoint `interactions` para modelos Gemini 3 ou mais novos e
só depois cai no `generateContent`, o que gasta uma chamada a mais por leitura.

Medição do autor com o cartão de `exemplo/`, 4 amostras por modelo (preços por milhão
de tokens na data da medição):

| Modelo | Tempo | Entrada / saída (1M tokens) | Extração |
|---|---|---|---|
| `gemini-3.6-flash` | 11,1 s | US$ 0,75 / US$ 3,75 | referência |
| `gemini-3.1-flash-lite` | 6,9 s | US$ 0,25 / US$ 1,50 | idêntica |
| **`gemini-3.5-flash-lite`** | **1,9 a 2,8 s** | **US$ 0,30 / US$ 2,50** | **idêntica** |

Os campos caros de corrigir (nome, cargo, empresa, e-mail, telefone) saíram iguais
nos três. Para trocar de modelo, edite `GEMINI_MODEL` e publique de novo.

---

## Estrutura

```
business-card-scanner/
├── wrangler.toml.example       modelo do wrangler.toml: Worker, banco, bucket, domínio, cron e variáveis
├── .dev.vars.example           modelo dos segredos para rodar localmente
├── AGENTS.md                   regras de trabalho para agentes de código
├── migrations/
│   ├── 0001_init.sql            contatos + eventos
│   ├── 0002_fila_usuarios.sql   pendentes (fila) + usuarios (acesso)
│   ├── 0003_verso_sigla_api.sql sigla, verso, api_tokens, webhooks
│   └── 0004_copia_drive.sql     situação da cópia de cada contato no Drive
├── src/
│   ├── index.js                roteador: interface, API interna (/api) e API pública (/v1)
│   ├── auth.js                 código por pessoa, hash SHA-256, papéis
│   ├── fila.js                 fila, leitura em segundo plano, frente e verso, R2
│   ├── publica.js              API /v1 de consulta e tokens de leitura
│   ├── webhooks.js             disparo assinado em HMAC-SHA256
│   ├── drive.js                cópia das fotos dos contatos no Google Drive
│   ├── gemini.js               prompt, esquema JSON e chamada à API do Google
│   ├── planilha.js             gerador de .xlsx (ZIP + XML, sem dependência)
│   └── db.js                   gravação, busca, duplicados, estatísticas, exportação
├── public/                     interface em HTML, CSS e JS puro, sem framework
│   ├── brasao.svg              Brasão da República (variante colorida chapada)
│   └── docs.html               documentação da API, servida em /docs
├── docs/fluxo-do-cartao.svg    diagrama do fluxo usado neste README
├── scripts/conectar-drive.mjs  conecta a conta Google da cópia no Drive
├── test/extractor.test.js      testes das funções puras (npm test)
└── exemplo/cartao-exemplo.png  cartão fictício para testar
```

## Conferência: um a um ou em lote

Nada entra na base de contatos sem alguém aprovar. O que muda é o ritmo:

- **Um a um:** o botão *Conferir um a um* abre a ficha com a foto ao lado dos campos.
  *Salvar e ir ao próximo* grava e traz o cartão seguinte, sem passar pela lista.
  Descartar também avança. O contador mostra "cartão 3 de 9".
- **Em lote:** cada cartão da lista tem uma caixa de seleção. *Selecionar os prontos*
  marca todos os que o Gemini leu sem ressalva, e *Aprovar selecionados* grava todos
  com os dados lidos. *Descartar* e *Ler de novo* valem para qualquer seleção. O
  servidor aceita até 50 cartões por lote.

A lista mostra nome, cargo, empresa, telefone e e-mail de cada cartão, que é o que você
confere antes de aprovar em lote. Um cartão fica **fora** do lote de aprovação quando
pede um olhar na ficha, e a lista diz o motivo:

| Aviso | Quando aparece |
|---|---|
| A IA não reconheceu um cartão | a leitura voltou com `e_cartao_valido: false` |
| Sem nome nem empresa | não sobrou identificação para gravar |
| Confiança baixa na leitura | a leitura voltou com `confianca` abaixo de 0,7 |

Você pode marcar esses cartões à mão para descartar ou reler em lote. Só a
**aprovação** exige abrir a ficha. O servidor aplica o mesmo critério, então a API
também recusa a aprovação em lote desses cartões.

## Planilha de contatos

Na aba Contatos, *Baixar planilha (Excel)* gera um `.xlsx` que abre com clique duplo,
sem assistente de importação, com a primeira linha congelada e filtro automático.
*Baixar CSV* entrega o mesmo conteúdo com BOM e separador `;`, para importar em outro
sistema.

Os dois respeitam os filtros da tela: com a busca preenchida, só sai o que está
aparecendo. Limpe a busca e os filtros para levar todos. O limite é de 5.000 linhas
por arquivo.

As colunas saem com título legível ("Empresa / órgão", "Celular / WhatsApp") e a
classificação vem traduzida: `terceiro_setor` chega como "Terceiro setor". Todas as
células vão como texto, para telefone e CEP não perderem o zero à esquerda no Excel.

O `src/planilha.js` monta o `.xlsx` à mão (um ZIP com alguns XML dentro), sem
dependência de runtime no Worker.

> **A planilha leva dado pessoal de terceiros**, com telefone e e-mail em claro. A
> resposta sai com `cache-control: no-store`, mas o arquivo baixado fica sob a
> responsabilidade de quem baixou.

## Cópia no Google Drive (opcional)

Sem configuração extra, fotos e dados ficam só na Cloudflare (R2 e D1). Com a cópia
ligada, cada contato **confirmado** tem as fotos do cartão (frente e verso) enviadas
para uma pasta privada no Google Drive logo depois da confirmação:

- **Nome do arquivo:** `2026-09-02 Ana Souza - CNPq (frente).jpg`, que ordena a pasta
  por data.
- **Descrição do arquivo:** os dados do contato, um por linha (nome, cargo, empresa,
  e-mail, telefones, cidade, evento). A busca do Drive indexa a descrição, então dá
  para achar o cartão pelo e-mail ou pela empresa sem abrir o sistema.
- **Edição no sistema:** atualiza o nome e a descrição dos arquivos no Drive.
- **Exclusão no sistema:** manda os arquivos para a lixeira do Drive, que o Google
  esvazia sozinho em 30 dias.
- **Cartão ainda na fila:** não vai para o Drive, assim como não vai para a base.

Na mesma pasta fica a **planilha consolidada**, *Contatos do scanner (planilha
consolidada)*: uma planilha do Google com todos os contatos confirmados, nas mesmas
colunas do botão *Baixar planilha*. O cron a refaz a cada 10 minutos, só quando algum
contato foi criado, editado ou excluído. Ela serve só para leitura: o que alguém
editar nela some na atualização seguinte. A atualização acontece no mesmo arquivo, e
o link não muda. A exceção é a exclusão de contato. Como o histórico de versões do
Google Planilhas guardaria o contato excluído, o sistema cria uma planilha nova e
manda a antiga para a lixeira, que se esvazia em 30 dias, como as fotos. O botão
*Abrir a planilha* da aba Integrações sempre leva à atual.

Os contatos que já existiam quando a cópia foi ligada sobem aos poucos pelo cron, cerca
de 10 por minuto (cada cópia leva uns 4 s), dos mais antigos para os mais novos. Num lote grande de aprovação, o que
não couber nos 30 s do `waitUntil` também fica para o cron.

**Como ligar.** Você precisa de um cliente OAuth do tipo *App para computador*, num
projeto do Google Cloud com a API do Google Drive ativada. Baixe o
`client_secret.json` dele e rode, fora do horário de escaneamento:

```bash
node scripts/conectar-drive.mjs caminho/do/client_secret.json
```

O script mostra um link. Abra no navegador do mesmo computador, entre com a conta
onde a cópia deve ficar e clique em *Permitir*. O script cria a pasta *Cartões de
visita (cópia do scanner)* nessa conta e grava os quatro segredos no Worker. Nenhum
segredo aparece na tela nem vai para arquivo. Gravar segredo publica uma versão nova
do Worker e interrompe leituras em andamento, como qualquer deploy.

A autorização pede só o escopo `drive.file`: o sistema enxerga os arquivos que ele
mesmo criou e nada mais do Drive da conta. Se a tela de consentimento do projeto
estiver em modo de teste, a autorização vence em 7 dias, e o script avisa quando
for o caso.

**Acompanhar.** A aba *Integrações* (só administração) mostra quantos contatos já
foram copiados, quantos aguardam e quantos deram erro, com a última mensagem de
erro, e quando a planilha foi atualizada. *Atualizar a planilha agora* refaz a
planilha na hora, sem esperar o cron. Cada contato tem 6 tentativas, com 10 minutos entre elas. Depois disso, fica
como erro até alguém clicar em *Tentar de novo os que deram erro*.

**Reconectar** (autorização revogada ou vencida): rode o script de novo passando a
pasta atual, para não criar outra:

```bash
node scripts/conectar-drive.mjs caminho/do/client_secret.json --pasta ID_DA_PASTA
```

**Desligar:** `npx wrangler secret delete DRIVE_PASTA_ID`. O que já está no Drive
continua lá.

## Acesso da equipe

Cada pessoa tem um código que serve de senha e identifica quem cadastrou cada contato.

1. Entre com o `ACCESS_CODE` (o segredo do `wrangler secret put`). Ele funciona como
   **código mestre de administração**: é com ele que você cadastra a equipe na
   primeira vez, e ele continua valendo se a tabela de usuários ficar vazia.
2. Abra a aba **Equipe**, digite o nome da pessoa, use o código sugerido (ou escreva
   outro) e cadastre.
3. Entregue o código à pessoa. **Ele aparece uma única vez**: o banco guarda só o hash
   SHA-256.

Quando alguém sai da equipe: aba Equipe → *Desativar*. O histórico dos contatos que a
pessoa cadastrou continua intacto.

## API interna

Todas as rotas, exceto `/api/config`, exigem o cabeçalho `x-acesso` com o código da
pessoa. O servidor tira do código o nome de quem registrou.

| Método | Rota | O que faz |
|---|---|---|
| GET | `/api/config` | Nome do gabinete e listas de classificação (pública) |
| POST | `/api/entrar` | Diz de quem é o código: `{ nome, papel }` |
| POST | `/api/fila` | Recebe `{ imagem, origem_evento, origem_local }`, grava e responde `202` |
| GET | `/api/fila` | Cartões pendentes, com contagem por situação |
| GET | `/api/fila/:id` | Um cartão: dados lidos e possíveis duplicados |
| GET | `/api/fila/:id/imagem` | Foto do cartão (do R2) |
| GET | `/api/fila/:id/imagem/verso` | Foto do verso |
| POST | `/api/fila/:id/confirmar` | Aprova o cartão conferido, que vira contato |
| POST | `/api/fila/:id/verso` | Anexa o verso a um cartão da fila e manda reler |
| POST | `/api/fila/:id/reprocessar` | Manda o Gemini ler de novo |
| POST | `/api/fila/lote` | Recebe `{ acao, ids }` e aprova, descarta ou manda reler até 50 cartões |
| DELETE | `/api/fila/:id` | Descarta o cartão e apaga as fotos |
| GET | `/api/contatos` | Lista com `q`, `setor`, `segmento`, `prioridade`, `status`, `limit`, `offset` |
| GET/PUT/PATCH/DELETE | `/api/contatos/:id` | Lê, edita ou exclui um contato |
| GET | `/api/contatos/:id/imagem` | Foto do cartão que originou o contato (`/verso` para o verso) |
| GET | `/api/estatisticas` | Números do painel |
| GET | `/api/export.xlsx` | Planilha do Excel com a lista filtrada (até 5.000 linhas) |
| GET | `/api/export.csv` | O mesmo conteúdo em CSV, com BOM e separador `;` |
| GET/POST | `/api/usuarios` | Lista ou cadastra a equipe (só administração) |
| DELETE | `/api/usuarios/:id` | Desativa o acesso de alguém (só administração) |
| GET/POST | `/api/tokens` | Tokens da API de consulta (só administração) |
| DELETE | `/api/tokens/:id` | Desativa um token (só administração) |
| GET/POST | `/api/webhooks` | Assinaturas de webhook e últimas entregas (só administração) |
| POST | `/api/webhooks/:id/testar` | Envia uma entrega de teste com um contato fictício (só administração) |
| DELETE | `/api/webhooks/:id` | Apaga a assinatura (só administração) |

### Situações de um cartão na fila

`na_fila` → `lendo` → `aguardando` (pronto para conferir) → `confirmado`

Se a leitura falhar 3 vezes, o cartão para em `erro` e aparece na conferência com o
motivo e um botão para tentar de novo. Vale também para a leitura interrompida no
meio (um deploy, ou o Gemini levando mais de 25 s): na terceira interrupção o cartão
vira `erro`, em vez de ficar parado sem aviso. `descartado` marca o cartão recusado na
conferência; o descarte apaga as fotos do R2.

## API pública e webhooks

Outros sistemas consultam os contatos pela API `/v1`, **somente leitura**, com
`Authorization: Bearer <token>`. Não existe rota de escrita: um token vazado expõe
dados, mas não altera a base. As respostas não trazem as fotos, só os indicadores
`tem_foto` e `tem_verso`.

A documentação para quem vai integrar fica em **`/docs`** da sua instalação, com
exemplos de chamada, modelo de dados, códigos de erro e validação de assinatura em
Node, Python e PHP. O próprio Worker serve essa página, então ela acompanha a versão
publicada.

| Método | Rota | O que faz |
|---|---|---|
| GET | `/v1/contatos` | Lista com `q`, `setor`, `segmento`, `prioridade`, `status`, `evento`, `desde`, `limite`, `offset` |
| GET | `/v1/contatos/:id` | Um contato |
| GET | `/v1/estatisticas` | Totais por setor, prioridade, segmento e situação |

Tokens e webhooks são criados na aba **API** do sistema (só administração). Token e
segredo aparecem **uma única vez**; o banco guarda só o hash SHA-256.

Os webhooks disparam `contato.criado`, `contato.atualizado` e `contato.excluido` num
`POST` JSON assinado em HMAC-SHA256 no cabeçalho `x-assinatura`. Eles exigem URL
`https`, esperam resposta 2xx em até 10 s e se desativam após 10 falhas seguidas. O
disparo roda em `ctx.waitUntil()`, então um webhook lento não atrasa a resposta para
quem está usando o sistema.

## Faixa institucional (opcional)

Com a variável `ORGAO` preenchida, o topo mostra uma faixa com o brasão e o nome da
instituição em caixa alta. Com `ORGAO` vazia, a faixa some e a interface fica neutra.

O `public/brasao.svg` do projeto é o Brasão da República Federativa do Brasil
(símbolo oficial, regulado pela Lei 5.700/71). Troque pelo da sua instituição se for o
caso.

Se usar o brasão da República, siga o
[Manual de Identidade Visual do Senado Federal](https://www12.senado.leg.br/identidadevisual):
sem rotação, sem alterar a proporção, nome em caixa alta, sobre fundo chapado. O manual
[proíbe aplicar sobre fundo irregular](https://www12.senado.leg.br/identidadevisual/armas-nacionais/usos-proibidos)
e só admite as variantes oficiais, então não crie uma versão monocromática própria.

## Testes

```bash
npm test
```

Os testes rodam com Node puro, sem rede e sem banco. Cobrem a extração do JSON nos
dois formatos de resposta da API do Google, a normalização dos campos (acentos,
e-mails, UF, valores fora da lista), a chave de busca sem acentos, a geração do CSV e
a montagem do `.xlsx` (CRC32, nome das colunas depois de Z, peças obrigatórias do
pacote) e, na cópia do Drive, o nome do arquivo, a descrição e o corpo do upload.
Últimas linhas da saída atual:

```
  ok  nome do arquivo no Drive leva data, nome e sigla, sem caractere proibido
  ok  nome do arquivo sem nome nem empresa ainda identifica o lado
  ok  descricao do Drive lista so os campos preenchidos e fecha com o id
  ok  descricao longa e cortada sem perder o id
  ok  upload multipart leva metadados em UTF-8 e os bytes da foto intactos

22 testes passaram.
```

## Custos

- Workers, D1 e R2 têm plano gratuito na Cloudflare. Confira os limites atuais antes de
  publicar.
- Cada leitura é uma chamada à API do Gemini, cobrada por token (veja a tabela em
  [Configuração](#configuração)). O navegador reduz a foto para 1600 px no lado maior
  antes de enviar, o que diminui os tokens de entrada.

## Segurança e privacidade

- A chave da API do Gemini fica no servidor e não chega ao navegador.
- A foto do cartão vai ao Google para a leitura e fica guardada no bucket R2 da sua
  conta. Descartar um cartão ou excluir um contato apaga as fotos dele.
- As rotas de imagem exigem o código de acesso, e a API pública não entrega fotos.
- Os dados são pessoais de terceiros. Use códigos de acesso individuais, restrinja o
  link à equipe e trate o banco conforme a LGPD (finalidade declarada, prazo de guarda
  e exclusão; a rota `DELETE /api/contatos/:id` atende a exclusão).
- Com a cópia no Google Drive ligada, as fotos e os dados dos contatos confirmados
  passam a existir também na conta Google conectada. A pasta nasce privada; trate o
  compartilhamento dela com o mesmo cuidado do acesso ao sistema.
- A tabela `eventos` registra quem criou, editou ou excluiu cada contato.

---

## In English

**Business card scanner** for teams that collect business cards at events. You
photograph cards on your phone, Google Gemini reads and classifies each contact in the
background, and a team member reviews the result before it goes into the contact list.

- **What it is:** a Cloudflare Worker that serves the web app and its API. The queue
  and contacts live in a D1 database, photos in an R2 bucket. The server calls the
  Gemini API, so the key never reaches the browser.
- **Who it is for:** offices, advisory teams and event staff who need a reviewed
  contact list with sector, priority and topics. The interface is in Brazilian
  Portuguese and supports an optional institutional header (coat of arms and agency
  name).
- **Status:** version 1.2.0 in `package.json`. The full flow works: capture, queue,
  reading, human review (one by one or in batches of up to 50), `.xlsx`/CSV export, a
  read-only `/v1` API with bearer tokens, HMAC-SHA256 signed webhooks and an optional
  Google Drive backup of confirmed cards (`scripts/conectar-drive.mjs`). Automated
  tests cover the pure functions only (22 tests, `npm test`).
- **How to run:** you need a Cloudflare account and a Gemini API key.

```bash
git clone https://github.com/olegantonov/business-card-scanner.git
cd business-card-scanner
npm install
cp wrangler.toml.example wrangler.toml      # fill in database_id, routes, ORGAO
cp .dev.vars.example .dev.vars              # set GEMINI_API_KEY and ACCESS_CODE
npx wrangler login
npx wrangler d1 create cartoes-visita       # paste the id into wrangler.toml
for f in migrations/*.sql; do npx wrangler d1 execute cartoes-visita --local --file="$f"; done
npm run dev                                 # http://localhost:8787
```

`ACCESS_CODE` is the master admin code. Without it, and with no team members
registered, nobody can sign in. To deploy, create the `cartoes-imagens` R2 bucket,
run the migrations with `--remote`, set both secrets with `npx wrangler secret put`
and run `npm run deploy`. The sections above, in Portuguese, cover configuration, the
review flow, the internal and public APIs, webhooks and privacy.
