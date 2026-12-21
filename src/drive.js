/**
 * Copia de seguranca dos cartoes no Google Drive.
 *
 * Todo contato confirmado ganha, numa pasta do Drive, as fotos do cartao
 * (frente e verso). Os dados lidos vao na descricao de cada arquivo, que a
 * busca do Drive indexa: o cartao continua achavel pelo nome, empresa ou
 * e-mail mesmo sem a Cloudflare.
 *
 * Opcional: sem os quatro segredos (GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET,
 * GOOGLE_REFRESH_TOKEN e DRIVE_PASTA_ID) nada e copiado e nada quebra.
 * O scripts/conectar-drive.mjs gera os quatro.
 *
 * A credencial tem escopo drive.file: o Worker so enxerga os arquivos que ele
 * mesmo criou, nunca o resto do Drive da conta. E o que limita o estrago se o
 * segredo vazar.
 *
 * Mesma trava da fila: o "changes" do UPDATE impede que cron e waitUntil
 * copiem o mesmo contato ao mesmo tempo. Se uma copia morrer no meio (deploy,
 * fim dos 30 s do waitUntil), a tentativa seguinte procura no Drive o que ja
 * subiu, pela propriedade contato_id, antes de enviar de novo. Assim nao
 * aparece foto duplicada na pasta.
 *
 * Na mesma pasta fica uma planilha do Google com todos os contatos, refeita
 * pelo cron a cada 10 minutos quando algo mudou (sincronizarPlanilha).
 */

import { listarParaExport, paraXlsx } from './db.js';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';

export const MAX_TENTATIVAS = 6;
/** Espera entre tentativas: um Drive fora do ar por meia hora nao queima todas. */
const MINUTOS_ENTRE_TENTATIVAS = 10;
/** Copia em "copiando" ha mais tempo que isso morreu no meio do caminho. */
const MINUTOS_TRAVADO = 3;
const TIMEOUT_MS = 20_000;
/** Acima disso o Drive nao aceita upload numa requisicao so. */
const LIMITE_MULTIPART = 5 * 1024 * 1024;

const iso = (ms) => new Date(ms).toISOString();

export function driveAtivo(env) {
  return Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET
    && env.GOOGLE_REFRESH_TOKEN && env.DRIVE_PASTA_ID);
}

/** Falha da credencial: nao adianta seguir para o proximo contato do lote. */
class ErroCredencial extends Error {}

/* ---------- funcoes puras (cobertas por teste) ---------- */

const EXTENSAO = {
  'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png',
  'image/webp': 'webp', 'image/heic': 'heic', 'image/heif': 'heif'
};

const limparNome = (v) => String(v ?? '')
  .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ')
  .replace(/\s+/g, ' ')
  .trim();

/** "2026-09-02 Ana Souza - Embrapa (frente).jpg": ordena por data na pasta. */
export function nomeArquivo(c, lado, mime) {
  const data = String(c.criado_em || '').slice(0, 10);
  const quem = limparNome(c.nome) || 'Sem nome';
  const onde = limparNome(c.sigla || c.empresa);
  const base = [data, onde ? `${quem} - ${onde}` : quem].filter(Boolean).join(' ').slice(0, 150);
  return `${base} (${lado}).${EXTENSAO[String(mime || '').toLowerCase()] || 'jpg'}`;
}

const CAMPOS_DESCRICAO = [
  ['nome', 'Nome'], ['cargo', 'Cargo'], ['empresa', 'Empresa / órgão'], ['sigla', 'Sigla'],
  ['departamento', 'Departamento'], ['email', 'E-mail'], ['email_secundario', 'E-mail secundário'],
  ['celular', 'Celular'], ['telefone', 'Telefone'], ['site', 'Site'], ['endereco', 'Endereço'],
  ['cidade', 'Cidade'], ['uf', 'UF'], ['origem_evento', 'Evento'], ['origem_local', 'Local'],
  ['data_captura', 'Data do contato'], ['registrado_por', 'Cadastrado por']
];

/** Texto da descricao do arquivo no Drive, uma linha por campo preenchido. */
export function descricao(c) {
  const linhas = CAMPOS_DESCRICAO
    .map(([campo, rotulo]) => [rotulo, String(c[campo] ?? '').trim().slice(0, 300)])
    .filter(([, valor]) => valor)
    .map(([rotulo, valor]) => `${rotulo}: ${valor}`);
  // o id fecha o texto e nunca e cortado: e o que liga o arquivo ao contato
  return `${linhas.join('\n').slice(0, 3500)}\nId no scanner: ${c.id}`;
}

/** Corpo multipart/related do upload: metadados em JSON e os bytes da foto. */
export function corpoMultipart(metadados, bytes, mime, fronteira) {
  const enc = new TextEncoder();
  const cabeca = enc.encode(
    `--${fronteira}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n`
    + `${JSON.stringify(metadados)}\r\n`
    + `--${fronteira}\r\nContent-Type: ${mime}\r\n\r\n`
  );
  const pe = enc.encode(`\r\n--${fronteira}--`);
  const corpo = new Uint8Array(cabeca.length + bytes.length + pe.length);
  corpo.set(cabeca, 0);
  corpo.set(bytes, cabeca.length);
  corpo.set(pe, cabeca.length + bytes.length);
  return corpo;
}

/* ---------- Google ---------- */

// vale para o isolate inteiro: poupa uma troca de token por contato copiado
let acesso = null;

async function tokenDeAcesso(env) {
  if (acesso && acesso.expira - Date.now() > 60_000) return acesso.token;

  let resp;
  try {
    resp = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: env.GOOGLE_CLIENT_ID,
        client_secret: env.GOOGLE_CLIENT_SECRET,
        refresh_token: env.GOOGLE_REFRESH_TOKEN,
        grant_type: 'refresh_token'
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
  } catch (e) {
    throw new ErroCredencial(`Sem resposta do login do Google: ${e?.message || e}`);
  }
  const dados = await resp.json().catch(() => ({}));
  if (!resp.ok || !dados.access_token) {
    if (dados.error === 'invalid_grant') {
      throw new ErroCredencial('A autorização do Google expirou ou foi revogada. Rode de novo: node scripts/conectar-drive.mjs');
    }
    throw new ErroCredencial(`O Google recusou a credencial: ${dados.error || `HTTP ${resp.status}`}`);
  }
  acesso = { token: dados.access_token, expira: Date.now() + (dados.expires_in || 3600) * 1000 };
  return acesso.token;
}

async function pedir(token, url, opcoes = {}) {
  const resp = await fetch(url, {
    ...opcoes,
    headers: { authorization: `Bearer ${token}`, ...(opcoes.headers || {}) },
    signal: AbortSignal.timeout(TIMEOUT_MS)
  });
  const texto = await resp.text();
  let json = null;
  try { json = texto ? JSON.parse(texto) : null; } catch { /* resposta nao-JSON */ }
  if (!resp.ok) {
    if (resp.status === 401) acesso = null;
    const msg = `O Drive respondeu ${resp.status}: ${json?.error?.message || texto.slice(0, 200)}`;
    // 401/403 de credencial valem para todos os contatos, nao so para este
    if (resp.status === 401 || (resp.status === 403 && /insufficient|scope|permission/i.test(msg))) {
      throw new ErroCredencial(msg);
    }
    throw new Error(msg);
  }
  return { json, resp };
}

/** Cria o arquivo ou, com `existente`, troca o conteudo de um que ja esta la. */
async function enviarArquivo(token, metadados, bytes, mime, existente = null) {
  const destinoBase = existente ? `${UPLOAD}/${encodeURIComponent(existente)}` : UPLOAD;
  const metodo = existente ? 'PATCH' : 'POST';
  if (bytes.length <= LIMITE_MULTIPART) {
    const fronteira = `cartao-${crypto.randomUUID()}`;
    const { json } = await pedir(token, `${destinoBase}?uploadType=multipart&fields=id`, {
      method: metodo,
      headers: { 'content-type': `multipart/related; boundary=${fronteira}` },
      body: corpoMultipart(metadados, bytes, mime, fronteira)
    });
    return json.id;
  }

  const { resp } = await pedir(token, `${destinoBase}?uploadType=resumable&fields=id`, {
    method: metodo,
    headers: {
      'content-type': 'application/json; charset=UTF-8',
      'x-upload-content-type': mime,
      'x-upload-content-length': String(bytes.length)
    },
    body: JSON.stringify(metadados)
  });
  const destino = resp.headers.get('location');
  if (!destino) throw new Error('O Drive não devolveu o endereço de envio.');
  const { json } = await pedir(token, destino, {
    method: 'PUT',
    headers: { 'content-type': mime },
    body: bytes
  });
  return json.id;
}

/** Arquivos deste contato que ja estao no Drive, por lado: {frente: id, verso: id}. */
async function noDrive(token, contatoId) {
  // o id entra na consulta do Drive: so aceita o formato que o sistema gera
  if (!/^[\w-]+$/.test(contatoId)) return {};
  const q = `appProperties has { key='contato_id' and value='${contatoId}' } and trashed = false`;
  const { json } = await pedir(
    token,
    `${API}/files?q=${encodeURIComponent(q)}&fields=${encodeURIComponent('files(id,appProperties)')}&spaces=drive`
  );
  const ids = {};
  for (const f of json?.files || []) {
    const lado = f.appProperties?.lado;
    if (lado && !ids[lado]) ids[lado] = f.id;
  }
  return ids;
}

/* ---------- operacoes ---------- */

/**
 * Copia as fotos de um contato para o Drive. Seguro para rodar duas vezes:
 * so pega quem ainda nao foi copiado e nao esta sendo copiado agora.
 */
export async function copiarContato(env, id) {
  if (!driveAtivo(env)) return { ok: false, motivo: 'desligado' };

  const agora = Date.now();
  const marcou = await env.DB.prepare(
    `UPDATE contatos SET drive_status = 'copiando', drive_em = ?, drive_tentativas = drive_tentativas + 1
     WHERE id = ? AND drive_tentativas < ?
       AND (drive_status IS NULL OR (drive_status = 'copiando' AND drive_em < ?))`
  ).bind(iso(agora), id, MAX_TENTATIVAS, iso(agora - MINUTOS_TRAVADO * 60_000)).run();
  if (!marcou.meta?.changes) return { ok: false, motivo: 'ja_em_andamento' };

  const c = await env.DB.prepare('SELECT * FROM contatos WHERE id = ?').bind(id).first();
  if (!c) return { ok: false, motivo: 'sumiu' };

  try {
    const token = await tokenDeAcesso(env);
    const ids = await noDrive(token, id);

    for (const [lado, chave] of [['frente', c.imagem_key], ['verso', c.imagem_verso_key]]) {
      if (!chave || ids[lado]) continue;
      const obj = await env.IMAGENS.get(chave);
      if (!obj) continue;
      const mime = obj.httpMetadata?.contentType || 'image/jpeg';
      ids[lado] = await enviarArquivo(token, {
        name: nomeArquivo(c, lado, mime),
        description: descricao(c),
        parents: [env.DRIVE_PASTA_ID],
        appProperties: { contato_id: id, lado }
      }, new Uint8Array(await obj.arrayBuffer()), mime);
    }

    if (!Object.keys(ids).length) {
      await env.DB.prepare(
        `UPDATE contatos SET drive_status = 'erro', drive_erro = ?, drive_em = ? WHERE id = ?`
      ).bind('A foto do cartão não está no armazenamento: não há o que copiar.', iso(Date.now()), id).run();
      return { ok: false, motivo: 'sem_foto' };
    }

    const fim = await env.DB.prepare(
      `UPDATE contatos SET drive_status = 'copiado', drive_ids = ?, drive_erro = NULL, drive_em = ?
       WHERE id = ? RETURNING atualizado_em`
    ).bind(JSON.stringify(ids), iso(Date.now()), id).first();

    if (!fim) {
      // o contato foi excluido enquanto copiava: a copia nao pode sobrar no Drive
      await lixeira(token, Object.values(ids));
    } else if (fim.atualizado_em !== c.atualizado_em) {
      // editado enquanto copiava: a descricao subiu com os dados antigos
      await atualizarCopia(env, id);
    }
    return { ok: true, ids };
  } catch (e) {
    const mensagem = String(e?.message || e).slice(0, 500);
    const proximo = c.drive_tentativas >= MAX_TENTATIVAS ? 'erro' : null;
    await env.DB.prepare(
      'UPDATE contatos SET drive_status = ?, drive_erro = ?, drive_em = ? WHERE id = ?'
    ).bind(proximo, mensagem, iso(Date.now()), id).run();
    return { ok: false, motivo: mensagem, parar: e instanceof ErroCredencial };
  }
}

/** Copia uma lista de contatos ate o prazo; o que sobrar o cron pega depois. */
export async function copiarVarios(env, ids, prazoMs = 20_000) {
  if (!driveAtivo(env)) return 0;
  const inicio = Date.now();
  let feitos = 0;
  for (const id of ids) {
    if (Date.now() - inicio > prazoMs) break;
    const r = await copiarContato(env, id).catch((e) => ({ ok: false, motivo: String(e) }));
    if (r.ok) feitos++;
    if (r.parar) break;
  }
  return feitos;
}

/**
 * Chamado pelo cron: copia o que ainda nao foi (inclusive os contatos de antes
 * desta funcao existir) e retenta o que falhou, com espera entre tentativas.
 */
export async function copiarPendentes(env, { limite = 20, prazoMs = 45_000 } = {}) {
  if (!driveAtivo(env)) return 0;
  const agora = Date.now();
  const travado = iso(agora - MINUTOS_TRAVADO * 60_000);

  // morreu no meio vezes demais: para de tentar e mostra para o admin
  await env.DB.prepare(
    `UPDATE contatos SET drive_status = 'erro',
       drive_erro = COALESCE(drive_erro, 'A cópia foi interrompida antes de terminar várias vezes seguidas.')
     WHERE drive_status = 'copiando' AND drive_em < ? AND drive_tentativas >= ?`
  ).bind(travado, MAX_TENTATIVAS).run();

  const { results } = await env.DB.prepare(
    `SELECT id FROM contatos
     WHERE drive_tentativas < ? AND (
       (drive_status IS NULL AND (drive_em IS NULL OR drive_em < ?))
       OR (drive_status = 'copiando' AND drive_em < ?))
     ORDER BY criado_em LIMIT ?`
  ).bind(MAX_TENTATIVAS, iso(agora - MINUTOS_ENTRE_TENTATIVAS * 60_000), travado, limite).all();

  return copiarVarios(env, (results || []).map((r) => r.id), prazoMs);
}

/** Depois de uma edicao, leva o nome e os dados novos para os arquivos do Drive. */
export async function atualizarCopia(env, id) {
  if (!driveAtivo(env)) return;
  try {
    const c = await env.DB.prepare('SELECT * FROM contatos WHERE id = ?').bind(id).first();
    // ainda nao copiado: quando for, ja sobe com os dados atuais
    if (!c || c.drive_status !== 'copiado' || !c.drive_ids) return;

    const token = await tokenDeAcesso(env);
    const chaves = { frente: c.imagem_key, verso: c.imagem_verso_key };
    for (const [lado, arquivo] of Object.entries(JSON.parse(c.drive_ids))) {
      const cabeca = chaves[lado] ? await env.IMAGENS.head(chaves[lado]) : null;
      const mime = cabeca?.httpMetadata?.contentType || 'image/jpeg';
      await pedir(token, `${API}/files/${encodeURIComponent(arquivo)}?fields=id`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json; charset=UTF-8' },
        body: JSON.stringify({ name: nomeArquivo(c, lado, mime), description: descricao(c) })
      });
    }
  } catch (e) {
    // a foto, que e o que importa guardar, ja esta la; so a descricao ficou velha
    console.error(`drive: nao atualizou a copia de ${id}: ${e?.message || e}`);
  }
}

async function lixeira(token, arquivos) {
  for (const arquivo of arquivos) {
    await pedir(token, `${API}/files/${encodeURIComponent(arquivo)}?fields=id`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json; charset=UTF-8' },
      body: JSON.stringify({ trashed: true })
    }).catch((e) => console.error(`drive: nao mandou ${arquivo} para a lixeira: ${e?.message || e}`));
  }
}

/**
 * Contato excluido no sistema sai tambem do Drive (LGPD: excluir e excluir).
 * Vai para a lixeira, que o Google esvazia sozinho em 30 dias.
 */
export async function apagarCopia(env, id) {
  if (!driveAtivo(env)) return;
  try {
    const token = await tokenDeAcesso(env);
    await lixeira(token, Object.values(await noDrive(token, id)));
  } catch (e) {
    console.error(`drive: nao apagou a copia de ${id}: ${e?.message || e}`);
  }
}

/* ---------- planilha consolidada ---------- */

const MIME_XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const MIME_PLANILHA_GOOGLE = 'application/vnd.google-apps.spreadsheet';
const NOME_PLANILHA = 'Contatos do scanner (planilha consolidada)';
/** Mude quando as colunas da exportacao mudarem: forca a planilha a ser refeita. */
const LAYOUT_PLANILHA = 1;

async function acharPlanilhas(token) {
  const q = "appProperties has { key='tipo' and value='planilha' } and trashed = false";
  const campos = 'files(id,webViewLink,modifiedTime,appProperties)';
  const { json } = await pedir(
    token,
    `${API}/files?q=${encodeURIComponent(q)}&fields=${encodeURIComponent(campos)}&spaces=drive&orderBy=createdTime%20desc`
  );
  return json?.files || [];
}

/**
 * Refaz a planilha do Drive a partir do banco, se algo mudou desde a ultima vez.
 *
 * Atualiza no mesmo arquivo, para o link continuar valendo. A excecao e quando
 * houve exclusao de contato: o historico de versoes do Google Planilhas
 * guardaria o excluido para sempre, entao sai uma planilha nova e a antiga vai
 * para a lixeira, que o Google esvazia em 30 dias - a mesma regra das fotos.
 */
export async function sincronizarPlanilha(env, { forcar = false } = {}) {
  if (!driveAtivo(env)) return { ok: false, motivo: 'desligado' };
  try {
    const estado = await env.DB.prepare(
      'SELECT COUNT(*) AS n, MAX(atualizado_em) AS ultimo FROM contatos'
    ).first();
    // insercao e exclusao mudam a contagem; edicao muda o atualizado_em
    const assinatura = `${LAYOUT_PLANILHA}|${estado?.n || 0}|${estado?.ultimo || ''}`;

    const token = await tokenDeAcesso(env);
    const [atual, ...sobras] = await acharPlanilhas(token);
    if (sobras.length) await lixeira(token, sobras.map((f) => f.id));
    if (atual && atual.appProperties?.assinatura === assinatura && !forcar) {
      return { ok: true, motivo: 'sem_mudanca', id: atual.id };
    }

    let recriar = !atual;
    if (atual) {
      const exclusoes = await env.DB.prepare(
        `SELECT COUNT(*) AS n FROM eventos WHERE acao = 'excluido' AND criado_em > ?`
      ).bind(atual.appProperties?.sincronizada_em || '').first();
      recriar = (exclusoes?.n || 0) > 0;
    }

    const bytes = paraXlsx(await listarParaExport(env.DB, {}, 50_000), 'Contatos');
    const propriedades = { tipo: 'planilha', assinatura, sincronizada_em: new Date().toISOString() };

    if (!recriar) {
      await enviarArquivo(token, { appProperties: propriedades }, bytes, MIME_XLSX, atual.id);
      return { ok: true, id: atual.id };
    }

    const novo = await enviarArquivo(token, {
      name: NOME_PLANILHA,
      mimeType: MIME_PLANILHA_GOOGLE,
      parents: [env.DRIVE_PASTA_ID],
      description: 'Refeita sozinha a partir do scanner de cartões a cada 10 minutos. '
        + 'Não edite: o que for alterado aqui some na próxima atualização. '
        + 'Contém dados pessoais de terceiros: não compartilhe.',
      appProperties: propriedades
    }, bytes, MIME_XLSX);
    if (atual) await lixeira(token, [atual.id]);
    return { ok: true, id: novo, recriada: true };
  } catch (e) {
    console.error(`drive: nao atualizou a planilha: ${e?.message || e}`);
    return { ok: false, motivo: String(e?.message || e).slice(0, 300) };
  }
}

/** Resumo para a aba Integracoes. */
export async function situacaoDrive(env) {
  const { results } = await env.DB.prepare(
    `SELECT COALESCE(drive_status, 'pendente') AS chave, COUNT(*) AS n FROM contatos GROUP BY chave`
  ).all();
  const contagem = { copiado: 0, pendente: 0, erro: 0 };
  for (const r of results || []) {
    const chave = r.chave === 'copiando' ? 'pendente' : r.chave;
    contagem[chave] = (contagem[chave] || 0) + r.n;
  }
  const ultimo = await env.DB.prepare(
    `SELECT drive_erro, drive_em FROM contatos WHERE drive_erro IS NOT NULL ORDER BY drive_em DESC LIMIT 1`
  ).first();
  let planilha = null;
  if (driveAtivo(env)) {
    try {
      const [f] = await acharPlanilhas(await tokenDeAcesso(env));
      if (f) planilha = { link: f.webViewLink, atualizada_em: f.appProperties?.sincronizada_em || f.modifiedTime };
    } catch { /* a contagem acima continua valendo sem o link */ }
  }
  return {
    ativo: driveAtivo(env),
    pasta: env.DRIVE_PASTA_ID ? `https://drive.google.com/drive/folders/${env.DRIVE_PASTA_ID}` : null,
    planilha,
    contagem,
    ultimo_erro: ultimo ? { mensagem: ultimo.drive_erro, em: ultimo.drive_em } : null
  };
}

/** Devolve para a fila de copia os contatos que desistiram por erro. */
export async function retomarErros(env) {
  const r = await env.DB.prepare(
    `UPDATE contatos SET drive_status = NULL, drive_tentativas = 0, drive_erro = NULL, drive_em = NULL
     WHERE drive_status = 'erro'`
  ).run();
  return r.meta?.changes || 0;
}
