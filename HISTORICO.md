# Histórico: Scanner de Cartões de Visita

Entradas mais recentes no topo. Uma entrada por dia de trabalho: o que mudou, o que foi decidido e por quê.

## 2026-12-21 (versão 1.2.0)
- Planilha consolidada no Drive: uma planilha do Google com todos os contatos, na pasta da cópia, refeita a cada 10 minutos quando algo muda. Botões na aba Integrações para abrir e para atualizar na hora.
- Decisão: Google Planilhas em vez de `.xlsx`, porque abre direto no celular. É só leitura; edições nela somem na atualização seguinte.
- Decisão: exclusão de contato gera planilha nova e manda a antiga para a lixeira, porque o histórico de versões do Google Planilhas guardaria o contato excluído para sempre.
- Testado antes de publicar, com dados fictícios: o `.xlsx` gerado à mão converte para Google Planilhas e aceita troca de conteúdo no mesmo arquivo.

## 2026-12-21 (versão 1.1.0)
- Cópia opcional no Google Drive: cada contato confirmado tem as fotos do cartão enviadas para uma pasta privada, com os dados na descrição do arquivo. Edição atualiza a cópia, exclusão manda para a lixeira do Drive. Os contatos já existentes sobem aos poucos pelo cron.
- Nova aba de acompanhamento em Integrações: copiados, aguardando, com erro e botão para tentar de novo.
- Correção: cartão cuja leitura era interrompida pela terceira vez voltava para `na_fila`, onde a varredura nunca mais o via. Agora vira `erro` e aparece na conferência.
- Correção: a chamada ao Gemini ganhou prazo de 25 s, para terminar antes do limite de 30 s do `waitUntil` e gravar o erro em vez de sumir.
- Decisão: cópia na hora da confirmação, pelo próprio Worker, em vez de cópia noturna por outro servidor, porque o dono do sistema preferiu ter o cartão no Drive assim que é aprovado.
- Decisão: escopo OAuth `drive.file`, porque um segredo vazado só alcança os arquivos que o próprio sistema criou.
- Decisão: contato excluído sai também do Drive, porque excluir a pedido do titular (LGPD) precisa valer para a cópia.

## 2026-08-27 (versão 1.0.0)
- Exportação em `.xlsx` e aprovação de cartões em lote.
- `AGENTS.md` para agentes de código.

## 2026-08-26
- Primeira versão: leitura dos cartões pelo Gemini, fila de conferência, frente e verso, API `/v1` de consulta e webhooks, tudo na Cloudflare (Workers, D1 e R2).
