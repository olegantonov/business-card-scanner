#!/usr/bin/env node
/**
 * Conecta uma conta Google ao scanner, para a copia dos cartoes no Drive.
 *
 *   node scripts/conectar-drive.mjs caminho/do/client_secret.json [--pasta ID]
 *
 * O client_secret.json e de um cliente OAuth do tipo "App para computador"
 * (Google Cloud Console > APIs e servicos > Credenciais), num projeto com a
 * API do Google Drive ativada.
 *
 * O que o script faz:
 *  1. sobe um servidor so em 127.0.0.1 e mostra o link de autorizacao;
 *  2. depois do "Permitir", troca o codigo por um refresh token com escopo
 *     drive.file (o Worker so enxerga o que ele mesmo criar no Drive);
 *  3. cria a pasta privada no Drive da conta que autorizou. Com --pasta,
 *     reaproveita uma pasta criada antes pelo mesmo cliente OAuth (reconexao);
 *  4. grava GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN e
 *     DRIVE_PASTA_ID como segredos do Worker, pelo wrangler secret bulk.
 *
 * Nenhum segredo e impresso nem gravado em arquivo: vao direto do Google para
 * a entrada padrao do wrangler.
 *
 * Gravar segredo publica uma versao nova do Worker, o que interrompe leituras
 * em andamento (ver AGENTS.md). Rode fora do horario de escaneamento.
 */
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { randomBytes, createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// o wrangler precisa rodar na raiz do projeto, onde esta o wrangler.toml,
// seja qual for a pasta de onde o script foi chamado
const RAIZ = join(dirname(fileURLToPath(import.meta.url)), '..');

const ESCOPO = 'https://www.googleapis.com/auth/drive.file';
const NOME_PASTA = 'Cartões de visita (cópia do scanner)';
const ESPERA_MS = 10 * 60_000;

const args = process.argv.slice(2);
const caminho = args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--pasta');
const pastaExistente = args.includes('--pasta') ? args[args.indexOf('--pasta') + 1] : null;

function sair(mensagem) {
  console.error(`\nErro: ${mensagem}`);
  process.exit(1);
}

if (!caminho) {
  sair('informe o client_secret.json.\n  node scripts/conectar-drive.mjs caminho/do/client_secret.json [--pasta ID]');
}

let cliente;
try {
  const cfg = JSON.parse(readFileSync(caminho, 'utf8'));
  if (cfg.web) sair('este cliente OAuth é do tipo "Aplicativo da Web". Use um do tipo "App para computador".');
  cliente = cfg.installed;
} catch (e) {
  sair(`não consegui ler ${caminho}: ${e.message}`);
}
if (!cliente?.client_id || !cliente?.client_secret) sair('o arquivo não tem client_id e client_secret.');

const base64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const verificador = base64url(randomBytes(32));
const desafio = base64url(createHash('sha256').update(verificador).digest());
const estado = base64url(randomBytes(16));

/** Espera o Google redirecionar o navegador de volta com o codigo. */
function esperarCodigo() {
  return new Promise((resolve, reject) => {
    const servidor = createServer((req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname !== '/') { res.writeHead(404).end(); return; }
      const pagina = (texto) => {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><meta charset="utf-8"><p style="font:16px sans-serif;margin:40px">${texto}</p>`);
      };
      if (url.searchParams.get('state') !== estado) { pagina('Link de autorização inválido.'); return; }
      const erro = url.searchParams.get('error');
      if (erro) {
        pagina('Autorização recusada. Pode fechar esta aba.');
        servidor.close();
        reject(new Error(`o Google devolveu "${erro}"`));
        return;
      }
      pagina('Pronto. Pode fechar esta aba e voltar ao terminal.');
      servidor.close();
      resolve({ codigo: url.searchParams.get('code'), redirecionar: servidor.redirecionar });
    });
    servidor.listen(0, '127.0.0.1', () => {
      servidor.redirecionar = `http://127.0.0.1:${servidor.address().port}`;
      const link = new URL('https://accounts.google.com/o/oauth2/v2/auth');
      link.search = new URLSearchParams({
        client_id: cliente.client_id,
        redirect_uri: servidor.redirecionar,
        response_type: 'code',
        scope: ESCOPO,
        access_type: 'offline',
        prompt: 'consent',
        code_challenge: desafio,
        code_challenge_method: 'S256',
        state: estado
      }).toString();
      console.log('\nAbra este link no navegador deste computador, entre com a conta Google');
      console.log('onde a cópia deve ficar e clique em "Permitir":\n');
      console.log(link.toString());
      console.log(`\nAguardando a autorização (até ${ESPERA_MS / 60_000} minutos)...`);
    });
    setTimeout(() => { servidor.close(); reject(new Error('tempo esgotado esperando a autorização')); }, ESPERA_MS).unref();
  });
}

async function google(url, opcoes, token) {
  const resp = await fetch(url, {
    ...opcoes,
    headers: { ...(opcoes?.headers || {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(`${resp.status} ${json.error_description || json.error?.message || json.error || ''}`.trim());
  return json;
}

function gravarSegredos(segredos) {
  return new Promise((resolve, reject) => {
    // o JSON vai pela entrada padrao: nunca toca o disco nem a tela
    const filho = spawn('npx', ['wrangler', 'secret', 'bulk'], {
      cwd: RAIZ,
      stdio: ['pipe', 'inherit', 'inherit'],
      shell: process.platform === 'win32'
    });
    filho.on('error', reject);
    filho.on('close', (codigo) => (codigo === 0 ? resolve() : reject(new Error(`wrangler terminou com código ${codigo}`))));
    filho.stdin.end(JSON.stringify(segredos));
  });
}

try {
  const { codigo, redirecionar } = await esperarCodigo();

  const tokens = await google('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code: codigo,
      client_id: cliente.client_id,
      client_secret: cliente.client_secret,
      redirect_uri: redirecionar,
      grant_type: 'authorization_code',
      code_verifier: verificador
    })
  });
  if (!tokens.refresh_token) sair('o Google não devolveu refresh token. Rode de novo.');
  if (!String(tokens.scope || '').includes(ESCOPO)) sair('a autorização não incluiu acesso ao Drive. Rode de novo e marque a permissão.');
  if (tokens.refresh_token_expires_in) {
    const dias = Math.round(tokens.refresh_token_expires_in / 86_400);
    console.warn(`\nATENÇÃO: esta autorização vence em ${dias} dia(s), porque o app OAuth está em modo de teste.`);
    console.warn('Publique o app na tela de consentimento OAuth, ou a cópia para de funcionar nessa data.');
  }

  const sobre = await google('https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)', {}, tokens.access_token);
  console.log(`\nConta conectada: ${sobre.user?.emailAddress || '(sem e-mail)'}`);

  let pasta;
  if (pastaExistente) {
    pasta = await google(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(pastaExistente)}?fields=id,name,trashed,webViewLink`,
      {}, tokens.access_token
    );
    if (pasta.trashed) sair('a pasta informada está na lixeira.');
  } else {
    pasta = await google('https://www.googleapis.com/drive/v3/files?fields=id,name,webViewLink', {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=UTF-8' },
      body: JSON.stringify({
        name: NOME_PASTA,
        mimeType: 'application/vnd.google-apps.folder',
        description: 'Cópia automática das fotos dos cartões confirmados no scanner. Contém dados pessoais de terceiros: não compartilhe.'
      })
    }, tokens.access_token);
  }
  console.log(`Pasta: ${pasta.name}\n${pasta.webViewLink}`);

  console.log('\nGravando os segredos no Worker (isto publica uma versão nova)...');
  await gravarSegredos({
    GOOGLE_CLIENT_ID: cliente.client_id,
    GOOGLE_CLIENT_SECRET: cliente.client_secret,
    GOOGLE_REFRESH_TOKEN: tokens.refresh_token,
    DRIVE_PASTA_ID: pasta.id
  });

  console.log('\nPronto. O cron copia a partir do próximo minuto, cerca de 10 contatos por minuto,');
  console.log('dos mais antigos para os mais novos. Acompanhe na aba Integrações.');
} catch (e) {
  sair(e.message);
}
