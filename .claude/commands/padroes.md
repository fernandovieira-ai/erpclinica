# Padrões do Projeto ERP — DigitalRF

Ao trabalhar neste projeto, siga SEMPRE os padrões abaixo sem precisar ser lembrado.

---

## 0. Idioma: responder sempre em português do Brasil

Todas as respostas ao usuário (texto de conversa, mensagens de commit quando não especificado de outra forma, resumos, explicações) devem ser em **português do Brasil**, independentemente do idioma da pergunta. Comentários e nomes de variáveis no código seguem o idioma já usado no arquivo (geralmente português, ver convenções do projeto).

**Inclui saídas de skills/subagentes invocados** (ex: `/code-review`, `security-review`, relatórios de `ReportFindings`): mesmo que o skill gere o relatório internamente em inglês (é o padrão de vários skills embutidos), o resumo apresentado ao usuário deve ser traduzido/reescrito em português do Brasil antes de ser exibido — nunca colar o relatório em inglês diretamente na resposta.

---

## 1. Encoding do banco de dados: LATIN1

O banco PostgreSQL do cliente usa encoding **LATIN1**. Qualquer string enviada via query SQL deve conter apenas caracteres LATIN1.

**Proibido em strings de query SQL:**
- Travessão `—` (U+2014) → use `-`
- Aspas curvas `"` `"` `'` `'` → use `"` e `'`
- Qualquer caractere fora do intervalo Latin-1 (U+0000–U+00FF)

**Correto:**
```typescript
`Recebimento - ${n} consulta(s)`   // hífen simples
`PIX recebido - consulta`
```

**Errado:**
```typescript
`Recebimento — ${n} consulta(s)`   // travessão quebra em LATIN1
```

---

## 2. Campos de texto: salvar em MAIÚSCULO

Em toda API Route de POST/PATCH que grave em `tab_pessoa` ou qualquer tabela com dados cadastrais, converter campos de texto para maiúsculo usando:

```typescript
const up = (v: string | null | undefined) => v ? v.toUpperCase() : null
```

**NÃO converter para maiúsculo:**
- `email`, `email_nfe`
- `telefone`, `celular`, `whatsapp`
- `chave_pix` (pode ser e-mail como chave)
- Campos numéricos: `cpf_cnpj`, `cep`, valores monetários, `banco_agencia`, `banco_conta`

**CONVERTER para maiúsculo (exemplos):**
- `nome`, `nome_fantasia`, `rg_ie`, `im`
- `logradouro`, `numero`, `complemento`, `bairro`, `cidade`, `uf`
- `banco_nome`, `banco_tipo`, `obs`, `descricao`

Na listagem (JSX), aplicar `.toUpperCase()` para dados legados que possam estar sem maiúsculo.

---

## 3. Módulo Clínica — movimentos financeiros

### origem_modulo

Movimentos gerados pelo módulo clínica usam **`origem_modulo = 'CLI'`**:

```typescript
// CORRETO
'CLI', payload.agendamento_id   // origem_modulo, origem_id
```

Nunca usar `'REC'` — essa origem dispara a trigger `fn_processar_recebimento_movimento` que causa duplicação.

### Agrupamento de movimentos

Quando houver múltiplos agendamentos sendo recebidos juntos (lista de espera, check-in com N consultas), gerar **um único movimento financeiro** com o total agregado:

- 1 `tab_titulo_receber` (se parcelado ou crédito) — valor total
- 1 `tab_movimento_caixa` **ou** `tab_movimento_banco` — valor total
- N `tab_recebimento_consulta` (um por agendamento) — valores proporcionais, todos apontando para o mesmo movimento/título

**Nunca** fazer loop enviando N chamadas separadas para a API — isso gera N movimentos distintos e quebra a conciliação bancária.

### Valor por condição de pagamento

O valor do atendimento vem de `tab_agendamento_tipo_categoria` pela categoria do paciente:
- Condição **à vista** (`tipo = 'V'`): usar coluna `valor`
- Condição **a prazo** (`tipo = 'P'`): usar coluna `valor_prazo`
- Fallback: se não houver categoria vinculada, usar `tab_agendamento_tipo.valor`

A query de agendamentos já retorna ambos como `tipo_valor` e `tipo_valor_prazo`.

### Fluxo completo de recebimento (rota POST /api/clinica/recebimentos)

A regra central é determinada por `tab_condicao_pagamento.tipo_pagamento`:

| tipo_pagamento | título a receber | parcelas | movimento caixa/banco |
|----------------|-----------------|----------|-----------------------|
| `'a_prazo'` | SIM — status `'A'` (Aberto) | SIM — N parcelas via `criarParcelasAPrazo()` | **NÃO** |
| `'dinheiro'` / `'debito'` / `'credito'` | NÃO | NÃO | SIM — `tab_movimento_caixa` |
| `'pix'` | NÃO | NÃO | SIM — `tab_movimento_banco` (usa `conta_banco_pix_id`) |

**Regra:** A Prazo = dinheiro ainda não recebido (título fica em aberto). Caixa/banco = dinheiro recebido no ato.

**`status_recebimento` em `tab_recebimento_consulta` é sempre `'PAGO'`** — independente de ser A Prazo ou à vista.

```
BEGIN
  1. Verificar agendamentos existem (empresa_id)
  2. Buscar condição de pagamento (tipo_pagamento, conta_banco_pix_id, num_parcelas, intervalo_dias, entrada_pct)
  3. SE tipo_pagamento = 'a_prazo':
       - INSERT tab_titulo_receber (status='A', data_liquidacao=null, valor_liquidado=0)
       - Chamar criarParcelasAPrazo() → N rows em tab_titulo_receber_parcela
       - SEM movimento
     SENÃO (dinheiro/debito/credito/pix):
       - pix → INSERT tab_movimento_banco (titulo_receber_id=null)
       - outros → INSERT tab_movimento_caixa (titulo_receber_id=null)
       - SEM título
  4. Para cada agendamento → INSERT tab_recebimento_consulta
       (titulo_receber_id, movimento_caixa_id, ou movimento_banco_id conforme o caso)
       status_recebimento = 'PAGO' SEMPRE
  5. UPDATE tab_agendamento SET status='ATENDIDO' WHERE id = ANY(ids)
COMMIT
```

### Parcelas (A Prazo)

```typescript
function criarParcelasAPrazo(titulo_id, dataBase, totalGeral, numParcelas, intervaloDias, entradaPct)
```
- **Com entrada** (`entradaPct > 0`): parcela 1 = entrada na `dataBase`; demais em `dataBase + i * intervaloDias`
- **Sem entrada**: parcelas iguais em `dataBase + i * intervaloDias` (começa em i=1)
- Última parcela ajusta centavos (arredondamento): `totalGeral - acumulado`
- Helper `addDias(dateStr, dias)` usa UTC para evitar DST: `new Date(Date.UTC(y, m-1, d))`

### Estorno (DELETE /api/clinica/recebimentos/[id])

Agrupa por lote antes de deletar — a chave de lote varia:
- Caixa: `movimento_caixa_id`
- Banco: `movimento_banco_id`
- A Prazo: `titulo_receber_id` (sem movimento)

Sequência obrigatória dentro da transação:
```
1. DELETE tab_recebimento_consulta WHERE id = ANY(todosIds)
2. UPDATE tab_titulo_receber SET movimento_* = NULL (se tituloId)
3. DELETE tab_movimento_caixa (se movCaixaId)
4. DELETE tab_movimento_banco (se movBancoId)
5. DELETE tab_titulo_receber_parcela WHERE titulo_id = tituloId   ← OBRIGATÓRIO antes do título
6. DELETE tab_titulo_receber WHERE id = tituloId
```

`tab_titulo_receber_parcela.titulo_id` tem FK **sem CASCADE** — deletar o título antes das parcelas causa constraint violation.

### Frontend — agrupamento de estorno (recebimentos/page.tsx)

`AgendamentoListItem` inclui `titulo_receber_id` (retornado pela query de agendamentos).

Chave de lote no Map:
```typescript
ag.movimento_caixa_id  ? `caixa-${ag.movimento_caixa_id}`
: ag.movimento_banco_id ? `banco-${ag.movimento_banco_id}`
: ag.titulo_receber_id  ? `titulo-${ag.titulo_receber_id}`   // A Prazo
: `rec-${ag.recebimento_id}`
```

### Agendamento pago não pode ser editado direto (AgendamentoModal.tsx)

Regra de negócio (2026-07-21): se `agendamento.status_recebimento === 'PAGO'`, o modal de edição de agendamento (`components/clinica/AgendamentoModal.tsx`) abre em modo somente leitura — não é permitido reagendar horário, trocar profissional/paciente/tipo/status/categoria nem excluir enquanto o pagamento estiver ativo. Para editar, o usuário precisa estornar o pagamento primeiro (o que também desfaz `status`, movimento e título — ver seção "Estorno" acima).

- `jaFoiPago = isEdit && agendamento?.status_recebimento === 'PAGO'` — computado no topo do componente.
- Banner verde logo abaixo do header mostrando "Pagamento já realizado — R$ X" quando `jaFoiPago`.
- Todos os campos do formulário ficam dentro de um único `<fieldset disabled={jaFoiPago} style={{ display: 'contents' }}>` envolvendo o corpo do modal — trava paciente/profissional/data/horários/tipo/status/categoria/observação de uma vez só (atributo HTML nativo de `fieldset`, cascade automático pros `<input>/<select>/<textarea>/<button>` descendentes; `display: 'contents'` evita que o fieldset quebre o layout flex do container pai).
- Footer troca "Excluir" + "Salvar alterações" por um único botão "Estornar pagamento" (chama `DELETE /api/clinica/recebimentos/[recebimento_id]` com `motivo_estorno` via `window.prompt`, mesmo endpoint da tela de Recebimentos). Sucesso → `onSaved()` + `onClose()`; reabrir o mesmo agendamento depois já vem editável normalmente (status_recebimento volta a `null`).

### Listagem Títulos a Receber (GET /api/financeiro/titulos-receber)

JOIN com `tab_titulo_receber_parcela parc ON parc.titulo_id = t.id`:
- Título **sem** parcelas → 1 linha (valores do próprio título)
- Título **com** parcelas → N linhas, uma por parcela (vencimento, valor e status da parcela)
- `numero_titulo` das parcelas: `t.numero_titulo || '/' || parc.numero_parcela`
- Filtros de status/data usam `COALESCE(parc.campo, t.campo)`
- SELECT também expõe `parc.id AS parcela_id` e `parc.numero_parcela` — usados pelo frontend para distinguir linha-de-parcela de linha-de-título-sem-parcela

### Baixa/Estorno por parcela (PATCH /api/financeiro/titulos-receber/[id]/parcelas/[parcela_id])

**Problema que essa rota resolve:** dar baixa em um título A Prazo parcelado deve baixar UMA parcela por vez, não o valor total do título. Só fechar (`status='L'`) o título quando TODAS as parcelas estiverem liquidadas.

Body: `{ action: 'baixa', data_baixa?: string }` ou `{ action: 'estorno' }`.

```
baixa:
  1. UPDATE tab_titulo_receber_parcela SET status='L' WHERE id=parcela_id
  2. Conta parcelas com status='A' restantes no título
  3. SE zero restantes:
       UPDATE tab_titulo_receber SET status='L', data_liquidacao=dataBaixa,
              valor_liquidado = SOMA(valor+valor_juros de TODAS as parcelas)
       — destino_liquidacao fica NULL de propósito: a trigger fn_trigger_liquidar_titulo_receber
         só cria movimento_caixa/banco se destino_liquidacao estiver setado, e aqui NÃO queremos
         criar movimento (parcela A Prazo nunca gera movimento, ver seção "Fluxo de recebimento")
     SENÃO:
       UPDATE tab_titulo_receber SET valor_liquidado = SOMA(valor+valor_juros das parcelas 'L')
       — status do título permanece 'A'

estorno:
  1. Guarda IDs das outras parcelas com status='L' (exceto a que está sendo estornada)
     — necessário porque a trigger de estorno do título reabre TODAS as parcelas
  2. UPDATE tab_titulo_receber_parcela SET status='A' WHERE id=parcela_id
  3. SE título.status='L':
       UPDATE tab_titulo_receber SET status='A', data_liquidacao=NULL, valor_liquidado=0,
              destino_liquidacao=NULL, conta_banco_liq_id=NULL
       — dispara fn_trigger_estorno_titulo_receber (exclui movimento se houver, reabre TODAS as parcelas)
  4. Re-liquida (status='L') as parcelas guardadas no passo 1 — desfaz o reabrir-tudo da trigger
  5. Recalcula valor_liquidado do título a partir das parcelas 'L' remanescentes
```

**Frontend (`app/(erp)/financeiro/contas-receber/page.tsx`):** coluna "Ações" com botão "Baixar" (status='A') ou "Estornar" (status='L'), visível só quando a linha tem `parcela_id`. `e.stopPropagation()` obrigatório no `<td>`/botão para não disparar o `onClick` de navegação da `<tr>`.

**`TituloReceberFormPage.tsx`:** os botões "Receber"/"Estornar" em nível de título (que operam no título inteiro) só aparecem quando `temParcelas=false` — evita bypassar a lógica por parcela e reintroduzir o bug de baixar o valor total. A página `[id]/page.tsx` calcula `temParcelas` via `COUNT(*) FROM tab_titulo_receber_parcela WHERE titulo_id=$1` e passa como prop.

---

## 4. Status dos agendamentos

| Status | Significado |
|--------|-------------|
| `AGENDADO` | Marcado, não confirmado |
| `CONFIRMADO` | Confirmação recebida |
| `AGUARDANDO` | Check-in feito, aguardando atendimento |
| `ATENDIDO` | Consulta realizada (após recebimento) |
| `FALTOU` | Não compareceu |
| `CANCELADO` | Cancelado |

---

## 5. Migrations SQL

Novos arquivos de migration ficam em `novos/` com prefixo numérico sequencial:
```
novos/21_fix_trigger_recebimento.sql
novos/22_proxima_alteracao.sql
```

Todo migration deve começar com:
```sql
SET client_encoding = 'LATIN1';
```

---

## 6. Triggers ativas (não duplicar)

| Trigger | Tabela | Dispara quando | Faz |
|---------|--------|----------------|-----|
| `trg_cli_caixa_status` | `tab_movimento_caixa` | INSERT com `origem_modulo='CLI'` | Atualiza agendamento para ATENDIDO |
| `trg_cli_banco_status` | `tab_movimento_banco` | INSERT com `origem_modulo='CLI'` | Atualiza agendamento para ATENDIDO |
| `trg_movimento_caixa_recebimento` | ~~removida~~ | ~~`origem_modulo='REC'`~~ | ~~criava recebimento (causava bugs)~~ |

**Para A Prazo não há movimento**, então nenhuma trigger de movimento dispara. O fluxo é 100% gerenciado pelo código da rota POST.

## 7. Migrations obrigatórias para o módulo clínica

| Arquivo | O que faz | Obrigatório para |
|---------|-----------|-----------------|
| `21_fix_trigger_recebimento.sql` | Remove trigger antiga `fn_processar_recebimento_movimento`, cria `fn_guardar_status_agendamento_cli` | Evitar duplicação de recebimento |
| `23_add_aprazo_tipo_pagamento.sql` | Adiciona `'a_prazo'` ao CHECK de `tab_condicao_pagamento.tipo_pagamento` | A Prazo funcionar (sem isso: constraint violation) |

Todo migration começa com `SET client_encoding = 'LATIN1';`

---

## 8. Migrations criando tabela nova: SEMPRE fazer GRANT para a role do tenant

**Armadilha real que já aconteceu em produção:** toda migration roda com o usuário admin (`user_dba`), que é o *owner* de qualquer tabela que cria. Owner nunca é bloqueado por permissão, então testar localmente com `user_dba` **nunca revela** um problema de GRANT — o bug só aparece em produção, onde a aplicação conecta com uma role de aplicação de baixo privilégio (mesmo nome do database, ex: role `hiitcor` para o database `hiitcor`).

Se a migration cria uma tabela nova (`CREATE TABLE`) e não concede acesso a essa role, a API quebra em produção com **500 sem corpo de erro** (Next.js esconde a exceção em produção) mesmo a tabela existindo, com colunas certas, e a mesma query funcionando perfeitamente via `user_dba`. Só aparece checando `information_schema.role_table_grants` — outras tabelas antigas têm grant, a nova não.

**Toda migration que faz `CREATE TABLE` deve terminar com um GRANT dinâmico** (a role de app tem o mesmo nome do database). Se a tabela tem coluna `SERIAL`, o GRANT na sequence é obrigatório também (sem ele o INSERT quebra em produção na hora do `nextval`, mesmo com GRANT certo na tabela):

```sql
DO $$
DECLARE
  app_role text := current_database();
BEGIN
  EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON nome_da_tabela_nova TO %I', app_role);
  EXECUTE format('GRANT USAGE, SELECT ON SEQUENCE nome_da_tabela_nova_id_seq TO %I', app_role);
END $$;
```

`ALTER TABLE ... ADD COLUMN` em tabela já existente **não precisa disso** — os grants de tabela já cobrem colunas novas automaticamente.

**Reincidência real (2026-12-08):** a migration `87_dre_agrupamento_categoria.sql` foi criada e commitada **sem** esse GRANT, mesmo com essa seção já documentada — só foi notado horas depois, com erro em produção (`permission denied for table tab_dre_agrupamento_categoria`) nos logs do Railway. Corrigido com GRANT aplicado direto no banco `hiitcor` + GRANT adicionado na migration. **Antes de considerar qualquer migration com `CREATE TABLE` pronta, releia o arquivo e confirme visualmente que o bloco `DO $$ ... GRANT ...` está no final** — não basta "saber" da regra, ela já foi esquecida na prática mesmo estando documentada.

## 9. Prontuário clínico + integração Voa (referência rápida)

- **`tab_prontuario`**: 1:1 com `tab_agendamento` (`UNIQUE(agendamento_id)`), upsert via `ON CONFLICT (agendamento_id) DO UPDATE` em `POST /api/clinica/prontuarios`. Campos clínicos (queixas, HDA, antecedentes, exame físico, diagnóstico, medicação etc.) **não** passam pela regra de maiúsculo da seção 2 — é texto narrativo do profissional, preserva o case original. Tem `peso` (NUMERIC 5,2) e `imc` (NUMERIC 4,2) além dos campos de texto.
  - **Armadilha já corrigida (2026-07-28):** os campos de texto livre do prontuário vêm de textarea sem restrição de caracteres, mas o banco é LATIN1 (§1) — travessão, aspas curvas, reticências ou emoji colados (Word, celular) quebravam o INSERT com **500 sem corpo de erro**. Corrigido em `lib/validators/prontuario.schema.ts`: a função `paraLatin1()` normaliza os equivalentes tipográficos comuns (`—`→`-`, aspas curvas→retas, `…`→`...`) e descarta qualquer caractere fora do intervalo Latin-1 antes de gravar. Aplica-se a todos os campos de texto do schema, inclusive `pressao`.
- **Consultas do paciente**: `GET /api/clinica/agendamentos?paciente_id=X&status=ATENDIDO`. UI em `components/clinica/HistoricoClinico.tsx` — timeline expansível dentro da aba "Consultas" do cadastro de pessoas.
  - `carregar()` busca cada endpoint (agendamentos, prontuários, receitas, receitas-sistema, anexos, atestados) **independentemente** — uma falha isolada em um deles (ex: 500 de permissão numa tabela nova, ver §8) não pode zerar o resto do histórico que carregou normalmente (já aconteceu: anexos derrubava tudo). Ver helper `buscar()` no topo de `carregar()`.
- **Anexos de exame** (`tab_prontuario_anexo`, 1 agendamento → N anexos): arquivo vai pro volume Railway via `lib/storage.ts` (ver §18), metadado no banco. Rotas `app/api/clinica/prontuarios/anexos/(route.ts|[id]/route.ts)`. Botão "Anexar exame" em `HistoricoClinico.tsx` salva no nosso banco **e**, se a Voa estiver com sessão `ready` naquela consulta, também chama `voaRef.current.uploadFiles([file])` (exposto por `VoaPluginView` via `forwardRef`/`useImperativeHandle`) — mesmo arquivo nos dois lugares, numa ação só.
  - `tab_prontuario_anexo` foi criada (migration 47) **sem** o GRANT retroativo pra role do tenant — corrigido depois na mesma migration. Se algum dia aparecer 500 mudo nas rotas de anexo, checar `information_schema.role_table_grants` primeiro (armadilha clássica da §8).

### Integração Voa (assistente de gravação/IA) — `components/clinica/VoaPluginView.tsx`

Config em `tab_empresa.voa_auth_token` + `voa_ambiente` (`desenvolvimento`/`producao`), aba "Integração" do cadastro de empresa — nunca fixar token em env var.

- `POST /api/voa/token` gera o token: em `desenvolvimento` devolve o Auth Token bruto; em `producao` tentaria trocar por Bearer Token via `/integration/identify/`, mas essa troca **não passou na validação** nos testes (401) — confirmar com `integration@voahealth.com` antes de produção de verdade.
- `VoaPlugin` (script `plugin.js`) é uma **classe**: sempre `VoaPlugin.instance.init(...)`/`.mount(...)`, nunca `VoaPlugin.init(...)` direto.
- Callbacks passados pro `VoaPluginView` (`onDadosExtraidos`, `onFechar`, etc.) vão sempre num `useRef` interno, nunca direto na dependency array do `useEffect` de mount — senão o widget remonta a cada re-render do pai (cada tecla digitada no form).

**Opções do `mount()` — armadilhas já resolvidas, não regredir:**
- `enableFillEhr: true` **é obrigatório**. Com `false`, o botão "Preencher prontuário" cai num fluxo de "clique para colar" baseado em `clipboard.read()` que dá `NotAllowedError` (permissão do navegador). Com `true`, ele dispara mensagem (`ehr.fill` + `structured_output`) — sem erro.
- `allowChangeConsultationType: false` — trava a modalidade em `consultationType` fixo (clínica é só presencial); sem isso a Voa mostra uma tela extra "Modalidade do atendimento" antes de gravar.
- `enableFileUpload: true` — habilita upload de exame **dentro da própria UI da Voa** (vai pro pipeline dela, não pro nosso banco; ver "Anexos" acima pra isso ficar nos dois lugares).
- `clinicalType` — **não documentado pro SDK** (só documentado pra instalação via iframe alternativa, que não usamos). Setamos mesmo assim porque testes empíricos não quebraram nada. Valor vem de `tab_agendamento_tipo.voa_clinical_type` (configurável na tela Tipo de Atendimento — dropdown com os 26 modelos da página "Modelos" da doc da Voa), fallback pro código é `'anamnesisCardiology'` se o tipo não tiver nada configurado. **Nunca hardcodear um valor fixo aqui de novo** — é por isso que existe a coluna.

**Mensagens (`addMessageListener`) — formato real, não o que a doc "óbvia" sugere:**
- `voa.plugin.ehr.structured_output`: `eventData` é `{ output: {...}, from_cache: boolean }` — os campos clínicos ficam **dentro de `output`**, não soltos em `eventData` direto. **Bug já cometido uma vez** (`Object.entries(eventData)` em vez de `Object.entries(eventData.output)`) — o preenchimento automático via IA ficou semanas sem funcionar silenciosamente (nenhum erro, só nunca populava nada) até essa doc oficial ser revisada. Ao mexer nesse handler, sempre confirmar contra a doc "Comunicação com a página" da Voa, não assumir o shape.
- `voa.plugin.ehr.fill`: `eventData.document` (markdown do documento inteiro) + `eventData.template`. Documentado.
- `voa.plugin.ehr.document.copied` (botão "Copiar todo o documento"): a doc oficial não define `eventData` nenhum pra esse evento, mas **na prática** ele chega com o texto do documento *direto* em `eventData` (string crua, não objeto) — confirmado no console. Tratamento em `extrairTextoDocumento()` cobre os dois formatos (string direta e objeto com chave `document`/`content`/etc) e loga um aviso se não reconhecer, pra pegar rápido se a Voa mudar o formato de novo.
- `voa.plugin.ehr.document.created`: só `{id, created_at}` — **nunca** traz o texto do documento, não tentar extrair texto daí.
- `voa.plugin.ehr.created`: dispara uma vez, `eventData.id` é o **uuid da Voa** pro atendimento — salvo em `tab_agendamento.voa_atendimento_id`/`voa_atendimento_tipo` via `POST /api/voa/atendimento`, só rastreabilidade/auditoria (não crítico, falha é silenciosa).
- `voa.plugin.closed`: chama o mesmo callback de fechar do usuário (`onFechar`) — evita o botão continuar oferecendo "Retomar Voa" pra uma sessão que a própria Voa já encerrou do lado dela.
- `voa.plugin.file.upload.success`/`.error`: só feedback via toast (nome do arquivo, ou `eventData.error.message`).

**Schema (`structuredOutputSchema`) usa campos especiais da Voa em vez de `type:'string'` genérico:**
- Diagnóstico: `{ type:'array', items: { $ref: '#/$defs/CID' } }` → volta `[{code, description}]`, formatado em texto "CODE — descrição" (`formatarDiagnosticosCID`).
- Peso/IMC: `{ $ref: '#/$defs/AnthropometricData' }` → volta `{weight, height, imc}` (kg/cm), `formatarDadosAntropometricos` usa `weight`→`peso` e `imc`→`imc` (altura ainda sem campo no prontuário).

**Ciclo de vida da sessão — evita misturar dados entre consultas/pacientes:**
- Só uma instância montada por vez (`voaMontadoId` no `HistoricoClinico.tsx`, um valor só, nunca por-agendamento).
- Trocar de consulta enquanto a Voa está `ready` (gravando) numa outra: `iniciarEdicao()` força desmonte da sessão anterior — se `voaGravando` (status espelhado do filho via `onStatusChange`), pede confirmação antes (perder gravação sem copiar o documento).
- Fechar (botão "Fechar" no painel ou "Encerrar gravação") também confirma se `status==='ready'` — só não confirma quando é a própria Voa quem encerrou (`voa.plugin.closed`, sem gesto do usuário, não tem porque perguntar).

## 10. `novos/` nunca entra no build do Next

`tsconfig.json` tem `"exclude": ["node_modules", "novos"]`. A pasta `novos/` é só rascunho/referência (migrations `.sql`, scaffolds de integrações futuras tipo Memed) — nunca importada pelo app real. Sem esse exclude, qualquer `.tsx` incompleto lá dentro (import quebrado, código de exemplo) quebra o `next build` de produção mesmo sem nunca ter sido usado.

---

## 12. Cartão de crédito — parcelamento e MDR por faixa de parcelas

- `tab_condicao_pagamento.num_parcelas`: quando `tipo_pagamento='credito'`, o campo deixa de ser "parcelas fixas" e passa a ser o **máximo de parcelas** que o operador pode escolher no recebimento (1x até esse limite). As rotas `condicoes-pagamento` (POST/PATCH) tratam isso com `isCredito = tipo_pagamento === 'credito'` **antes** de aplicar a regra antiga `tipo==='V' → força num_parcelas=1` — não deixar essa regra antiga voltar a pisar em condição de crédito.
- `num_parcelas` tem `.max(360)` no zod (`lib/validators/condicao-pagamento.schema.ts`) porque esse valor alimenta `Array.from({length: num_parcelas})` no dropdown de parcelas do `RecebimentoModal` — sem limite, um valor absurdo trava o navegador.
- `tab_taxa_cartao` **não tem mais vigência por data** (decisão de negócio, migration 44): existe **uma taxa por `condicao_pagamento_id` + faixa de parcelas** (`parcelas_de`/`parcelas_ate`, índice único `uq_taxa_cartao_condicao_parcelas`). Salvar = upsert (`ON CONFLICT ... DO UPDATE`), nunca cria histórico/nova linha. `fn_taxa_cartao_vigente(condicao_pagamento_id, qtd_parcelas)` acha a faixa que contém `qtd_parcelas` (faixa mais estreita primeiro).
- `RecebimentoModal.tsx`: o operador só escolhe quantas parcelas usar quando `tipo_pagamento==='credito' && num_parcelas > 1` (`isCreditoParcelavel`). Débito é sempre 1x. O servidor clampa (`Math.min/Math.max`) e a trigger `fn_trg_venda_cartao_auto` valida de novo no banco (`RAISE EXCEPTION` se fora do intervalo permitido) — são duas camadas de defesa, não remover nenhuma das duas.
- `POST` e `PATCH` de `/api/financeiro/cartao/taxas` **precisam** confirmar que o `condicao_pagamento_id` recebido pertence à `empresa_id_ativa` antes de gravar (já existia no POST; o PATCH ganhou essa checagem em 2026-07 — sem ela dá pra reapontar uma taxa pra condição de outra empresa).
- Migrations `novos/43_taxa_cartao_por_parcela.sql` e `novos/44_taxa_cartao_sem_vigencia.sql` já aplicadas no banco remoto compartilhado (`hiitcor`).
- **`parcelas_de`/`parcelas_ate` de `tab_taxa_cartao` NÃO é regra de limite de parcelamento** — é só a faixa que decide qual MDR (%) aplicar pra aquele número de parcelas (`fn_taxa_cartao_vigente`). Quem limita quantas parcelas o operador pode escolher é exclusivamente `tab_condicao_pagamento.num_parcelas`. Se `num_parcelas` (máximo) ficar maior que o `parcelas_ate` cadastrado em `tab_taxa_cartao`, a venda quebra com `Nenhuma taxa cadastrada pra condicao X (Y parcelas)` — ao investigar "aceita mais parcelas do que devia", checar sempre `num_parcelas` primeiro, não a faixa de taxa.
- **Armadilha de UX em `CondicaoPagamentoFormPage.tsx`**: a tela tem dois botões de salvar independentes lado a lado — **"Salvar"** (toolbar do topo) grava `num_parcelas` em `tab_condicao_pagamento`; **"Atualizar Taxa"** (dentro de `TaxaCartaoInline`, fieldset MDR) grava só `parcelas_de/parcelas_ate/percentual_mdr` em `tab_taxa_cartao` — tabela diferente. É fácil o usuário digitar um novo valor em "Parcelas Máximas", clicar só em "Atualizar Taxa" (por estar mais perto/mais recente na tela) e sair achando que salvou, enquanto `num_parcelas` continua com o valor antigo no banco. Sintoma real já visto em produção: tela mostrando "Parcelas Máximas: 1" mas `tab_condicao_pagamento.num_parcelas` ainda em 6 — sistema aceitando até 6x. Ao depurar "condição configurada pra X mas aceitando Y", sempre confirmar o valor **direto no banco**, não confiar no que a tela exibe (pode ser estado não persistido).

## 13. Ciclo de vida da venda no cartão (Fatura de Cartão)

`tab_venda_cartao` nasce automaticamente (nunca via formulário manual) sempre que um recebimento usa condição débito/crédito — trigger `fn_trg_venda_cartao_auto` (BEFORE INSERT) deriva adquirente/bandeira/modalidade/MDR aplicado, e `fn_trg_venda_cartao_parcelas` (AFTER INSERT) gera as linhas de `tab_venda_cartao_parcela`.

Status da parcela: `PENDENTE → FATURADA → CONCILIADA`

| Transição | Onde acontece | O que faz |
|---|---|---|
| `PENDENTE → FATURADA` | Tela **Faturas de Cartão** → "Gerar Faturas" (`GET/POST /api/financeiro/cartao/faturas/gerar`) | GET só lista parcelas com `data_prevista <= hoje`. `fn_gerar_faturas_cartao_selecao` agrupa (soma) a seleção em `tab_fatura_cartao` (status `ABERTA`) **só por adquirente** — sem conta bancária e ignorando `data_prevista` individual de cada parcela (migração `novos/77_fatura_cartao_por_adquirente.sql`) |
| `FATURADA → CONCILIADA` | `POST /api/financeiro/cartao/faturas/[id]/confirmar` | `fn_confirmar_fatura_cartao(fatura_id, conta_banco_id, valor_desconto, valor_acrescimo, data_confirmacao, created_by)` grava a conta bancária escolhida pelo usuário **na hora da baixa** (a fatura fica "aberta" sem conta até então), calcula `valor_cobrado = valor_previsto - desconto + acréscimo` (padrão Original/Desconto/Acréscimo → Líquido de `TituloReceberFormPage`, ao invés de valor livre digitado) e cria `tab_movimento_banco` (`origem_modulo='CARTAO'`) na conta escolhida — só aqui o dinheiro vira saldo bancário de verdade. A função valida que `conta_banco_id` pertence à mesma `empresa_id` da fatura antes de gravar (evita baixar fatura de uma empresa na conta de outra) |
| Estorno | `POST /api/financeiro/cartao/faturas/[id]/estornar` | `fn_estornar_fatura_cartao` desfaz (bloqueia se já conciliado com extrato OFX); ao estornar uma confirmação, `conta_banco_id` volta pra `NULL` na fatura |

**Por que por adquirente, ignorando conta e data_prevista (pedido do cliente, 2026-10-28):** antes o agrupamento era por conta+adquirente+data_prevista — como cada parcela tem sua própria `data_prevista` (dias diferentes), isso virava quase 1 fatura por título, quebrando a análise/ajuste manual antes de faturar. Agora: 1 fatura ABERTA por adquirente por vez (índice único parcial `idx_fatura_cartao_aberta_adquirente` em `(empresa_id, adquirente) WHERE status='ABERTA'`), que vai *somando* tudo que for selecionado nas sucessivas gerações até ser confirmada; a conta bancária deixou de ser critério de agrupamento e de coluna obrigatória na geração — só é escolhida (e gravada) no momento da confirmação/baixa, quando o usuário sabe em qual conta o adquirente efetivamente depositou. `tab_fatura_cartao.conta_banco_id` é `NULL` enquanto `ABERTA`.

`tab_venda_cartao.status` só tem `PENDENTE|CANCELADO` — o progresso real está nas parcelas. `status_parcelas` (calculado dinamicamente na API de listagem `GET /api/financeiro/cartao/vendas`) resume: `CONCILIADA / FATURADA / PARCIAL / PENDENTE / CANCELADO`.

**Parcela "esquecida"**: se `data_prevista` passa e a parcela continua `PENDENTE` (ninguém gerou fatura pra ela), ela some silenciosamente da projeção de 30 dias do fluxo de caixa (que só olha pra frente) — não é bug, é o filtro de data descrito na seção 14. O alerta "Cartão em Atraso" cobre exatamente esse caso.

## 14. Fluxo de caixa gerencial — regras da projeção e do KPI de cartão

`app/api/gerencial/fluxo-caixa/route.ts`:
- **Projeção "Próximos 30 dias"** é estritamente prospectiva (`data_vencimento`/`data_prevista BETWEEN CURRENT_DATE AND CURRENT_DATE + 30 dias`) nos três blocos do UNION (`tab_titulo_receber`, `tab_titulo_pagar`, `tab_venda_cartao_parcela`). Datas no passado (vencidas/atrasadas) ficam de fora da projeção **por design** — não confundir com bug ao investigar "por que esse valor não aparece".
- KPI `aReceberCartao` soma parcelas `PENDENTE`/`FATURADA` de vendas `PENDENTE`, **sem** filtro de data (inclui atrasadas, mas sem separar).
- KPI `aReceberCartaoAtrasado`/`nCartaoAtrasado` (adicionado 2026-07-17): subconjunto `status='PENDENTE' AND data_prevista < CURRENT_DATE` — repasse que a operadora deveria ter feito e que **nem foi agrupado em fatura ainda**. Parcela `FATURADA` com data passada não conta como atrasada (é estágio normal, só aguardando o usuário confirmar a fatura).
- Banner de alerta na tela (`app/(erp)/gerencial/fluxo-caixa/page.tsx`) segue o mesmo padrão visual pros dois casos: títulos vencidos (`vw_titulos_receber_abertos`/`vw_titulos_pagar_abertos`, coluna `vencido`) e cartão em atraso (link pra `/financeiro/cartao-faturas`).

## 15. Padrão visual `.form-fieldset` — armadilha da borda esticada

Toda tela de cadastro usa `<fieldset className="form-fieldset"><legend><Icon size={12}/> Título</legend><div className="form-fieldset-body">...</div></fieldset>` (classe global definida em `app/globals.css`) pra dar borda+cor de fundo em cada seção de campos.

**Armadilha (aconteceu várias vezes nesta sessão):** quando a tela tem duas colunas lado a lado (`display:flex`) e só uma vira fieldset, o `flex:1` **não pode ir direto no `<fieldset>`** — isso faz a borda esticar pra preencher toda a altura do container irmão ("borda gigante"). Estrutura correta:

```tsx
<div style={{ flex: 1, minWidth: 0 }}>
  <fieldset className="form-fieldset">
    <legend><Icon size={12} /> Dados Gerais</legend>
    <div className="form-fieldset-body">
      {/* campos */}
    </div>
  </fieldset>
</div>
```

`flex:1` fica na `div` externa; o fieldset em si não recebe flex/altura — ele fica com altura de conteúdo (auto), igual à coluna vizinha.

**Ao migrar uma tela pra esse padrão, revisar TODAS as colunas/abas, não só a mais óbvia** — em pelo menos 6 telas (`CentroCustoFormPage`, `TipoDespesaFormPage`, `TipoReceitaFormPage`, `PlanoContasFormPage`, `TipoAtendimentoFormPage` incluindo a aba "Valores p/ Categoria", `DespesaFormPage`/`ReceitaFormPage` nas abas Parcelas/Rateio, `VendaCartaoFormPage`) uma passada anterior só tinha convertido a coluna/aba secundária, deixando a coluna/aba principal (a com os campos de fato) sem borda.

## 16. Deploy: commitar features multi-arquivo por completo, não aos pedaços

Já aconteceu de commitar uma rota de API que dependia de um schema (`lib/validators/*.schema.ts`) sem commitar o schema junto — `tsc --noEmit` local não acusa (o working tree tem os dois arquivos), mas o build do Railway/CI só vê o que foi de fato commitado e pushado, e quebra com erro de tipo confuso (parece um erro no arquivo certo, mas a causa é um arquivo-irmão que ficou de fora). Ao commitar uma feature que toca `schema.ts` + `route.ts` + `types.ts` + componente, sempre conferir com `git status`/`git diff --stat` se todos os arquivos interdependentes foram staged juntos antes de fazer push — separar por assunto (seção de commits) não pode virar separar arquivos que dependem uns dos outros.

---

## 17. PENDÊNCIA — login em produção 500 (PG_USER sem acesso a `saas_control`)

> **AJUSTAR QUANDO SOLICITADO.** Buscar por "PENDÊNCIA" neste arquivo para achar rápido.

Diagnosticado em 2026-07-10 (Railway, `erpclinica-production-5963`). POST `/api/auth/login` dava 500 sem log.

**Causa raiz confirmada por teste direto de conexão:** em produção, `PG_USER`/`PG_PASSWORD` estão configurados com credenciais **do tenant** (`hiitcor`), que só têm `pg_hba.conf` liberado para o database `hiitcor`. `dbControl` ([lib/db/index.ts:29](lib/db/index.ts#L29)) conecta sempre no database `saas_control` (compartilhado, tem `tab_instancia`) — com a role `hiitcor` isso falha com `no pg_hba.conf entry for host ..., user "hiitcor", database "saas_control"`. Local funciona porque `.env.local` usa `PG_USER=user_dba` (admin, acesso a tudo).

**Ação pendente:** trocar `PG_USER`/`PG_PASSWORD` no Railway para as credenciais do usuário admin (`user_dba`), ou liberar a role `hiitcor` no `pg_hba.conf` para o database `saas_control` também.

**Relacionado, ainda pendente de decisão do usuário:**
- [middleware.ts:5](middleware.ts#L5) tem `DEV_NO_AUTH = true` hardcoded (não lê mais env var) desde commit `6e86bf8` (2026-07-01) — desativa autenticação do ERP em produção para todas as rotas exceto `/admin`. Perguntar antes de reverter.
- `JWT_SECRET` de produção foi colado em texto puro nesta conversa — considerar comprometido; rotacionar com `openssl rand -hex 64` quando o login estiver resolvido (invalida sessões ativas).
- [app/api/auth/login/route.ts](app/api/auth/login/route.ts) já ganhou `try/catch` com `console.error('[login] erro interno:', err)` — manter esse padrão de log ao mexer nessa rota, senão erros voltam a ser 500 mudo.

---

## 18. Volume Railway para upload de arquivos (implementado 2026-07-22 — anexos de prontuário)

Volume persistente no Railway, montado em **`/data/uploads`** no serviço do app (Next.js). Env var é **`UPLOADS_DIR`** (plural — não `UPLOAD_DIR`, que era o nome planejado antes de implementar; se for configurar no Railway, confirmar o nome certo `UPLOADS_DIR`). Sem a env var, o código cai no default hardcoded `/data/uploads` — funciona igual em produção, só evita quebrar se a env var não foi setada.

**Implementado**: `lib/storage.ts` (`salvarArquivo`/`lerArquivo`/`removerArquivo`/`caminhoRelativoAnexo` — sanitiza nome de arquivo contra path traversal). Usado por `tab_prontuario_anexo` (anexos de exame por consulta, ver seção 9) via `app/api/clinica/prontuarios/anexos/(route.ts|[id]/route.ts)`.

Em dev local (Windows), `.env.local` sobrescreve com `UPLOADS_DIR=./uploads-dev` (pasta relativa, `.gitignore`d) — o path absoluto `/data/uploads` não existe fora do Railway.

**Restrição do volume Railway**: preso a **uma única réplica** — não persiste em ambiente com múltiplas instâncias/escala horizontal do mesmo serviço. Como o serviço hoje é single-instance, sem problema, mas checar isso antes de qualquer decisão de escalar.

---

## 19. Recuperação de senha por e-mail (implementado 2026-07-23)

Portado do padrão do projeto irmão `digitalrf-help` (Resend + JWT stateless), adaptado pro multi-tenant do ERP.

**Diferença-chave vs. `digitalrf-help`:** lá é banco único, aqui cada cliente tem seu próprio database (`tab_instancia.database_name`). O token de reset carrega `database_name` junto (não só `usuario_id`), porque e-mail não é único entre tenants — sem isso não daria pra saber em qual banco fazer o `UPDATE` na hora de redefinir.

**Arquivos:**
- `lib/email/resend.ts` — client Resend; `EMAIL_FROM`/`EMAIL_REPLY_TO` via env (default `VitaRF <noreply@digitalrf.com.br>`)
- `lib/email/send.ts` — `emailRecuperacaoSenha({email, nome, token})`, template HTML inline
- `types/session.ts` — `PasswordResetToken { type:'password_reset', usuario_id, database_name }`
- `lib/auth/jwt.ts` — `Payload` union ganhou `PasswordResetToken`; guard `isPasswordResetToken()`
- `POST /api/auth/recuperar-senha` — recebe `{slug, email}` (não só email — precisa do slug pra resolver o tenant via `dbControl`). Sempre responde `{ok:true}` mesmo se slug/e-mail não existir (anti-enumeração), só retorna erro em falha real de envio
- `POST /api/auth/redefinir-senha` — recebe `{token, senha}`, valida `isPasswordResetToken`, resolve `getDb(database_name)` do payload e faz `UPDATE tab_usuario SET senha_hash`
- `app/(auth)/recuperar-senha/page.tsx` e `.../redefinir-senha/page.tsx` — telas no estilo do login (`card`/`input-field`/`btn-primary`, ver `app/globals.css`)
- Link "Esqueci minha senha" adicionado em `app/(auth)/login/page.tsx`

**Env necessárias** (`.env.example`): `RESEND_API_KEY`, `EMAIL_FROM`, `EMAIL_REPLY_TO`. Trocar de domínio/remetente depois é só mudar essas envs, sem tocar código.

**Config atual (dev local, `.env.local`):** reaproveitando a mesma `RESEND_API_KEY` e domínio `digitalrf.com.br` já verificado no `digitalrf-help` — mesma conta Resend. **Atenção:** essa key está num plano com cota baixa (`x-resend-daily-quota: 4`, `x-resend-monthly-quota: 40` visto no header de resposta) — insuficiente pra produção com vários clientes, checar/trocar de plano antes de ir pra produção.

**Não testado ainda:** fluxo feliz ponta-a-ponta (usuário real recebe e-mail → clica → redefine). Testado apenas: páginas carregam, slug/e-mail inexistente não vaza informação, envio Resend funciona (teste manual), token inválido/senha curta retornam 400. Evitei mandar e-mail de teste pro único usuário real do tenant de teste (`hiitcor` / `Josevicente@live.com`) ou criar usuário fake no banco remoto compartilhado sem combinar antes — se for validar o fluxo completo, decidir com o usuário qual conta de teste usar.

**Revisão de segurança/desempenho (2026-07-23) — 2 falhas reais corrigidas:**
1. **Rate limiting ausente** — nada impedia flood em `/api/auth/recuperar-senha`, e a cota do Resend é de só 4 e-mails/dia (ver acima): um script simples esgotaria o envio pro dia inteiro pra todos os clientes. Corrigido com `lib/rate-limit.ts` (limitador em memória — Map por chave/janela; ok porque o serviço roda numa única réplica no Railway, ver seção 18). Limites aplicados: `recuperar-senha` — 5/15min por IP **e** 3/hora por combinação slug+email; `redefinir-senha` — 10/15min por IP (protege o `bcrypt.hash` de custo de CPU contra flood).
2. **Token de reset reutilizável** — o JWT stateless valia por 1h inteira mesmo depois de já ter sido usado pra redefinir a senha uma vez; se o e-mail antigo fosse comprometido dentro da janela, dava pra resetar de novo. Corrigido sem precisar de tabela nova: o token agora carrega `pwd_v` (fingerprint sha256 do `senha_hash` no momento da emissão). Ao redefinir, comparamos com o `senha_hash` atual — se já mudou (por este link ou por qualquer outro meio), o token vira inválido automaticamente. Efeito colateral bom: também invalida um link antigo se a senha for trocada por outra via (ex: admin resetou manualmente).

**Risco já conhecido, não corrigido (decisão consciente):** o token de reset é assinado com o mesmo `JWT_SECRET` das sessões de login — que a seção 17 já registra como possivelmente comprometido. Um secret vazado aqui é pior que pra sessão (dá reset de senha = takeover persistente, não só acesso temporário). Rotacionar o `JWT_SECRET` continua pendente de decisão do usuário (invalida sessões ativas).

## 19a. Logo da empresa no agendamento (implementado 2026-07-23) — revisão de carregamento

Primeira versão buscava a logo (`tab_empresa.logo_base64`, data URL ~200KB) embutida no JSON de `GET /api/auth/me` — que é chamado em 3 páginas (`agendamento`, `sala-espera`, `usuarios`), então as outras duas passaram a baixar a logo inteira sem nunca exibi-la, sem cache algum (JSON de sessão não é cacheável).

**Corrigido:** logo agora é servida por endpoint dedicado `GET /api/cadastro/empresas/logo`, que decodifica o data URL e devolve bytes binários com `Content-Type` real + `Cache-Control: private, max-age=300` — o `<img src="/api/cadastro/empresas/logo">` vai direto no JSX (sem fetch/state), o navegador cacheia nativamente entre navegações, e só a página que realmente mostra a logo paga o custo. `/api/auth/me` voltou a ser leve (~200 bytes, era ~200KB). Componente controla exibição com `logoStatus` (`loading|ok|error`) via `onLoad`/`onError` da própria tag — sem logo cadastrada, o bloco inteiro some (não cai pra logo do sistema).

---

## 20. Voa — "Contexto do atendimento" (histórico do paciente enviado à IA, implementado 2026-07-28)

**Objetivo:** a Voa grava e transcreve a consulta, mas às vezes é útil dar a ela informação clínica que não vem da fala — histórico de consultas anteriores, alergias, medicação em uso. A própria Voa tem um campo nativo pra isso ("Contexto do atendimento" → "Contexto do paciente"), mas não é óbvio como preenchê-lo programaticamente.

**Duas abordagens investigadas — só uma ficou:**

1. **`window.VoaPlugin.instance.addBackgroundHistory(markdown, sobrescrever)` (frontend, JS do SDK) — abandonada.** Existe de fato (confirmado inspecionando o bundle minificado do `plugin.js`, método não documentado publicamente), mas só funciona se o componente React interno da Voa que registra o callback (`setOnAddBackgroundHistoryCallback`) já estiver **montado** — o que só acontece depois que o profissional abre manualmente a aba "Contexto do atendimento" dentro do próprio widget. Chamar antes disso cai num no-op silencioso da Voa (sem erro, sem efeito). Implementamos e depois **removemos** um mecanismo de retry em intervalo (2s, até 2min) tentando contornar isso — funcionava, mas ficou frágil e substituído pela abordagem 2.

2. **`POST https://integration.voa.health/api/v1/ehr/` com `extra.context` (backend, API REST) — abordagem atual.** Endpoint não documentado publicamente, mas confirmado por teste direto (2026-07-28):
   - Aceita `{ type, consultation_id, doctor_id, patient_id, extra: { context } }`, autenticado com o mesmo `x-voa-token` (Auth Token de organização) já usado em `/integration/identify/`.
   - **Idempotente por `consultation_id`**: chamar de novo com o mesmo `consultation_id` reaproveita o mesmo atendimento (`200`, não `201`) e **não sobrescreve** o `extra.context` já salvo (confirmado via `PATCH` também: `PATCH /ehr/{id}/` atualiza `name` normalmente, mas **não** atualiza `extra.context` — é campo write-once na criação). Por isso só vale chamar essa API quando há contexto novo pra mandar (`if (contexto) { ... }`), nunca "pra garantir".
   - **Ordem importa:** essa chamada precisa terminar **antes** do frontend chamar `mount()`, senão corre risco de a própria Voa criar o atendimento primeiro (sem contexto) quando o widget monta, e nossa chamada chegar depois só reaproveitando o registro já criado sem contexto (write-once). Por isso é `await`ada dentro de `POST /api/voa/token`, no mesmo request que gera o token — não é fire-and-forget.

**Arquivos:**
- `lib/voa.ts` — `montarContextoHistorico(db, empresaId, pacienteId, agendamentoAtualId)` (monta markdown a partir de `tab_prontuario`, excluindo o próprio agendamento atual, limite de 10 consultas) e `criarAtendimentoVoaComContexto(...)` (o `POST /ehr/` acima; nunca lança — contexto é "nice to have", não bloqueia o fluxo se a Voa falhar).
- `app/api/voa/token/route.ts` — chama as duas funções acima antes de devolver o token. Aceita `body.contexto` (string, mesmo vazia) vindo do frontend; só cai no histórico automático via `montarContextoHistorico` se o chamador **nem mandar** esse campo (compatibilidade).
- `app/api/voa/contexto/route.ts` — `GET ?paciente_id=X&agendamento_id=Y`, usado pelo botão "Buscar histórico do paciente" na tela (reexpõe `montarContextoHistorico`).
- `components/clinica/HistoricoClinico.tsx` — ao clicar em "Gravar com Voa" pela **primeira vez** (não no "Retomar Voa"), abre um painel "Contexto do atendimento" com textarea editável + botão "Buscar histórico do paciente" (preenche automático) antes de montar o widget de fato (`iniciarPreparoVoa`/`preparandoVoaId`). O texto final (editado, digitado do zero, ou vazio de propósito) vai pro `VoaPluginView` via prop `contextoInicial`.

**Performance do início do atendimento (analisado e otimizado 2026-07-28):**
- `VoaPluginView.tsx`: token (`POST /api/voa/token`) e carregamento do script da Voa (`plugin.js`, ~7MB) agora rodam em **paralelo** (`Promise.all`) — antes eram sequenciais (esperava o token pra só então começar a baixar o script), somando os dois tempos à toa.
- `preconectarVoa()` (exportado de `VoaPluginView.tsx`) insere um `<link rel="preconnect">` pro CDN da Voa assim que a tela de histórico/atendimento monta (`HistoricoClinico.tsx`, não espera o clique) — aquece DNS/TLS antes da hora H.
- `POST /api/voa/token`: em `ambiente='producao'`, a pré-criação do atendimento (com contexto) e a troca de token via `/integration/identify/` rodam em paralelo (`Promise.all`) em vez de sequenciais — não se aplica hoje ao tenant de teste (`desenvolvimento`), mas evita somar os dois round-trips quando produção for usada de verdade.
- Medido: o `POST /ehr/` isolado leva ~200-300ms quando há contexto pra enviar (nada quando não há) — é round-trip real até a Voa, não dá pra cortar sem abrir mão de esperar a criação terminar antes do `mount()` (ver ordem acima).
- **Não implementado, decisão consciente:** pré-carregar o script da Voa (`modulepreload`) assim que a tela de atendimento abre (antes mesmo do clique em "Gravar com Voa") deixaria o widget pronto mais rápido ainda, mas baixa os ~7MB mesmo se o profissional nunca usar a Voa naquela consulta — trade-off de banda vs. velocidade, não decidido ainda.

---

## 21. Atestado Médico (implementado 2026-07-28)

Botão "Criar Atestado" em `HistoricoClinico.tsx`, ao lado de "Editar prontuário"/"Emitir Receita"/"Emitir Receita Sistema" — segue **exatamente** a arquitetura da Receita Sistema (§ código em `ReceitaSistema.tsx`/`receitaSistemaPrint.ts`), reaproveitando o mesmo endpoint de dados do prescritor/clínica (`GET /api/clinica/receitas-sistema?dados=true&agendamento_id=X`) em vez de duplicar a query.

**Arquivos:**
- `novos/49_atestado_medico.sql` — `tab_atestado_medico` (`tipo` VARCHAR livre: `AFASTAMENTO`/`COMPARECIMENTO`/`PERSONALIZADO`, `dias_afastamento`, `data_inicio`, `cid` opcional, `texto` — fonte da verdade pra reimpressão). GRANT já incluído na mesma migration (§8).
- `lib/validators/atestado.schema.ts` — Zod.
- `app/api/clinica/atestados/route.ts` — GET (`?agendamento_id=` ou `?paciente_id=`) / POST. Sem endpoint de dados próprio — reaproveita o da receita-sistema.
- `components/clinica/atestadoPrint.ts` — gera o HTML de impressão (mesmo layout A4/cabeçalho/assinatura/rodapé da receita), com corpo de texto justificado, CID opcional e "Cidade, DD de mês de AAAA" por extenso (`dataPorExtenso()`) antes da assinatura.
- `components/clinica/AtestadoMedico.tsx` — modal com prévia ao vivo. Texto é **auto-gerado** a partir de tipo/dias/data (`gerarTextoPadrao()`), mas totalmente editável — assim que o profissional edita manualmente, para de regenerar sozinho (flag `textoManual`), com botão "Restaurar texto padrão" pra voltar.
- `types/clinica.types.ts` — `AtestadoMedicoRegistro`.

**CID é opcional por design** — texto de aviso na UI sobre exigir consentimento do paciente (Resolução CFM), nunca preenchido automaticamente.

---

## 22. Médico Solicitante/Executor em exames (implementado 2026-08-13)

**Problema:** no agendamento de exame, quem pede o exame (médico solicitante) é conhecido na hora de marcar, mas quem vai efetivamente executar/laudar o exame muitas vezes só é decidido no dia (escala/disponibilidade) — e `tab_agendamento.profissional_id` é `NOT NULL` e já fazia triplo papel (dono do slot da agenda, quem aparece na grade, quem recebe o repasse via `tab_agendamento_tipo.percentual_profissional`).

**Solução escolhida (a mais barata das avaliadas — ver histórico de decisão se precisar entender as alternativas descartadas):** nenhuma mudança na criação/edição do agendamento. Continua exigindo `profissional_id`. Pra exame sem executor definido ainda, a recepção agenda usando um cadastro **placeholder** que representa a própria clínica (`tab_pessoa.eh_clinica = true`) como `profissional_id`. O par solicitante/executor só é exigido depois, **no recebimento**, e só quando o `profissional_id` atual do agendamento é esse placeholder.

**Arquivos:**
- `novos/53_medico_solicitante_exame.sql` — `tab_pessoa.eh_clinica` (boolean) + `tab_agendamento.medico_solicitante_id` (FK nullable). Aditiva/idempotente (`ADD COLUMN IF NOT EXISTS`). **Já aplicada no banco remoto compartilhado (`hiitcor`)** em 2026-08-13.
- `lib/validators/pessoa.schema.ts` / `app/api/cadastro/pessoas/(route.ts|[id]/route.ts)` — campo `eh_clinica` no schema e nos INSERT/UPDATE de `tab_pessoa` (adicionado como última coluna/parâmetro pra não precisar renumerar os `$N` existentes).
- `components/cadastro/PessoaFormPage.tsx` — checkbox "Representa a Clínica" na seção Classificação, junto dos outros `ind_*`.
- `app/api/clinica/agendamentos/route.ts` (GET) — expõe `profissional_eh_clinica` (join com `tab_pessoa`) e `medico_solicitante_id`/`nome`.
- `app/api/clinica/profissionais/route.ts` — expõe `eh_clinica` (usado pelo front pra excluir o placeholder dos dropdowns de solicitante/executor).
- `app/api/clinica/recebimentos/route.ts` (POST) — pro cada item do lote, se `profissional_id` do agendamento tem `eh_clinica=true`, exige `medico_solicitante_id`+`medico_executor_id` no payload (400 se faltar, antes de qualquer INSERT). No fim da transação, `UPDATE tab_agendamento SET medico_solicitante_id=..., profissional_id=<executor>` — o executor substitui o placeholder, então a partir daí fechamento diário/repasse (que leem `profissional_id`, ver §3) já enxergam o médico certo sem precisar de nenhuma mudança nessas outras rotas.
- `components/clinica/RecebimentoModal.tsx` — pra cada agendamento do lote com `profissional_eh_clinica`, renderiza um bloco com 2 selects (solicitante/executor) alimentados por `/api/clinica/profissionais` (filtrando `eh_clinica` fora da lista). Bloqueia o "Confirmar Recebimento" se faltar preencher.

**Armadilha encontrada e corrigida na mesma implementação:** a tela de edição de pessoa (`app/(erp)/cadastro/pessoas/[id]/page.tsx`) tem sua **própria** query direta no banco pra montar os dados iniciais do form — não usa a rota `GET /api/cadastro/pessoas/[id]`. As duas queries são independentes e precisam ser mantidas em sincronia manualmente: o `SELECT` da rota de API foi atualizado primeiro, mas o da page.tsx ficou esquecido, então salvar `eh_clinica=true` funcionava (confirmado direto no banco), mas reabrir a tela sempre mostrava desmarcado — o form nunca via a coluna. **Ao adicionar qualquer coluna nova em `tab_pessoa`, checar as duas queries**, não só a rota de API.

**Risco conhecido, não corrigido (decisão consciente, mesmo padrão já existente em `profissional_id`):** o `UPDATE tab_agendamento` no recebimento grava `medico_solicitante_id`/`profissional_id` a partir de IDs vindos direto do payload do cliente, sem checar se essas pessoas pertencem à `empresa_id_ativa` da sessão — igual ao que já acontecia (antes desta feature) na criação de agendamento com `profissional_id`. Revisão de segurança feita em 2026-08-13 não reportou como finding por ser padrão pré-existente replicado, não uma superfície nova; endurecer isso é trabalho futuro que vale aplicar de uma vez em todos os campos `*_id` que referenciam `tab_pessoa`, não só nestes dois.

---

## 23. Categorização gerencial de despesas (cadastro feito 2026-08-13/14) — PENDÊNCIA de continuação

> **AJUSTAR/RETOMAR QUANDO SOLICITADO.** Buscar por "PENDÊNCIA" neste arquivo para achar rápido.

**Origem:** cliente mandou planilha financeira mensal (Excel, fora do sistema) categorizando cada despesa em 9 grupos gerenciais tipo DRE — `(CSV) CUSTOS`, `(SG&A) DESPESAS`, `FOLHA DE PAGAMENTO`, `INVESTIMENTO MKT`, `INVESTIMENTO`, `DESPESAS FINANCEIRAS`, `DESPESAS COMERCIAIS`, `DESPESAS ADMINISTRATIVA`, `IMPOSTO - DAS` — além de forma de pagamento (PIX/débito/cartão/boleto), fatura de cartão detalhada item a item, e folha de pagamento aberta por colaborador+encargos. Pediu análise de como o ERP poderia reproduzir essa categorização e gerar relatório equivalente.

**Decisão de arquitetura tomada:** usar a hierarquia `pai_id` que já existe em `tab_tipo_despesa` (não criar coluna nova, não usar `tab_centro_custo` — esse é semanticamente pra rateio por unidade/departamento, não pra esse agrupamento gerencial). Pai = grupo sintético (codigo `"1"`..`"9"`), filho = item analítico (codigo `"N.NN"`), mesmo padrão de numeração do plano de contas. Todo texto em MAIÚSCULO e sem acentuação (decisão do cliente, apesar de LATIN1 aceitar acentuação — é convenção pedida, não limitação técnica).

**Feito:**
- `scripts/cadastrar_tipos_despesa_hiitcor.js` — script idempotente (dry-run por padrão, `--commit` grava; upsert via `ON CONFLICT (empresa_id, codigo)`) que cadastrou os 9 grupos + 33 itens analíticos em `tab_tipo_despesa` (empresa `hiitcor`, id=1). Rodado com `--commit` em produção — **42 registros gravados e íntegros** (conferido: nenhum filho com `pai_id` órfão).
- Mapeamento completo grupo→itens está no próprio script (fonte da verdade pra reabrir/ajustar) — não duplicar a lista aqui, ela desatualiza.

**Deixado de fora de propósito — retomar depois:**
1. **Repasse médico por percentual** — ✅ **RESOLVIDO 2026-08-27, ver §25** (tabela `tab_profissional_tipo_percentual` por par profissional×tipo; aba "Atendimentos" no cadastro do profissional). Falta só o relatório mensal de repasse (fase 2 na §25).
2. **Fornecedores recorrentes** (Amazon, Mercado Livre, contabilidade, assessoria jurídica, Unimed, etc.) — ainda não cadastrados como `tab_pessoa` (`ind_fornecedor=true`). Sem isso, os lançamentos de despesa não têm o fornecedor vinculado, só o tipo de despesa.
3. **Relatório de DRE gerencial** — não existe rota que agrupe `tab_despesa`/`tab_titulo_pagar` por essa hierarquia de `tab_tipo_despesa` (o Fluxo de Caixa Gerencial atual agrupa por origem do módulo, não por tipo de despesa). É essa rota que reproduziria a planilha (totais por grupo + detalhe por item, igual ao resumo que a planilha do cliente já tem).
4. **Cartão de crédito corporativo como forma de pagamento de despesa** — não precisa de módulo novo (o módulo `tab_venda_cartao`/fatura existente é pra venda/recebimento, não serve aqui). Só lançar `tab_despesa`/`tab_titulo_pagar` normal com `cod_tipo_cobranca = CARTÃO DE CRÉDITO`; a "fatura" da planilha é só o agrupamento por mês de competência no relatório do item 3.

---

## 24. Log de auditoria genérico (fases 1-3: usuários/permissões, financeiro, clínica e tela de consulta — implementado 2026-08-27)

**Objetivo:** o sistema não tinha trilha de auditoria — `created_by` existe na criação de alguns registros, mas edição e exclusão não deixavam rastro de quem fez. Decisão: tabela genérica de auditoria (não `updated_by` por tabela), porque captura histórico completo com snapshot antes/depois em JSONB e cobre UPDATE **e** DELETE com a mesma estrutura.

**Arquivos:**
- `novos/54_log_auditoria.sql` — `tab_log_auditoria` (`empresa_id` nullable — ações em `tab_usuario` não têm empresa única —, `usuario_id`, `usuario_nome` denormalizado tipo `created_by`, `tabela`, `registro_id` INT, `acao` CHECK IN INSERT/UPDATE/DELETE, `dados_antes`/`dados_depois` JSONB, índices em `(tabela, registro_id)` e `(empresa_id, created_at DESC)`). GRANT incluído na mesma migration (§8). **Já aplicada no banco remoto compartilhado (`hiitcor`)** em 2026-08-27.
- `lib/auditoria.ts` — `registrarAuditoria(db, session, params)`. **Nunca lança exceção** (try/catch interno, só `console.error`) — logging é best-effort e não pode derrubar a ação principal do usuário.
- Instrumentado em `app/api/cadastro/usuarios/[id]/route.ts` e `app/api/financeiro/{despesas,receitas,titulos-pagar,titulos-receber}/[id]/route.ts` (PATCH e DELETE). Rotas de criação (POST) e o fechamento diário (que já tem log próprio em `tab_reclassificacao_recebimento`, §17/§18) ficaram de fora, fora de escopo desta fase. **Fase 4 (2026-09-18):** `PUT /api/clinica/profissionais/[id]/percentuais` (`tab_profissional_tipo_percentual`) também é auditado — ver §25. **Armadilha ao auditar uma tabela nova:** o nome da tabela precisa entrar em 3 lugares, senão a tela mostra o nome cru ou quebra o tipo: `types/log-auditoria.types.ts` (union `LogAuditoriaTabela`), `LABEL_TABELA` em `app/(erp)/configuracoes/log-auditoria/page.tsx` **e** o `LABEL_TABELA` duplicado em `components/configuracoes/DetalheAuditoriaModal.tsx`. Snapshot com lista aninhada fica ilegível no diff lado a lado: achatar em `chave → valor` (ver `resumoRegras()` na rota de percentuais).

**Padrão de instrumentação (repetir em qualquer PATCH/DELETE novo que precise de auditoria):**
- **DELETE**: trocar `DELETE ... WHERE ...` por `... RETURNING *` — captura a linha apagada numa query só, vira `dadosAntes`.
- **PATCH com `{status}` ou `{ativo}` isolado (atalho)**: `RETURNING` no UPDATE pra pegar o valor novo, loga só `dadosDepois` (sem SELECT extra) — suficiente pra saber quem mudou o quê.
- **PATCH completo**: o SELECT de "antes" e o UPDATE (`RETURNING *`) **sempre dentro da mesma transação** (`client.connect()` + `BEGIN`/`COMMIT`), com `FOR UPDATE` no SELECT — nunca como duas queries soltas no `Pool`. Motivo: sem isso há uma janela real entre o SELECT e o UPDATE onde outra conexão pode alterar a linha, e o `dados_antes` gravado não reflete o estado imediatamente anterior (achado em revisão de segurança/performance de 2026-08-27, aplicado retroativamente nas 5 rotas da fase 1 — inclusive nas que já usavam transação pro próprio UPDATE, porque o SELECT de antes tinha ficado fora do `BEGIN`).
- A chamada a `registrarAuditoria` roda **depois do `COMMIT`**, usando o `Pool` (`db`), não o `client` da transação — como nunca lança erro, não precisa estar dentro dela.
- Nunca incluir `senha_hash` (ou equivalente) no snapshot — em `tab_usuario`, `antes`/`depois` usam lista explícita de colunas, nunca `SELECT *`/`RETURNING *`.

**Armadilha encontrada durante o teste manual (não é bug da auditoria, é comportamento pré-existente das rotas):** `titulos-pagar`/`titulos-receber` (e as demais rotas financeiras) fazem PATCH **full-replace** — campo omitido no body vira `NULL` na coluna, não é ignorado. Testando manualmente, um PATCH sem `despesa_id`/`receita_id` no body zerou esse vínculo de verdade (o título ficou "órfão", sem cascade de exclusão junto com a despesa-pai). Ao testar (ou integrar no front), sempre reenviar o objeto **completo** — buscar via GET antes de montar o PATCH, nunca só os campos que mudaram.

**Fase 2 — clínica (agendamentos e recebimentos, 2026-08-27):** mesmo padrão da fase 1, aplicado em `app/api/clinica/agendamentos/[id]/route.ts` (PUT completo com transação+`FOR UPDATE`, PATCH de status, DELETE) e `app/api/clinica/recebimentos/[id]/route.ts`. Recebimento **não tem PATCH de edição** — só POST (criação, já tem `created_by`, fora de escopo) e o `DELETE`, que na verdade é um **estorno em lote** (reverte todos os recebimentos/títulos/movimentos/venda-cartão do mesmo `batch_agendamento_id`, não só a linha clicada). Decisão: uma única linha de auditoria por estorno (`tabela: 'tab_recebimento_consulta'`, `registroId` = o recebimento clicado), com `dadosAntes` resumindo tudo que foi afetado (`recebimentos_estornados`, `titulos_receber_estornados`, `movimentos_caixa_estornados`, `movimentos_banco_estornados`, `vendas_cartao_estornadas`) — em vez de uma linha por registro revertido (mais simples de ler, e resolve de graça uma lacuna real: **`motivo_estorno` era exigido no payload mas nunca era salvo em lugar nenhum antes disso**, só validado e descartado).

**Fase 3 — tela de consulta em Configurações (2026-08-27):** `app/(erp)/configuracoes/log-auditoria/page.tsx` + `app/api/configuracoes/log-auditoria/route.ts` (GET paginado, filtros de módulo/ação/período/usuário) + `components/configuracoes/DetalheAuditoriaModal.tsx` (mostra antes/depois lado a lado, destaca o que mudou) + `types/log-auditoria.types.ts`. Item de menu abaixo de "Empresas" em `components/layout/Sidebar.tsx`.
- **Restrita a `perfil === 'admin'`** — tanto a API (403) quanto a página (bloqueio visual "Acesso restrito", mesmo padrão de `app/(erp)/usuarios/page.tsx`). A API é a barreira real; a UI é só cosmética.
- **Resolvida a pendência da fase 1**: a API filtra `linha_digitavel`/`codigo_barras`/`nosso_numero` do JSONB antes de responder, para `tab_titulo_pagar` **e** `tab_titulo_receber` (a fase 1 tinha citado só titulo_receber, mas titulo_pagar tem os mesmos campos de boleto).
- **Filtros só valem depois de clicar em "Filtrar"** (ou Enter) — não a cada tecla/seleção. Motivo: a tabela de log só cresce, então buscar a cada mudança de filtro (ou sem filtro nenhum) bateria o banco sem necessidade. Estado dividido em `rascunho` (o que o usuário está digitando) e `filtros` (o que foi de fato aplicado, do qual o fetch depende) — paginação continua instantânea, não exige clicar em Filtrar de novo.
- **Padrão de período: últimos 7 dias por padrão** (no primeiro carregamento e no botão "Limpar") — evita consulta sem limite de data logo na abertura da tela.
- **Armadilha de fuso horário ao formatar datas dentro do snapshot JSON** (`DetalheAuditoriaModal.tsx`): colunas `DATE` puras (ex: `data_vencimento`) chegam do driver `pg` como timestamp `T00:00:00.000Z` — convertê-las direto pro fuso local com `toLocaleDateString` pode "voltar" um dia (mesma raiz do problema já documentado em memória "pg DATE precisa de TO_CHAR"). A função `formatarValor` detecta isso: se a hora for exatamente `00:00:00Z`, extrai o `dd/mm/aaaa` direto da string (sem conversão de fuso); senão, usa `toLocaleString('pt-BR')` normalmente (formato `dd/mm/aaaa, HH:mm:ss`).

**Pendências conhecidas, não bloqueantes (ver revisões de segurança/performance de 2026-08-27):**
- Falta índice em `usuario_id` — só adicionar quando existir uma tela/consulta por "o que esse usuário fez" (hoje a tela filtra por módulo/ação/período/nome, não por usuário específico via índice).
- `CAMPOS_SENSIVEIS_TITULO` em `log-auditoria/route.ts` é uma lista fixa — se o schema de título ganhar outro campo sensível de boleto no futuro, precisa lembrar de atualizar essa lista.
- Enquanto `DEV_NO_AUTH` estiver ativo (§17), todo registro fica em nome de `usuario_id=1`/`nome='Dev'` — passa a refletir usuários reais quando o login for reativado.

---

## 25. Repasse do profissional por (profissional × tipo) + tipos que o profissional realiza (implementado 2026-08-27)

**Resolve o item 1 da PENDÊNCIA §23.** O percentual de repasse deixou de ser por tipo de atendimento (`tab_agendamento_tipo.percentual_profissional` — **coluna removida** na migração 55) e passou a ser por par **(profissional × tipo)**.

**`tab_profissional_tipo_percentual` (migração `novos/55_...`, já aplicada no `hiitcor` com `user_dba`) tem DUPLO papel — não separar em duas tabelas/colunas:**
1. **Linha existe = o profissional realiza aquele tipo de atendimento.** Sem linha = não realiza.
2. `percentual_profissional` (NOT NULL, 0–100) = a parte do valor recebido que fica com esse profissional nesse tipo; a clínica fica com o resto.

- Migração **semeou** todo par (profissional `ativo=true` × tipo) com o valor que estava no tipo (consulta/retorno=100, exames=35). Profissional **inativo** não recebeu linhas — se for reativado, começa sem atendimento nenhum habilitado até configurar.
- Snapshot congelado em `tab_recebimento_consulta`: `percentual_profissional`, `valor_profissional`, `valor_clinica` — gravado no `POST /api/clinica/recebimentos` **depois** de resolver executor/placeholder (§22: o executor é quem recebe o repasse do exame). `reclassificar` só copia o snapshot antigo. **Recebimentos anteriores à migração 55 ficam com snapshot NULL** — o Fechamento Diário mostra `repasse=0 / clínica=total` pra eles (fallback), e o relatório da fase 2 **não deve** recalcular retroativo com a config atual (estaria errado) — mostrar "sem rateio".
- Resolver: `lib/clinica/repasse.ts` — `regraRepasse(db, profId, tipoId)` (antes `percentualRepasse`) retorna `{ percentual, valor_fixo }` e cai em **100% / sem valor fixo** se não houver linha (então um recebimento de um par não-configurado paga 100% silenciosamente); `dividirRepasse(total, regra)` (soma sempre = total).
- `GET /api/clinica/profissionais` expõe `tipo_ids: number[]`; `AgendamentoModal` filtra o dropdown de tipo por esse array (dropdown travado até escolher o profissional; ao editar, injeta o tipo já gravado mesmo se depois foi desabilitado; trocar de profissional limpa o tipo se ele não fizer aquele).
- `PUT /api/clinica/profissionais/[id]/percentuais` recebe o **conjunto completo** de tipos habilitados — tipo ausente do payload é DELETADO. UI: aba **"Atendimentos"** no cadastro da pessoa (`PessoaFormPage.tsx`, só se `ind_profissional`), checkbox "Realiza" + % por tipo + botões "Marcar/Desmarcar todos". Grava o conjunto num único `INSERT ... unnest(...)` (eram N idas ao banco, uma por tipo).
- **Valor fixo (migração `novos/58_valor_fixo_repasse_profissional.sql`, aplicada no `hiitcor` em 2026-09-18):** `tab_profissional_tipo_percentual.valor_fixo NUMERIC(15,2)` NULL, **só vale com `percentual_profissional = 0`** — o profissional recebe esse valor por atendimento (limitado ao total recebido: a clínica nunca fica negativa) e a clínica fica com o resto. `valor_fixo` NULL com 0% = profissional não recebe nada (comportamento anterior do 0%, nada mudou pra quem já usava). O PUT grava NULL quando % > 0 ou o valor é inválido/negativo. **Não há snapshot próprio do valor fixo:** `tab_recebimento_consulta.valor_profissional` já congela o valor pago; `percentual_profissional = 0` + `valor_profissional > 0` = "valor fixo" (a tela deduz assim). Cadastro: coluna "Valor Fixo (R$)" na aba "Atendimentos"; o campo só abre na linha com % = 0 (`percFixo` em `PessoaFormPage.tsx`).
- Fechamento Diário (`app/(erp)/gerencial/fechamento-diario/page.tsx`): Repasse / Clínica **por profissional** (cartão "Por Profissional") e **por atendimento** (lista "Agendamentos do Dia", com a regra aplicada: `35%`, `valor fixo` ou `sem rateio` pra recebimento anterior à migração 55). `rateioDoAtendimento()` usa o mesmo fallback dos totais da rota (snapshot NULL ⇒ repasse 0 / clínica = total). Só leitura — **não há correção manual de repasse** (possível fase futura: admin + motivo + auditoria, dia aberto).

**PRÓXIMO AJUSTE — fase 2: relatório "Repasse Médico" em Gerencial** (filtro período + profissional; substitui a planilha do cliente). Antes de começar, resolver:
- **Índices:** pra consulta "repasse de um médico no mês" (`tab_recebimento_consulta` JOIN `tab_agendamento` por `profissional_id`), **o índice `idx_rc_agendamento` (em `tab_recebimento_consulta(agendamento_id)`) já existe** — conferido em 2026-09-19; a versão anterior desta nota dizia o contrário e estava errada. Só vale avaliar um composto `tab_agendamento(empresa_id, profissional_id, data_hora_inicio)` se o volume crescer (hoje ~60 agendamentos).
- Tratar recebimentos pré-migração 55 (snapshot NULL) como "sem rateio".
- Modelo visual pronto: as colunas Repasse/Clínica do Fechamento Diário.

**Achados de segurança:**
- `PUT .../percentuais` **agora é auditado** (§24; antes/depois achatados em `TIPO → "35%"` / `"0% + valor fixo R$ 100.00"`, só grava se algo mudou). **Continua sem checar `perfil`** — qualquer usuário autenticado altera % / valor fixo (dado financeiro). Decisão de produto pendente: exigir `perfil === 'admin'`.
- ~~Filtro de tipo por profissional só client-side~~ **RESOLVIDO (§30):** `POST`/`PUT /api/clinica/agendamentos` validam `tipo_id` contra `tab_profissional_tipo_percentual` (422).
- `medico_executor_id` do payload de recebimento segue sem validação de empresa (pré-existente, §22) — o cálculo de repasse herda isso; impacto novo nulo (fallback 100%, id já era gravado antes).

**Achado de desempenho (não corrigido):** `POST /api/clinica/recebimentos` chama `regraRepasse` **1 query por item, sequencial, dentro da transação**. Lotes pequenos (1-5) hoje. Se lista de espera com muitos itens virar comum, trocar por 1 query só buscando todos os pares antes do loop.

---

## 26. Logo do cliente/empresa nas marcas do sistema (implementado 2026-08-27)

Duas exibições distintas da logo, com fontes e endpoints diferentes — **não confundir**:

### 26a. Tela de login — logo pelo identificador digitado (rota pública)

- **`GET /api/auth/branding/logo?slug=<slug>`** ([app/api/auth/branding/logo/route.ts](app/api/auth/branding/logo/route.ts)) — **rota pública, sem sessão** (é a tela de login). Resolve `slug` → `tab_instancia` (só `status ativo`/`trial`) → `getDb(database_name)` → `SELECT logo_base64 FROM tab_empresa WHERE ativo=true AND logo_base64 IS NOT NULL ORDER BY id LIMIT 1`. Decodifica o data URL e devolve **bytes binários** com `Content-Type` real + `Cache-Control: public, max-age=600`.
  - **Qualquer falha responde `404` seco** (sem corpo) — slug inválido, inexistente, instância suspensa, empresa sem logo. Não confirma/nega existência de cliente pra quem tenta enumerar slugs (mesmo princípio de `/api/auth/recuperar-senha`).
  - Validação do slug por regex `^[a-z0-9-]{2,50}$`; rate-limit `60/min` por IP (`lib/rate-limit`), protege criação de pool de conexão.
  - `dynamic = 'force-dynamic'` obrigatório (usa `dbControl`/`getDb`, não pode pré-renderizar).
- **`app/(auth)/login/page.tsx`**: o identificador digitado é *debounced* (500ms) → `slugLogo` → `<img key={url} src="/api/auth/branding/logo?slug=...">`. `onLoad` → mostra a logo do cliente no lugar da `logo-horizontal.svg`; `onError`/enquanto carrega → mantém a marca VitaRF. Quando mostra a logo do cliente, aparece "com tecnologia VitaRF" abaixo (`.auth-brand-powered`).
- CSS em `app/globals.css` sob `/* Marca exibida no topo do card de login */`: `.auth-brand` (container, `min-height` reserva espaço pra não haver salto), `.auth-brand-cliente` (`max-height: 128px; max-width: 320px; object-fit: contain`), `@keyframes authBrandIn` (fade-in). **O card de login é branco** — logo com fundo transparente/escuro renderiza bem direto, sem chip.

### 26b. Cabeçalho da sidebar (app autenticado) — logo da empresa ativa

- Usa a rota **já existente** `GET /api/cadastro/empresas/logo` (autenticada, empresa ativa da sessão — ver §19a), **não** a rota pública de branding.
- **`components/layout/Sidebar.tsx`**: estado `logoEmpresa: 'loading'|'ok'|'error'`. A logo vai dentro de um **chip branco** (`.sidebar-logo-chip`, `width: 100%`, `background: #fff`, `border-radius`) porque a sidebar tem fundo **verde escuro** (`--sidebar-bg: #0B3A35`) e a maioria das logos (ex: HiitCor, verde escuro) ficaria ilegível direto sobre ele. `.sidebar-logo-chip img { width: 100%; max-height: 88px; object-fit: contain }` — ocupa quase toda a largura do cabeçalho. Sem logo (`error`) → marca `logo-horizontal-branca.svg` centralizada.
- **Armadilha corrigida — `onLoad` não dispara pós-hidratação:** o `<img>` da logo vem no HTML do SSR e pode terminar de carregar **antes** do React hidratar e anexar o handler `onLoad` — nesse caso o estado nunca sai de `'loading'` e a logo fica escondida (chip `display:none`) pra sempre. Solução: `useRef` no `<img>` + `useEffect(() => { if (img.complete) setLogoEmpresa(img.naturalWidth > 0 ? 'ok' : 'error') }, [])` no mount, **além** do `onLoad`/`onError` (que cobrem o caso não-cacheado). A tela de agendamento (§19a) não tinha esse problema porque lá o `<img>` só renderiza depois de um fetch client-side, nunca no SSR.

### 26c. Badge da empresa no cabeçalho do dashboard

- `components/dashboard/EmpresaBadge.tsx` (usado em `app/(erp)/dashboard/page.tsx`, canto superior direito) mostra **só o nome** da empresa (`nome_fantasia || razao_social`) num pill. **Não** tem mais logo/iniciais — foi removida em 2026-08-27 porque a logo da empresa já aparece no cabeçalho da sidebar (§26b) e as duas juntas eram redundantes. A query do dashboard não seleciona mais `logo_base64`.

**Não implementado / decisões conscientes:**
- Nenhuma das rotas faz downscale da imagem — a logo do `hiitcor` tem ~150KB (data URL). Aceitável: no login só carrega quando um slug válido é digitado (cache 600s); na sidebar é exibida em todas as telas mas com cache de 300s e agora é de fato usada (diferente do cenário da §19a). Se virar problema, redimensionar no endpoint.
- A rota pública de branding, como a `/api/auth/login`, permite descobrir se um slug existe pela latência (query real vs. rejeição por regex) — não pelo status code. Não endurecido; consistente com o que o login já expõe.

## 27. Layout da sidebar — rodapé (usuário + Sair) sempre visível (ajustado 2026-08-27)

`.sidebar` ([app/globals.css](app/globals.css)) é `display: flex; flex-direction: column` com 3 filhos: `.sidebar-logo`, `<nav class="sidebar-section">` e o rodapé `.sidebar-footer` (nome do usuário + botão **Sair**). Vale para `Sidebar.tsx` e `AdminSidebar.tsx` (mesma marcação).

- **Regra:** o scroll fica **só no `<nav>`**, nunca no `<aside>`. `.sidebar` usa `height: 100dvh` + `overflow: hidden`; `.sidebar-logo` e `.sidebar-footer` são `flex-shrink: 0`; `.sidebar-section` é `flex: 1; min-height: 0; overflow-y: auto` (o `min-height: 0` é o que permite o nav encolher e rolar dentro do flex).
- **Armadilha corrigida:** antes `.sidebar` era `min-height: 100vh` + `overflow-y: auto` no aside inteiro. Com todos os grupos de menu expandidos o `<nav>` crescia além da viewport e empurrava o rodapé pra baixo da dobra — o botão **Sair** ficava inacessível sem rolar a barra toda. Não usar `min-height` nem scroll no `<aside>`.
- Scrollbar fina customizada no `.sidebar-section` (`scrollbar-width: thin` + `::-webkit-scrollbar` 6px, thumb em `--sidebar-border`).
- Qualquer filho novo direto do `.sidebar` que deva ficar fixo (topo ou base) precisa de `flex-shrink: 0`.

---

## 28. Receituário de Controle Especial (implementado 2026-08-27)

Documento da Portaria SVS/MS 344/98 (Anexo X) para prescrição de medicamentos da lista C1 e afins. Botão **"Receituário Especial"** (vermelho `#B02A37`, ícone `FileWarning`) em `HistoricoClinico.tsx`, ao lado de "Criar Atestado". Segue **exatamente** a arquitetura do Atestado (§21) / Receita Sistema.

**Arquivos:**
- `novos/56_receituario_controle_especial.sql` — `tab_receituario_especial` (`prescricao` TEXT texto livre = fonte da verdade; `paciente_endereco` VARCHAR(300) **congelado na emissão** — o endereço do cadastro pode mudar depois). GRANT + `client_encoding=LATIN1` inclusos. **Aplicada no `hiitcor`** em 2026-08-27.
- `lib/validators/receituario-especial.schema.ts` — Zod; reusa `paraLatin1()` de `prontuario.schema.ts` em `prescricao` e `paciente_endereco` (§9 — texto livre de textarea quebra INSERT LATIN1 com 500 mudo).
- `app/api/clinica/receituarios-especiais/route.ts` — GET (`?agendamento_id` / `?paciente_id`) / POST. Sem endpoint de dados próprio — **reaproveita `receitas-sistema?dados=true`**. `paciente_id`/`profissional_id` vêm da linha do agendamento (verificada contra `empresa_id_ativa`), nunca do payload; só `prescricao` e `paciente_endereco` são do cliente.
- `components/clinica/receituarioEspecialPrint.ts` — HTML A4 em **2 vias** (`.folha` com `page-break-after`), layout do talão: caixa do título, quadro "Identificação do Emitente" (nome/CRM/UF + endereço+telefone **da clínica**), Paciente + Endereço, área de Prescrição pautada (`repeating-linear-gradient`), quadros "Comprador" e "Fornecedor" em branco lado a lado (preenchidos à mão na farmácia). `montarEnderecoPaciente(dados)` monta o fallback do endereço.
- `components/clinica/ReceituarioEspecial.tsx` — modal com prévia ao vivo. Campo "Endereço do paciente" pré-preenche do cadastro (`montarEnderecoPaciente`); ao editar, para de auto-preencher (`enderecoTocado`).
- `types/clinica.types.ts` — `ReceituarioEspecialRegistro`.

**Extensão em `receitas-sistema?dados=true`:** o SELECT e a interface `DadosPrescritor` ganharam `paciente_logradouro/numero/complemento/bairro/cidade/uf/cep` (o endereço do paciente não vinha antes — só o da empresa). Beneficia qualquer documento que use esse endpoint.

**Logo da clínica no documento (§26):** bloco `.brand` centralizado no topo de **cada via**, acima da caixa do título — papel timbrado, mesmo padrão de Receita Sistema/Atestado. `empresa_logo_base64` já vinha no endpoint. Imprime em papel branco → sem "chip" branco (diferente da sidebar, §26b). Sem logo → nome da empresa em negrito.

**`<title>` da janela de impressão = `&nbsp;`** de propósito: o navegador imprime o `<title>` no cabeçalho de cada folha (acima do conteúdo). Deixar em branco tira esse texto. Data/URL nas bordas só saem desmarcando "Cabeçalhos e rodapés" no diálogo de impressão (config do navegador, não dá pra forçar).

---

## 29. Recebimento da clínica = check-in (pagamento ANTES do atendimento) (ajustado 2026-08-28)

**Regra de negócio:** na clínica o paciente **paga na recepção antes da consulta**. Portanto o recebimento faz o **check-in**, não marca a consulta como realizada.

| Status antes de pagar | Depois de pagar |
|---|---|
| AGENDADO / CONFIRMADO | **AGUARDANDO** (entra na sala de espera — `sala-espera/page.tsx` só lista `status='AGUARDANDO'`) |
| AGUARDANDO | AGUARDANDO (sem mudança) |
| ATENDIDO | ATENDIDO (pagamento na saída) |
| CANCELADO / FALTOU | sem mudança |

**Quem marca ATENDIDO:** só o botão "Finalizar atendimento" do médico (`finalizarAtendimento()` em `PacienteCheckInFormModal.tsx` → `PATCH /api/clinica/agendamentos/[id]` com `{status:'ATENDIDO'}`). A rota PATCH não tem trava de transição e grava `horario_inicio_atendimento`.

**Onde o status muda no recebimento (2 caminhos, os dois com a mesma regra `CASE`):**
1. `POST /api/clinica/recebimentos` — `UPDATE tab_agendamento SET status = CASE WHEN status IN ('AGENDADO','CONFIRMADO') THEN 'AGUARDANDO' ELSE status END, horario_chegada = COALESCE(horario_chegada, NOW()) ... WHERE status NOT IN ('CANCELADO','FALTOU')`.
2. Trigger `fn_guardar_status_agendamento_cli` (`novos/57_trigger_recebimento_status_aguardando.sql`, **aplicada no `hiitcor` em 2026-08-28**) — dispara no INSERT de `tab_movimento_caixa`/`tab_movimento_banco` com `tipo='E' AND origem_modulo='CLI'` (dinheiro/PIX). Antes forçava `ATENDIDO` (era de `21_fix_trigger_recebimento.sql`); agora leva a `AGUARDANDO` só se `status IN ('AGENDADO','CONFIRMADO')`. **Cartão e A Prazo não têm movimento → não passam pela trigger, só pelo caminho 1.**

Os dois caminhos rodam juntos para dinheiro/PIX (trigger no INSERT do movimento + UPDATE explícito depois) — são idempotentes, sem conflito. Não remover nenhum (defesa em profundidade, mesmo padrão que já existia com ATENDIDO).

**Estorno** (`DELETE /api/clinica/recebimentos/[id]`): reverte `AGUARDANDO → CONFIRMADO` e limpa `horario_chegada` (passo "F", depois de desfazer movimentos/títulos/venda-cartão, dentro da transação). **Não** mexe em `ATENDIDO` (consulta já realizada) nem em `CANCELADO`/`FALTOU`. Antes desta mudança o estorno não tocava no status (ficava ATENDIDO). Edge case aceito: se o paciente tinha feito check-in manual (AGENDADO→AGUARDANDO na recepção) e só depois pagou, o estorno derruba pra CONFIRMADO mesmo assim — não há histórico do status anterior.

**`PacienteCheckInFormModal.handleRecebimentoSalvo()`** ainda faz um PATCH pra `AGUARDANDO` depois do modal salvar — virou **rede de segurança redundante** (a rota já faz). O filtro exclui `ATENDIDO` além de `CANCELADO`/`FALTOU` pra não reabrir consulta já finalizada (pagamento na saída via esse modal).

**Impacto em relatórios:** Fechamento Diário e repasse (§3, §25) trabalham sobre `tab_recebimento_consulta` (`status_recebimento='PAGO'`), **não** sobre o status do agendamento — não afetados. Agendamentos já marcados `ATENDIDO` por pagamentos antigos não mudam retroativamente. A timeline de `HistoricoClinico` (`agendamentos?status=ATENDIDO`) passa a não mostrar consulta paga-mas-não-atendida — correto, ela ainda não foi realizada (o `agendamentoAtual` cobre a consulta em andamento).

---

## 30. Agendamento: lançamento rápido + tipo de atendimento validado no servidor (2026-09-18)

**Fluxo do lançamento: 1 chamada HTTP e 2 idas ao banco** (antes: disponibilidade + POST + 3 GETs, ~6 idas em série). `POST /api/clinica/agendamentos`:
1. **SELECT único** com tipo habilitado (`tab_profissional_tipo_percentual`) + dados de disponibilidade (`sqlDadosDisponibilidade` + `avaliarDisponibilidade` em `lib/clinica/disponibilidade.ts`; regra: exceção do dia > grade semanal > pausas). Recusa com **422** e a razão em `erro` (tipo ausente, tipo não habilitado, fora do expediente...).
2. **`WITH ins AS (INSERT ... SELECT ... WHERE NOT EXISTS (conflito) RETURNING *) SELECT <colunas da lista>`** — devolve `{ id, agendamento }` no formato de `AgendamentoListItem`. 0 linhas = **409**. As colunas/joins da lista ficam em `lib/clinica/agendamento-lista.ts`, **compartilhadas com o GET** — alterar o item da lista é num lugar só.

**⚠ A guarda de conflito no INSERT REDUZ a janela de corrida, não a elimina.** Em READ COMMITTED dois INSERTs realmente simultâneos ainda podem passar no `NOT EXISTS` (nenhum enxerga o outro não commitado). Fechar de vez = constraint `EXCLUDE USING gist` parcial (`status NOT IN ('CANCELADO','FALTOU')`, exige `btree_gist` e checar sobreposições já existentes) ou advisory lock numa transação (+2 idas). **Não feito**; o PUT também não fecha (o `FOR UPDATE` trava só a própria linha).

**Tipo de atendimento só se for habilitado pro profissional (aba "Atendimentos", §25) — agora também no servidor:** `lib/clinica/tipo-habilitado.ts` (`MSG_TIPO_NAO_HABILITADO`, `profissionalRealizaTipo`). O **PUT só revalida quando o tipo OU o profissional mudam** — reagendar só o horário de um agendamento antigo cujo tipo foi desabilitado depois continua permitido (o `NovoHorarioModal` reenvia o corpo inteiro). `tipo_id` é obrigatório no POST; o schema zod segue opcional pro PUT/legado.

**Regras de código a manter:**
- **Fuso:** o horário local vem do SQL pelo fuso da **sessão do banco** (`America/Sao_Paulo` hoje), o mesmo pressuposto do resto do sistema (filtros de data da agenda, fechamento). **Não hardcodar fuso no código** — é multi-tenant; se entrar cliente em outro fuso, o certo é fuso por empresa.
- `sqlDadosDisponibilidade(dataExpr)` **concatena** `dataExpr` no SQL: só passar expressão escrita no código (com placeholders `$N`), nunca texto vindo de requisição.
- `GET /profissionais/[id]/disponibilidade` continua existindo pra consulta avulsa (valida id, data e horas); o modal **não** chama mais.

**Front:**
- `AgendamentoModal`: `setSaving(true)` desde o clique (antes a checagem de disponibilidade rodava sem nenhum indicador); `onSaved(agendamento?)` entrega o item criado; `carregado` evita mostrar tipos da abertura anterior enquanto a config dos profissionais recarrega; o tipo já gravado só é injetado no dropdown ao **editar**, nunca num lançamento novo.
- Agenda (`page.tsx`): `aoSalvarAgendamento` insere o item no estado (grade do período, `agsMes`, aba Confirmar) sem refazer as 3 listas; sem item (editar/excluir/reagendar) cai em `recarregarAgenda` (aba Confirmar só recarrega se estiver aberta — ela já recarrega ao abrir). `carregarDiasIndisponíveis` saiu de dentro de `carregar()`: só roda ao mudar período/profissional e no botão Atualizar.
- `tipos-agendamento?limit=100`: a rota pagina em 50 por padrão e cortaria tipos em silêncio; o teto da rota é 100 — passando disso, precisa paginar de verdade.

**Medido (dev → banco remoto, RTT ~15 ms):** validação 20 ms + INSERT 34 ms. O pool descarta conexão ociosa após 30 s (`idleTimeoutMillis`), então a 1ª ação depois de uma pausa paga conexão nova (~75 ms local, mais em produção) — **não alterado**: subir isso mexe no total de conexões do Postgres compartilhado, é decisão à parte.

**Pendências conhecidas (não corrigidas):** `paciente_id`/`categoria_id` do POST não são validados por empresa (pré-existente); `regraRepasse` ainda faz 1 query por item no recebimento; `scripts/run-migrations.js` tem a **senha do admin do banco escrita no arquivo (e no histórico do git — rotacionar)** e **derruba todas as tabelas** — nunca usar pra aplicar migração nova: aplicar o `.sql` avulso com um script que leia as credenciais do `.env.local`.

---

## 31. Fechamento Diário: relatório impresso "Pacientes pelo tipo de atendimento" (2026-09-18/19)

Botão **"Imprimir relatório"** no cabeçalho de `app/(erp)/gerencial/fechamento-diario/page.tsx` → modal (período de/até começando no dia da tela, médico, categoria, **"Agrupar por médico"** marcado por padrão) → janela de impressão **compacta: A4 retrato (agrupado) / A4 paisagem (lista única)**. Baseado no relatório do sistema anterior do cliente (foto de referência: título "Emissão de Relatórios / Pacientes pelo tipo de atendimento", filtros Médico/Categoria/Período, colunas Paciente / Telefone / Categoria / Dt. Visita / Médico / Vlr. Pagar / Vlr. Pago / Atendimento) **+ a coluna "Forma de Pgto" e sem a coluna Telefone** (removida a pedido do cliente em 2026-09-19; a rota nem devolve mais o telefone).

**Fluxo:** clique em "Imprimir" no modal → `window.open` **imediato** (antes do fetch, senão o navegador bloqueia como pop-up) com "Gerando relatório..." → `GET /api/gerencial/fechamento-diario/relatorio` → `gerarHtmlRelatorioAtendimentos(itens, opções)` → `document.write` na janela → `window.print()` no `onload`. Erro ou dia sem atendimento: a janela é fechada e a mensagem aparece no modal.

> **Base compartilhada (2026-09-19):** helpers (`esc`, `brl`, `logoSegura`, `paraCss`...), o CSS (`cssBase`), o cabeçalho, os chips de filtro e a etiqueta de forma de pagamento moram em `components/gerencial/relatorioImpressaoBase.ts`; a validação de período/ids e a forma de pagamento da rota em `lib/gerencial/relatorio-fechamento.ts`. Existe um 2º relatório que usa a mesma base: §33. A extração foi verificada com HTML **byte a byte idêntico** (36 combinações) e resposta de API idêntica (6 chamadas) — repita essa comparação se mexer na base.

### Onde mexer para cada tipo de ajuste

| Quero mudar... | Mexa em |
|---|---|
| **Adicionar/tirar coluna** | rota (`SELECT` + mapeamento em `itens`) → `ItemRelatorioAtendimento` → `linhaItem` e `<thead>` → larguras `W` (têm que somar 100%) → `totalColunas` / `colunasAntesValores` e os `colspan` das linhas de total/grupo |
| **Quem entra / de onde vêm os valores** | `WHERE` e `SELECT` de `app/api/gerencial/fechamento-diario/relatorio/route.ts` |
| **Visual** (fonte, margens, cores, etiquetas) | `cssBase()` em `components/gerencial/relatorioImpressaoBase.ts` — **vale para os DOIS relatórios (§33)**; confira os dois. Larguras (`W`) ficam em cada módulo |
| **Filtros do modal** | `components/gerencial/RelatorioAtendimentosModal.tsx` **e** a validação na rota |
| **Orientação/papel** | const `papel` no início do `<style>` (agrupado = `A4 portrait`, lista única = `A4 landscape`) **e** o `W` de cada modo |
| **Novo tipo de pagamento com cor própria** | `CLASSE_FORMA` + classe `.f-*` no `<style>` |

### Regras de negócio

- **Quem entra:** status `AGUARDANDO`/`ATENDIDO` **ou** com recebimento `PAGO` (mesmo `FALTOU`) — assim a soma de "Vlr. Pago" **confere com o "Total Recebido" do Fechamento** (conferido dia a dia, 18/18). Sem o "ou pago", o pagamento de quem faltou sumiria do relatório e continuaria no fechamento. Pagamento **a prazo conta como pago** (mesma regra do fechamento, §3).
- **Vlr. Pago** = `total_recebimento` (0 se não pagou). **Vlr. Pagar** = `valor_original` gravado no recebimento; sem recebimento, o **valor de tabela atual** do tipo pra categoria (`COALESCE(atc.valor, tp.valor)` — pode diferir do preço da época do atendimento). Retorno sai R$ 0,00 / R$ 0,00.
- **Forma de pagamento** = `tab_condicao_pagamento.descricao` do recebimento (PIX, DINHEIRO, VISA DEBITO...); **crédito parcelado** acrescenta `Nx` de `tab_venda_cartao.qtd_parcelas` (`VISA CREDITO 3x`); a prazo já vem na descrição (`PARCELADO 6X`). Sem pagamento: `Pendente` (há valor a pagar) ou `-` (retorno). O item da API traz `pago`, `forma_pagamento` e `tipo_pagamento` (o tipo só escolhe a cor da etiqueta).
- **Agrupado:** faixa por médico (nome completo), subtotal por médico, TOTAL GERAL e, com 2+ médicos, "Resumo por médico" no fim; a coluna Médico some (o nome está na faixa). **Desmarcado:** lista única com a coluna Médico (sem o título DR./DRA.) e TOTAL GERAL.
- Datas com `TO_CHAR` no SQL (memória "pg DATE precisa de TO_CHAR"). **Sem telefone** (coluna removida a pedido do cliente; é dado pessoal que o relatório não precisa).
- **Rota:** valida datas (YYYY-MM-DD, fim ≥ início, máx. **366 dias**), ids inteiros positivos (senão 400), teto de **5.000 linhas** (422); devolve `itens` + `empresa_nome` / `empresa_logo` / `emitido_por`.

### Decisões de design — não reverter sem o cliente pedir

- **O objetivo é caber o máximo de atendimentos por página.** Topo numa faixa só (logo pequena | título | emissão), **4 filtros numa linha pequena** (Médico, Categoria, Período, Agrupamento) e **nada entre o filtro e a grade**.
- Os **cartões-resumo** (atendimentos, pagamentos registrados, total a pagar, total pago) e o **"Resumo por forma de pagamento"** foram **removidos de propósito** a pedido do cliente. Os totais ficam nos subtotais/TOTAL GERAL e, agrupado com 2+ médicos, no "Resumo por médico" (só no fim).
- **Papel por modo:** **agrupado = A4 retrato** (sem a coluna Médico são 7 colunas e a página tem ~46% mais altura); **lista única = A4 paisagem** (com a coluna Médico, no retrato "JOSE VICENTE TONIN / JUNIOR" e "CONSULTA / CARDIOLOGICA" quebram em 2 linhas e o ganho some — medido: 34 linhas/página, igual à paisagem antiga). **Retrato na lista única foi tentado e descartado.**
- Fonte **7,4 pt**, linhas justas (`padding` 1,4 px), `table-layout: fixed`, margens 0,8 / 0,8 / 1,15 cm.
- **Medido** (342 linhas, contra o layout paisagem com telefone): agrupado **38 → 49 linhas/página (+29%)**; lista única **34 → 38 (+11%)**. (Histórico: antes do layout compacto eram 21 e 16.) **Armadilha:** na lista única, nome de médico quebrado em 2 linhas dobra a altura da linha — a coluna Médico precisa de ~17,5% da largura (só isso levou a lista de 24 → 35). **Mexeu em larguras (`W`) ou fonte? Refaça a medição.**
- **Totais grandes (retrato):** as colunas Vlr. Pagar/Pago são estreitas (10,5%) e o TOTAL GERAL é negrito — na 1ª versão saiu "R$ 6.500,00R$ 6.500,00" (colado). A fonte dos totais/subtotais agora **encolhe conforme o maior valor** (`fsTotais`, 7,6 → 6,2 pt); testado sem estouro até R$ 1,5 milhão. Se mexer nas larguras de valor, refazer esse teste (checar `scrollWidth > clientWidth` nas células `.num` e nas linhas `total`/`subtotal`).
- A etiqueta de forma de pagamento **pode quebrar em 2 linhas** (raro, ex.: `VISA CREDITO 3x`) em vez de vazar pra coluna do lado (`.pill` sem `nowrap`).

### Segurança do HTML (manter)

- **Todo texto vindo do banco passa por `esc()`**; texto que vai dentro de string CSS (rodapé `@bottom-left/@bottom-center`) passa por `paraCss()` (só `[\p{L}\p{N} .,:;-/()|]` — nada de aspas, `<` ou `\` que fechariam a string ou a tag `<style>`); a logo só é aceita se for data URL de imagem (`logoSegura`); a etiqueta usa **classe fixa** (`CLASSE_FORMA`), **nunca texto do banco em `class`**.
- Rodapé "Emitido em ... por ... | Período ..." e "Página X de Y" ficam **nas margens da página** (`@page { @bottom-left/@bottom-center/@bottom-right }`, Chrome/Edge ≥ 131). **Não usar `position: fixed` no rodapé**: repete em toda página mas sobrepõe a última linha da tabela. Em navegador sem suporte o rodapé simplesmente não sai; o resto não muda.

### Receita para ajustar e testar (sem abrir impressora)

1. **Servidor:** use o `next dev` do usuário se já estiver de pé (porta 3000) e só faça chamadas de leitura. **Não suba um segundo `next dev` no projeto** (§32). Valide tipos com `npx tsc --noEmit`, nunca `next build` com dev ativo.
2. **Gerar o HTML sem a tela:** transpile `relatorioAtendimentosPrint.ts` com `typescript.transpileModule` + `new Function('module','exports', js)` e alimente com os `itens` de `GET /api/gerencial/fechamento-diario/relatorio?inicio=..&fim=..`. Tire `<script>window.onload...print</script>` antes de renderizar.
3. **Ver o resultado:** Chrome headless `--screenshot --window-size=1123,794` (A4 paisagem a 96 dpi = 1123×794 px; retrato = 794×1123); adicione `body{padding:30px 34px 44px}` pra simular as margens. A captura **não mostra o rodapé** das margens (ele funciona na impressão real — ver "Limites conhecidos"); pra ver a página exatamente como sai, peça ao usuário o PDF impresso.
4. **Medir capacidade por página:** Playwright `page.setContent(html)` + `page.pdf({ preferCSSPageSize: true })` e contar `/Type /Page` no buffer (`/\/Type\s*\/Page[^s]/g`), com **300+ linhas** (repita os itens reais). Compare com a versão anterior via `git show HEAD:components/gerencial/relatorioAtendimentosPrint.ts`. Referência atual: agrupado 40, lista 35 linhas/página.
5. **Fluxo real:** Playwright com `channel: 'chrome'`: clicar "Imprimir relatório", preencher as datas, `ctx.waitForEvent('page')` pro popup e checar `.filtro`, `thead th`, `tr.total`. **Não fixe totais no teste** (o banco é vivo e muda): confira "soma de Vlr. Pago do relatório = Total Recebido do fechamento" dia a dia.
6. **Escape:** teste com nome de paciente `<script>alert(1)</script>` e atendimento `<img src=x onerror=alert(2)>` — têm que sair como texto.

### Limites conhecidos

- **Conferido em impressão real** (PDF gerado pelo cliente no Chrome, 2026-09-19, período 01/09–19/09, 13 atendimentos agrupados; layout da época: paisagem, com Telefone): A4 em 1 página, filtros numa linha, etiquetas e cores impressas, sem sobreposição, e **rodapé nas 3 posições** — esquerda "Emitido em ... por ... | Período ...", centro nome da clínica, direita "Página 1 de 1". Os totais do PDF batem com a API e com a soma do Total Recebido do fechamento. Pela altura das linhas no PDF, cabem ~38 linhas/página no agrupado (medido: 40).
- **Ainda não visto em impressão real:** o **retrato** do agrupado e a remoção do Telefone (2026-09-19 — só por captura de tela e contagem de páginas) e relatório de **várias páginas** (o PDF de exemplo tem 1 página) — cabeçalho da grade repetido a cada página, grupo de médico atravessando a quebra, "Página X de Y" com Y > 1. O ambiente de teste não rasteriza PDF, então isso só foi inferido pelo CSS e pela contagem de páginas.
- 7,4 pt é pequeno; se o cliente reclamar, subir a fonte e **refazer a medição** (cabe menos linha por página).
- A logo (~200 KB em base64) viaja em toda geração; aceito por ser uso eventual.
- Teto de 366 dias / 5.000 linhas na rota.

---

## 32. Fechamento Diário: análise de desempenho das buscas (2026-09-19)

**Resultado: buscas saudáveis; 1 defeito real de tela corrigido + 3 ajustes.**

**Medido** (dev → banco remoto, RTT ~15 ms; 59 agendamentos / 10 recebimentos):
- Consulta principal do dia (`GET /api/gerencial/fechamento-diario`): execução **0,54 ms** (planning 2,7 ms). Com `enable_seqscan=off` o plano usa `idx_ag_data (empresa_id, data_hora_inicio)` + `idx_rc_agendamento` — com a tabela grande o filtro do dia continua por índice; hoje o planner faz seqscan só porque a tabela é minúscula (normal, não é problema).
- HTTP (warm): **~70 ms → ~43 ms** depois de rodar as 2 consultas da rota em `Promise.all`. O relatório impresso leva ~70 ms, mas a resposta pesa ~206 KB (≈200 KB é a logo em base64) — aceito, uso eventual; se virar problema, guardar a logo no cliente entre relatórios.
- Índices conferidos, nada faltando: `tab_agendamento` (`idx_ag_data`, `idx_ag_profissional`…), `tab_recebimento_consulta` (`idx_rc_agendamento`, `idx_rc_data`…), `tab_fechamento_caixa_diario` (unique empresa+data).

**Defeito corrigido — "só a última resposta vale" (corrida de respostas):** clicando rápido entre dias, a resposta lenta de um dia anterior chegava depois e sobrescrevia o estado: a tela mostrava agendamentos/totais de 27/08 (11) com o seletor em 28/08 (2) — e "Fechar caixa do dia" agiria sobre a data do seletor. Reproduzido com Playwright (`page.route` atrasando o dia A). Correção em `page.tsx`: `buscaAtual` (ref com id sequencial + `AbortController`) cancela a busca anterior e ignora qualquer resposta que não seja da última; **erro (HTTP ≠ 200 ou queda) limpa `dados` e mostra aviso com "Tentar novamente"** em vez de manter os números do dia anterior; "Fechar/Reabrir caixa" ficam desabilitados enquanto `loading`. **Padrão a seguir em toda tela que busca a partir de seletor de data/filtro.** A tela de Agendamento (`carregar` em `app/(erp)/clinica/agendamento/page.tsx`) usa o mesmo padrão sem essa guarda — **provavelmente tem o mesmo problema; não foi testado.**

**Outros ajustes:**
- Rota: as duas consultas (fechamento do dia + agendamentos) em `Promise.all`. Só o erro `42P01` (tabela `tab_fechamento_caixa_diario` inexistente, migration 51 não aplicada) é tolerado como "dia aberto"; **qualquer outra falha vira 500** — antes o `catch` genérico mostrava como ABERTO um dia que podia estar FECHADO.
- `condicoes-pagamento` só é buscada ao abrir "Corrigir" (1ª vez), não em toda visita (só o admin corrige).
- Sem paginação de propósito: um dia tem dezenas de linhas. O relatório limita 366 dias / 5.000 linhas.

**Como foi testado:** scripts Playwright + Chrome (corrida com resposta atrasada, HTTP 500 + "Tentar novamente", botão travado durante a carga, `condicoes-pagamento` carregada sob demanda) e a conferência "soma do relatório = Total Recebido do fechamento", dia a dia (18/18). **Cuidado ao testar:** não subir um segundo `next dev` neste projeto enquanto o do usuário roda — os dois disputam o `.next` e o segundo trava em "Starting..." (e pode corromper o do usuário); testar contra o servidor que já está de pé, só com chamadas de leitura.


---

## 33. Fechamento Diário: relatório impresso "Exames pelo médico executante" (2026-09-19)

Mesmo desenho do §31, só de **exames**, organizado pelo **médico que executou** e mostrando o **solicitante**. É a **segunda opção** do modal do botão "Imprimir relatório" (radio "Tipo de relatório"; o padrão continua sendo "Pacientes pelo tipo de atendimento", que não mudou). Decisão: **um botão só + seletor no modal** (não uma flag dentro do relatório antigo) porque as colunas, a rota e o critério de quem entra são diferentes — misturar deixaria o relatório antigo cheio de `if`.

**O que é "exame":** coluna **`tab_agendamento_tipo.eh_exame`** (migração `novos/59_tipo_atendimento_eh_exame.sql`, aplicada no hiitcor em 2026-09-19; classificação inicial = tudo que não começa com CONSULTA/RETORNO). Caixa **"É exame"** no cadastro do tipo **e coluna "É exame" na grade** `clinica/tipos-atendimento` (caixa clicável: marca/desmarca **com `confirm()` antes** (mensagem diz o efeito no relatório; cancelar não envia nada — a caixa é controlada pelo estado), depois atualização otimista e desfaz + aviso se o servidor falhar; usa `PATCH /api/clinica/tipos-agendamento/[id]` com **só** `{ eh_exame }`, ramo próprio da rota — o UPDATE geral regrava `valor` e `voa_clinical_type`, então um PATCH parcial com outro campo apagaria esses dois) (`TipoAtendimentoFormPage`; schema `eh_exame` boolean default false; PATCH usa `COALESCE($7, eh_exame)` pra um PATCH parcial não zerar o flag). **Tipo novo de exame = marcar a caixa**, senão ele some do relatório sem aviso. **Outros bancos/clientes: aplicar a 59** — sem a coluna, o cadastro de tipos, a agenda (que lista tipos) e este relatório dão 500.

**Quem é o executante (§22):** no recebimento de exame agendado no "médico da clínica" (placeholder `tab_pessoa.eh_clinica`) a rota de recebimentos **troca** `agendamento.profissional_id` pelo executor e grava o solicitante em `medico_solicitante_id`. Logo: `profissional_id` = executante; `profissional_id` = placeholder ⇒ **executante ainda a definir** (grupo âmbar "Executante a definir", sempre por último, com nota explicativa no rodapé). Exame agendado direto com o médico real já sai no grupo dele. O filtro do modal exclui o placeholder da lista de executantes.

**Arquivos:** rota `app/api/gerencial/fechamento-diario/relatorio-exames/route.ts` (filtros `profissional_id` = executante, `tipo_id` = exame, `categoria_id`; mesmas validações/limites do §31; `tp.eh_exame = true`; mesmo critério de presença/pagamento) · `components/gerencial/relatorioExamesPrint.ts` · seletor no `RelatorioAtendimentosModal.tsx` (rota e gerador escolhidos por `tipo`) · base do §31.

**Layout:** agrupado por executante = A4 **retrato** (8 colunas: Paciente/Categoria/Exame/Solicitante/Dt. Visita/Vlr. Pagar/Vlr. Pago/Forma); lista única = A4 **paisagem** (+ coluna Executante, 9). Subtotal por executante, TOTAL GERAL, "Resumo por médico executante" só com 2+ grupos. Sem coluna de repasse de propósito (não foi pedida e é dado sensível). Larguras `W` somam 100%; Categoria precisa de ~11% no retrato senão "UNIMED RIO VERDE"/"SUS - ACREÚNA" quebram em 2 linhas.

**Como foi testado (padrão a repetir):** (1) HTML sintético (3 executantes + a definir, valores até R$ 1,5 mi, XSS em paciente/solicitante/exame/empresa/logo) renderizado no Chrome: páginas, estouro horizontal, nenhum `alert`; (2) a **SQL real da rota extraída do arquivo** rodada em `BEGIN/ROLLBACK` com dados alterados (exame no placeholder ⇒ a definir; solicitante; tipo com `eh_exame=false` some) — os dados reais ainda não têm exame no placeholder nem solicitante; (3) itens do relatório novo == itens do relatório antigo para o mesmo tipo (8/8 idênticos); (4) Playwright no modal (2 tipos, filtro de exame com 33 opções, sem consulta/retorno, total = API, "Nenhum exame encontrado"); (5) schema + `UPDATE`/`INSERT` do tipo em `ROLLBACK`. **Não** salvar pelo formulário do tipo só pra testar: ele regrava também os valores por categoria (`PUT .../categorias`, vazio vira 0) no banco de produção.

**Ainda não visto em impressão real** (só por captura e contagem de páginas). Possível evolução: resumo por tipo de exame (quantos ECG cada médico fez).

---

## 34. Parâmetro "Permite agendamento retroativo" (implementado 2026-09-23)

**Origem:** a recepção estava com o lançamento de agendamentos atrasado (registrando hoje um atendimento de dias anteriores) e a tela bloqueava criar um novo agendamento com data/hora no passado, obrigando a mudar a data do computador pra contornar.

**Diagnóstico (2026-09-23):** a trava de "não pode ser passado" **sempre foi só de front-end** — `POST`/`PUT /api/clinica/agendamentos` nunca validaram passado (nem `avaliarDisponibilidade`, nem o SQL). Todo o bloqueio estava em `AgendamentoModal.tsx`: comparação `new Date()` no `handleSalvar`, atributo `min` no `<input type="date">` e borda vermelha de aviso na hora início.

**Solução:** flag booleana **por empresa**, `tab_empresa.permite_agendamento_retroativo` (migração `novos/60_permite_agendamento_retroativo.sql`, `DEFAULT false`, aditiva — **já aplicada no `hiitcor`** em 2026-09-23, testada via PATCH ligando/desligando e revertida pra `false` ao final do teste). Escopo decidido com o cliente: só cobre **criação de agendamento novo** (`!isEdit`) — reagendamento continua com a regra antiga (só bloqueia se o usuário mudar ativamente para uma data passada). Sem limite de dias, sem auditoria específica — decisão consciente de manter simples; quem liga/desliga é quem tem acesso à tela de Cadastro > Empresas.

**Arquivos:**
- `lib/validators/empresa.schema.ts` / `types/cadastros.types.ts` — campo `permite_agendamento_retroativo` no schema Zod e na interface `Empresa`.
- `app/(erp)/configuracoes/empresas/[id]/page.tsx` e `app/api/cadastro/empresas/[id]/route.ts` (GET) — coluna incluída no SELECT.
- `app/api/cadastro/empresas/[id]/route.ts` (PATCH) e `app/api/cadastro/empresas/route.ts` (POST) — coluna adicionada **como último campo antes do WHERE/no fim do INSERT**, de propósito, pra não ter que renumerar todos os `$N` existentes (armadilha evitada, não a regra geral do projeto).
- `components/cadastro/EmpresaFormPage.tsx` — checkbox "Permite agendamento com data/horário retroativo" na aba **Principal**, logo abaixo de "Empresa Ativa", com texto explicativo pequeno abaixo.
- **`app/api/clinica/agendamentos/parametros/route.ts` (novo, GET)** — endpoint dedicado que só devolve `{ permite_agendamento_retroativo }`. **Não** foi colocado em `/api/auth/me`: a primeira versão fazia isso e uma revisão de código pegou que `/api/auth/me` é chamado por `usuarios`, `sala-espera`, `fechamento-diario`, `log-auditoria` e `agendamento` — todas pagariam a query extra sem usar o campo, o mesmo anti-padrão que a §19a já tinha corrigido uma vez (lá era a logo, aqui seria esse SELECT). Mesmo princípio do endpoint dedicado de logo (§19a): só quem precisa paga o custo.
- `components/clinica/AgendamentoModal.tsx` — busca `/api/clinica/agendamentos/parametros` junto com profissionais/tipos/categorias (mesmo `Promise.all` da carga inicial ao abrir o modal, `useState permiteRetroativo`). Os 3 pontos de bloqueio (linha do `handleSalvar`, `min` do input de data, borda vermelha da hora início) agora só bloqueiam quando `!permiteRetroativo`.
  - **Armadilha corrigida (revisão de código, mesma sessão):** o `useEffect([open])` reseta `setCarregado(false)` no início mas não resetava `permiteRetroativo` — se o `Promise.all` falhasse (queda de rede) depois de uma abertura anterior bem-sucedida, o `catch` chamava só `setCarregado(true)` e o modal reabria com `permiteRetroativo=true` obsoleto (o componente não desmonta entre aberturas). Corrigido com `setPermiteRetroativo(false)` logo no início do effect, junto do `setCarregado(false)` — restaura o valor seguro (bloqueia retroativo) antes de qualquer fetch, tanto no caminho feliz quanto na falha.

**Como foi testado:** `tsc --noEmit` (sem erros, 2 rodadas — antes e depois da revisão de código); subiu `next dev` isolado 2x (não havia servidor do usuário rodando; derrubado ao final de cada teste), `GET /api/clinica/agendamentos/parametros` confirmando `false` por padrão e `GET /api/auth/me` confirmando que **não** ganhou o campo (reversão correta); `PATCH /api/cadastro/empresas/1` com o payload completo (GET antes, seguindo a regra de full-replace — ver `feedback_no_partial_patch_full_replace_routes`) ligando o flag pra `true`, conferido de volta em `GET empresas/1`, depois **revertido pra `false`** (é a empresa real de produção — `hiitcor`/Instituto Cardiosport — ativar de vez é decisão do usuário pela tela, não do teste). Revisão de código (`/code-review high`) rodada sobre o diff completo — 2 achados reais corrigidos (endpoint dedicado + estado obsoleto no catch), 1 descartado por ser pré-existente e fora de escopo (`dotenv` em `dependencies` no `package.json`, já modificado antes desta sessão).

**Não coberto:** não há teste de UI real do modal (Playwright/browser) confirmando que o campo `data` aceita passado com o flag ligado — só a lógica de bloqueio foi revisada por leitura de código e os 3 pontos condicionados à mesma variável.

**Correção — edição/reagendamento também precisava respeitar o parâmetro (2026-09-23, mesmo dia, achado em uso real):** a primeira versão só liberava a **criação** de agendamento novo (decisão de escopo fechada com o cliente). Na prática, o caso mais comum de "atraso" é justamente **corrigir um agendamento já lançado** (ex: reabrir uma consulta já `ATENDIDO` pra ajustar o horário) — e o bloco `else` (edição) do `handleSalvar` nunca checava `permiteRetroativo`, então o toast "Não é possível reagendar para uma data e horário que já passou" continuava aparecendo mesmo com o parâmetro ligado. Corrigido: a condição de bloqueio na edição ganhou `&& !permiteRetroativo`, mesmo padrão da criação. Conferido que essa é a **única** validação de "data passada" no módulo de agendamento (`grep` por "já passou" no diretório `components/clinica` só retorna `AgendamentoModal.tsx`; a grade de arrastar-e-soltar não tem checagem própria). Confirmado também, direto no banco, que o cliente já tinha ligado o parâmetro (`tab_empresa.permite_agendamento_retroativo = true` pra `hiitcor`) antes de reportar o erro — não era um problema de o parâmetro não estar ativo.

**Revisão de código sobre o fix (2026-09-23) — 1 ajuste aplicado + 1 gap documentado, não corrigido:**
- **Aplicado:** a borda vermelha de aviso na "Hora início" só aparecia em `!isEdit` (herdado da versão original, antes até do parâmetro existir) — então editar pra um horário passado numa empresa com `permiteRetroativo=false` não dava nenhum aviso visual, só o toast de erro ao tentar salvar. Extraído `horaInicioBloqueadaPorPassado` (mesma regra do `handleSalvar`, calculado uma vez por render antes do `return`) e reaproveitado tanto na borda quanto — implicitamente — documentado como a mesma lógica que bloqueia o salvamento, pra não haver duas cópias divergentes da regra.
- **Não corrigido, decisão consciente:** `PUT /api/clinica/agendamentos/[id]` (e o `POST`) **nunca validaram data passada nem leem `permite_agendamento_retroativo`** — isso já era assim antes desta feature inteira (ver diagnóstico do início desta seção: "a trava sempre foi só de front-end"). Ou seja, mesmo com o parâmetro **desligado**, uma chamada direta à API (fora do modal) ainda consegue gravar uma data retroativa. Não é uma regressão desta mudança, é uma característica pré-existente do sistema (não há hoje nenhuma superfície de API pública além do próprio app). Endurecer isso (replicar a regra no servidor) é trabalho futuro, a fazer se/quando pedido — mesmo padrão de outros gaps já registrados neste arquivo (ex: §22, §25) que ficam de propósito fora do escopo da mudança que os revelou.

---

## 35. Bloquear agenda: dia todo ou faixa de horário, pontual (implementado 2026-09-28)

**Origem:** a recepção precisava fechar a agenda de um profissional só em UM dia (médico doente, congresso, saída antecipada) sem mexer na grade semanal fixa. A exceção por data (`tab_agenda_profissional_excecao`, §11 do cadastro de profissional) já existia, mas só era acessível escondida no cadastro da pessoa, e a Visão Dia da agenda **não mostrava** o dia bloqueado (só semana/mês/mini-calendário; o servidor recusava ao salvar).

**Decisão (análise de opções):** botão na barra lateral abaixo de "Consultar Paciente" + faixa de aviso na Visão Dia, ambos abrindo o **mesmo modal** (`BloqueioAgendaModal`). Descartado bloquear clicando na grade (ambíguo: bloqueia o horário ou o dia?, risco de clique acidental). Dois modos no modal:
- **Dia todo** → reaproveita a exceção existente (`nao_atende = true`, `POST /api/clinica/agenda-profissional-excecao`). Nenhum consumidor existente muda.
- **Faixa de horário** → tabela nova `tab_agenda_profissional_bloqueio` (migração `novos/61_bloqueio_horario_agenda.sql`, aditiva, GRANT dinâmico; **aplicada no `hiitcor`** em 2026-09-28). Motivo: a exceção só diz "atende apenas de X a Y" e não consegue fechar um miolo do dia nem várias faixas.

**Regras:** só data de hoje em diante (servidor `422` para passado); profissional obrigatório (sem opção "todos" por enquanto); faixas sobrepostas no mesmo dia/profissional são recusadas (`409`, senão remover uma deixaria o horário preso na outra); `motivo`/`descricao` em MAIÚSCULO; agendamentos já marcados no período **não são cancelados**, o modal só lista quantos são e quais (reagendar/avisar é manual); criar/remover bloqueio e exceção grava em `tab_log_auditoria`.

**Arquivos:** `lib/clinica/disponibilidade.ts` (campo `bloqueios` em `DadosDisponibilidade`, coluna nova em `sqlDadosDisponibilidade`, checagem no fim de `avaliarDisponibilidade` valendo com ou sem exceção de horário especial, então POST/PUT de agendamento e `/disponibilidade` respeitam sem mudar); `profissionais/[id]/proximo-horario` e `horarios-disponiveis` (função `slotBloqueado`, pra não oferecerem faixa bloqueada); `app/api/clinica/agenda-profissional-bloqueio/route.ts` (GET/POST) e `[id]/route.ts` (DELETE); `lib/validators/bloqueio-agenda.schema.ts`; `agenda-profissional-excecao` (POST/DELETE ganharam auditoria + maiúsculas); `components/clinica/BloqueioAgendaModal.tsx` (montado só enquanto aberto: `{aberto && <Modal/>}`, estado inicial vem das props); `app/(erp)/clinica/agendamento/page.tsx` (estados `excecoesDesc`/`bloqueiosRaw`, helper `bloqueioDoSlot`, faixa "Dia bloqueado / Horários bloqueados · Gerenciar" e slots cinza não clicáveis na Visão Dia, slots bloqueados na Semana).

**Como foi testado:** `tsc --noEmit` limpo; contra o banco real (`hiitcor`, data 2027-03-15, profissional 1275): validações (400/422/409), `/disponibilidade` antes/durante/depois, faixa adjacente livre e sobreposta bloqueada, `horarios-disponiveis` sem slot na faixa, `proximo-horario` pulando a faixa, exceção dia todo, DELETE 200/404; tudo removido ao final (tabela com 0 linhas). `/code-review high`: 3 achados meus corrigidos (sobreposição, `profissional_id` NaN no GET, modal carregando com estado da abertura anterior).

**Gaps conhecidos, NÃO corrigidos (pré-existentes, fora de escopo):**
- `avaliarDisponibilidade` **ignora pausas quando há exceção de horário especial** no dia (o código original já retornava antes do loop de pausas), enquanto `horarios-disponiveis`/`proximo-horario` respeitam a pausa nesse caso — POST direto na API aceita horário dentro da pausa nesse dia específico.
- Exceção legada com `nao_atende=false` e horas nulas não valida nenhum horário (a rota atual impede criar).
- Sem teste de UI em navegador: o modal, a faixa e o visual da grade foram validados por `tsc` + leitura + rotas, não por clique real.
- Migração `61` precisa rodar em **cada** tenant antes do deploy: `sqlDadosDisponibilidade` agora referencia a tabela, então `POST/PUT /agendamentos` dá 500 num banco sem ela.

**Ajuste — seletor de horário virou grade clicável/arrastável (2026-09-28, mesmo dia, pedido do usuário):** os dois `<input type="time">` (Das/Até) do modo "Faixa de horário" foram trocados por uma grade de botões — um por slot do `intervalo_min` configurado (grade semanal do dia ou, se houver, o horário especial da exceção) — no mesmo estilo visual do `NovoHorarioModal`. Clique em um botão seleciona aquele slot; arrastar (mousedown + mouseenter + mouseup global) estende a seleção por vários slots contíguos, parando automaticamente antes de qualquer slot já bloqueado ou passado (não pula por cima). Slot com agendamento já marcado fica com borda laranja mas continua clicável (o aviso de "N agendamentos afetados" já existente cobre o caso). `BloqueioAgendaModal` passou a buscar também `/api/clinica/agenda-profissional?profissional_id=X` (grade semanal) pra montar essa grade. Troca de profissional/data limpa a seleção (slots são de outra grade).

**Revisão de código sobre este ajuste — 2 corrigidos, 1 confirmado como falso positivo:**
- **Corrigido:** `POST /agenda-profissional-bloqueio` fazia o SELECT de sobreposição e o INSERT em duas idas separadas ao banco (TOCTOU) — duas requisições concorrentes com faixas sobrepostas conseguiam passar as duas pela checagem antes de qualquer INSERT committar, criando duas linhas presas uma na outra (§ "não fica preso" do texto acima deixava de valer). Trocado pro mesmo padrão do `POST /agendamentos`: o `NOT EXISTS` migrou pra dentro do próprio `INSERT...SELECT...WHERE NOT EXISTS`, então a checagem e a gravação viram uma única operação atômica no banco.
- **Corrigido:** `DELETE /agenda-profissional-excecao/[id]` sempre respondia `200 {ok:true}`, mesmo quando `id` não existia ou era de outra empresa (0 linhas afetadas) — inconsistente com o `DELETE` de bloqueio, que já respondia `404`. Corrigido pra também responder `404` nesse caso; nenhum caller quebra (`BloqueioAgendaModal` já trata `!res.ok`; o `removerExcecao` do cadastro de profissional nunca checou o status, então segue igual).
- **Investigado e descartado (falso positivo):** a revisão apontou que `GET /agenda-profissional-excecao` devolve a coluna `data` sem `TO_CHAR` (viraria objeto `Date` no driver `pg`, e o `BloqueioAgendaModal` comparava com `String(e.data).slice(0,10)`, suspeito de cair na armadilha da memória "pg DATE precisa de TO_CHAR"). Testado direto contra o banco real: `NextResponse.json` já serializa o `Date` pra string ISO **antes** de chegar no fetch do cliente (`Response.json()` do fetch nunca reidrata `Date`), e nesse fuso (Brasil, UTC-3) a meia-noite local vira `T03:00:00.000Z` — ainda dentro do mesmo dia civil, então o `slice(0,10)` bate certo (confirmado com POST+GET+compare real, ida e volta). Ficaria quebrado só num fuso UTC positivo (meia-noite local viraria o dia anterior em UTC) — não é o caso de nenhum tenant hoje. Não alterado; mesmo padrão de `String(e.data).slice(0,10)` que `page.tsx` já usa despreocupadamente hoje.

**Gap novo, NÃO corrigido (achado durante a revisão, pré-existente, fora de escopo):** `addMin()` em `horarios-disponiveis` e `proximo-horario` (`Math.floor(total/60) % 24`) estoura pra `00:00` quando o total passa de 1440 min — um profissional com `hora_fim` tipo `23:30` e `intervalo_min=30` faz o loop de geração de slots nunca fechar (`slotIni` volta pra `00:00`, que é `< hora_fim`, looping infinito até o request estourar timeout). Não é causado por esta mudança (função já existia, duplicada nos dois arquivos); só foi reencontrado porque a revisão passou pelas mesmas funções que ganharam `slotBloqueado`. Corrigir é trabalho futuro, a fazer se pedido.

**Reversão de decisão — "exceção com horário" passou a significar "não atende" (2026-12-14, pedido explícito do usuário):** a decisão original deste §35 (linha 865) foi deliberadamente **não** mudar o significado de "exceção com horário" (`nao_atende=false` + `hora_inicio`/`hora_fim` em `tab_agenda_profissional_excecao`) — mantido como "atende apenas de X a Y" (substitui o expediente do dia) — e criar o "Bloqueio pontual" como feature separada pra "fechar um miolo do dia". Na prática isso gerou confusão: os únicos 2 registros reais desse campo em produção (profissional 1271, "DR. JOSE VICENTE TONIN JUNIOR") foram cadastrados com a intenção contrária — "ele NÃO atende das 11h às 12h (reunião)" — através da tela errada (aba Agenda → Exceções no cadastro da pessoa, não o botão "Gerenciar" da Agenda), e o sistema interpretou ao contrário: tratou como "só atende das 11h às 12h", bloqueando por engano o resto do expediente normal do dia (ex.: 13h–17h30) pra quem tentasse agendar via API, **e** não mostrava nada bloqueado no calendário (a tela só lê `nao_atende` pra decidir se bloqueia o dia, e esse campo era `false`).

O usuário confirmou que a regra que ele quer pra essa tela é: a aba "Exceções (Datas Específicas que não atende)" do cadastro do profissional serve só pra "ele não atende numa data específica" — **dia todo** (checkbox) **ou** um **horário dentro do dia** (campos início/fim) — e que isso precisa **bloquear de verdade** no calendário da Agenda (slot cinza, não clicável) com a observação visível, não só um aviso, pra secretária ver sem precisar adivinhar. Não quis usar o "Bloqueio pontual" pra esse caso (tela diferente, dentro da Agenda, não do cadastro do profissional).

**Mudança feita:** `hora_inicio`/`hora_fim` da exceção (quando `nao_atende=false`) agora significam **bloqueio pontual data+hora dentro do expediente normal** (igual um bloqueio da tabela separada), não mais "janela exclusiva do dia":
- `lib/clinica/disponibilidade.ts`: `avaliarDisponibilidade` — a checagem do intervalo da exceção virou "recusa se o slot pedido *sobrepõe* `[hora_inicio,hora_fim)`" (antes era "recusa se o slot pedido *não cabe dentro*"), e sempre segue depois pra validar grade semanal + pausas do dia (antes, havendo qualquer exceção, pulava os dois). Isso também **resolve de tabela** o gap documentado acima ("ignora pausas quando há exceção de horário especial") — pausas voltam a valer nesses dias. `excecao` ganhou campo `descricao` (pra mensagem de erro, estilo `motivo` do bloqueio) e `sqlDadosDisponibilidade` passou a selecioná-lo.
- `app/(erp)/clinica/agendamento/page.tsx`: novo estado `excecoesFaixaRaw` (populado no mesmo fetch de `agenda-profissional-excecao`, sem chamada nova), que `bloqueioDoSlot` passa a mesclar com `bloqueiosRaw` — a Visão Dia/Semana enxerga a faixa da exceção exatamente como um bloqueio (slot cinza, tooltip, banner "Horários bloqueados" com a descrição). `pausasParaDia` só suprime pausa quando `nao_atende===true` (dia todo), não mais em qualquer exceção.
- `components/clinica/BloqueioAgendaModal.tsx`: `gradeDia` não usa mais o horário da exceção como grade do dia (sempre a grade semanal normal); `statusSlot` passou a tratar o intervalo da exceção como já bloqueado (`jaBloqueado`), pra não deixar escolher um bloqueio sobreposto a ela; textos ajustados ("Não atende X–Y" em vez de "Horário especial X–Y").
- `components/cadastro/PessoaFormPage.tsx`: título da seção virou "Exceções (Datas Específicas que não atende)"; lista do cadastro mostra "Não atende de X às Y" (antes mostrava o intervalo como se fosse o horário de atendimento) e usa sempre a cor de "bloqueado".

**Convivência com o Bloqueio pontual (tab_agenda_profissional_bloqueio, mesmo §35):** continua existindo e funcionando sem nenhuma mudança — as duas tabelas agora são **funcionalmente equivalentes** pro caso "faixa de horário", só acessíveis por telas diferentes (cadastro do profissional → aba Agenda → Exceções; ou Agendamento → Visão Dia → Gerenciar). Não foram unificadas numa tabela só nesta mudança — risco/escopo maior, não pedido.

**Pendente (dado de produção, não mexido sem confirmar com o usuário):** a exceção id 53 (profissional 1271, 2026-12-14, 11:00–12:00, "REUNIÃO COM ALDO") passa a funcionar corretamente com a semântica nova (bloqueia só esse intervalo, resto do expediente normal liberado) — não precisa necessariamente ser apagada/recriada como Bloqueio, a menos que o usuário prefira.

**Não testado em navegador** (mesma limitação do `padroes.md` original desta seção): mudança validada só por `tsc --noEmit` + leitura de código + consulta direta ao banco real (`hiitcor`) confirmando os dados de produção citados acima. Recomendado testar na Visão Dia com o profissional 1271 filtrado, hoje, antes de considerar fechado.

**Revisão pós-implementação (mesmo dia):** conferido 1x cada arquivo que lê `tab_agenda_profissional_excecao` no projeto (nenhum ficou com a semântica antiga) e reaproveitado o `exc` já encontrado no laço principal de `horarios-disponiveis`/`proximo-horario` em vez de buscá-lo de novo a cada slot dentro de `slotBloqueado` (micro-otimização, sem mudar comportamento). `COMMENT ON COLUMN` de `tab_agenda_profissional_excecao` (criado na migration 11 com o significado antigo) corrigido via migration `novos/88_excecao_horario_comentario.sql` (só metadado, sem GRANT necessário) — aplicada no `hiitcor` via `scripts/aplicar_migracao_88.js`, confirmada por consulta direta a `pg_description`. Rodar a mesma migration nos demais tenants que usarem esta tela, se/quando existirem.

## 36. Atendimento direto pela Sala de Espera: prontuário automático, confirmação de finalizar e abertura mais rápida (implementado 2026-09-28)

**Origem:** ao clicar "Atendimento" num paciente da Sala de Espera, o usuário queria cair direto na tela do prontuário (Histórico Clínico) da consulta atual, já em modo de edição — sem passar pela aba Cadastro (irrelevante nesse fluxo) nem precisar clicar em "Preencher prontuário" depois de aberto. Notou também que a abertura estava lenta.

**Decisão — pular Cadastro e abrir editando (não muda o fluxo de `agendamento/page.tsx`, que continua com a aba Cadastro visível):**
- `PacienteCheckInFormModal` ganhou a prop `ocultarCadastro` — esconde a barra de abas e força `aba='Histórico Clínico'` tanto na abertura quanto no fechamento.
- `HistoricoClinico` ganhou a prop `autoEditarAtual` — dispara `iniciarEdicao(agendamentoAtual)` automaticamente assim que o histórico termina de carregar (guard por `useRef`, uma vez por abertura/montagem; não reabre sozinho se o usuário clicar "Cancelar" na edição). O componente virou `forwardRef` expondo `HistoricoClinicoHandle.salvarPendente()` (salva o prontuário em edição no momento, se houver — a dependência `form` no `useImperativeHandle` garante que sempre usa o valor mais atual digitado, não uma versão presa a um render antigo).
- `app/(erp)/clinica/sala-espera/page.tsx` passa as duas props no `<PacienteCheckInFormModal>`.

**Decisão — "Fechar" confirma finalização, com modal próprio (não `window.confirm`):** na aba Histórico Clínico, "Fechar" (e o X do cabeçalho) passou a checar se ainda há finalização pendente (`agendamento` existe, `!ocultarFinalizar`, `status !== 'ATENDIDO'`); se sim, abre `ConfirmarFinalizarModal` (componente local em `PacienteCheckInFormModal.tsx`, overlay + card centralizado no estilo do sistema — ícone/cores `var(--cor-primaria)`, botão de finalizar no mesmo gradiente verde do "Finalizar Atendimento") em vez do `confirm()` nativo do navegador. "Sim, finalizar atendimento" salva o prontuário pendente (`salvarPendente()`) e só depois faz o PATCH `status=ATENDIDO`; "Não, só fechar" fecha sem chamar nenhuma API (mesmo comportamento de antes); clicar fora do card cancela o diálogo sem fechar nem alterar nada. O botão "Finalizar Atendimento" explícito passou a salvar o prontuário pendente também, pra ficar consistente com o "Fechar → Sim".

**Decisão — abertura mais rápida (análise identificou 2 esperas evitáveis, nenhuma era índice/query lenta):**
1. `abrirAtendimento()` em `sala-espera/page.tsx` não espera mais `GET /api/cadastro/pessoas/[id]` (cadastro completo — 35+ colunas: endereço, filiação, dados bancários) antes de abrir o modal. Abre na hora com `{id: ag.paciente_id, nome: ag.paciente_nome, tipo_pessoa: 'F'}` (já disponível no `AgendamentoListItem` da própria listagem) e busca o cadastro completo em segundo plano só pra enriquecer a foto — com guard (`prev.id === ag.paciente_id`) pra não sobrescrever se o usuário já trocou de paciente antes da resposta chegar.
2. `HistoricoClinico.carregar()` (antes 1 `Promise.all` de 7 fetches, `loading` só liberava quando o mais lento terminasse) virou 2 estágios: **1)** agendamentos + prontuários — o que o form de edição precisa, controla `loading`; **2)** receitas / receitas-sistema / atestados / receituários especiais / anexos — disparado logo depois, em background, sem reativar o spinner (só aparecem quando um card é expandido).

**Medido (Playwright headless local, sem tocar dado real — ver "Como foi testado"):** abertura do modal: de "espera o fetch completo da pessoa" → **~60-80ms**. Até o form do prontuário ficar pronto pra uso (fim do "Carregando histórico..."): de **~1,9s → ~0,3-0,9s**. As 7 rotas do histórico, medidas individualmente via listener de `response`, ficaram todas entre 130-450ms — ou seja, o gargalo era a arquitetura da espera (sequencial/tudo-ou-nada), não query lenta ou índice faltando.

**Arquivos:** `components/clinica/PacienteCheckInFormModal.tsx` (prop `ocultarCadastro`; componente `ConfirmarFinalizarModal`; `historicoRef`; `fecharHistorico`/`salvarEFinalizar`/`confirmarFinalizarEFechar`/`fecharSemFinalizar`; X do cabeçalho roteando pra `fecharHistorico` quando `aba==='Histórico Clínico'`); `components/clinica/HistoricoClinico.tsx` (`forwardRef<HistoricoClinicoHandle, Props>` + `useImperativeHandle`; prop `autoEditarAtual`; `carregar()` em 2 estágios; helper `buscar` extraído do corpo de `carregar` pra `useCallback` próprio); `app/(erp)/clinica/sala-espera/page.tsx` (`abrirAtendimento` sem `await` bloqueante antes de abrir o modal, `ocultarCadastro` na chamada do modal, import de `toast` removido por ficar sem uso).

**Como foi testado:** `tsc --noEmit` limpo. Sem servidor de teste isolado — reaproveitado o `next dev` que já estava de pé na 3001 (subiu um durante a sessão, ficou de pé pro usuário depois). UI real via Playwright headless (`node_modules/playwright` do projeto, sem depender de `chromium-cli`) contra `localhost:3001/clinica/sala-espera`: abertura direta sem aba Cadastro, form de edição populado (`autoEditarAtual`), clique em "Fechar" abrindo o `ConfirmarFinalizarModal` (não o `confirm()` nativo — checado via listener de `dialog` que nada disparou), clique fora cancelando sem fechar nada, "Não, só fechar" fechando sem chamar API, "Sim, finalizar" chamando `POST /api/clinica/prontuarios` (com o texto digitado num campo) + `PATCH .../agendamentos/{id} {status:'ATENDIDO'}` — as duas últimas com `page.route()` interceptando e respondendo mockado, pra não alterar dados reais no banco remoto compartilhado (paciente de teste real ficou intacto). Tempos de abertura e das 7 rotas do histórico medidos via listener de `request`/`response` real (sem mock, só leitura).

**Gaps conhecidos, NÃO corrigidos:**
- `agendamento/page.tsx` mantém o fetch bloqueante de `/api/cadastro/pessoas/[id]` antes de abrir o mesmo modal — lá a aba Cadastro é exibida de verdade e precisa do cadastro completo, então a mesma otimização exigiria repensar o form (preencher parcial e mesclar depois) em vez de só copiar o padrão da sala de espera. Não aplicado.
- A análise de performance (subagente dedicado) também achou 3 pontos de banco de impacto menor, não implementados por não serem o gargalo medido: `tab_prontuario_anexo` não tem `paciente_id` direto (resolve por JOIN indireto via `tab_agendamento`, migração `47_prontuario_anexo.sql` só indexou por `agendamento_id`); `SELECT *` em `app/api/clinica/prontuarios/route.ts` e `app/api/clinica/receitas/route.ts` traz os campos de texto longos mesmo pra listagem resumida; `/api/clinica/agendamentos?paciente_id=...` no histórico usa `limit=500` fixo sem paginação (paciente com histórico muito extenso listaria tudo de uma vez).

## 37. Trava de valor no recebimento da clínica (implementado 2026-09-29)

**Origem:** paciente IRIS CRUVINEL DOS REIS pagou um TESTE CARDIOPULMONAR (TCP) — tabela R$800,00, categoria PARTICULAR — mas o recebimento (`tab_recebimento_consulta` id 209, agendamento 226) foi gravado com `valor_original=800`, `valor_desconto=0`, `valor_recebido=500`, `total_recebimento=500`. Faltaram R$300,00 a receber, sem nenhum desconto registrado explicando a diferença. Causa raiz: no `RecebimentoModal`, o campo "Valor Recebido" era um `<input>` livremente editável — pré-preenchido com o valor de tabela, mas sem nenhuma validação impedindo o operador de digitar por cima um valor menor sem passar pelo campo "Desconto". O backend (`POST /api/clinica/recebimentos`) confiava cegamente em qualquer `valor_original`/`total_recebimento` enviado pelo front, sem checar consistência aritmética nem o preço real cadastrado.

**Decisão — travar em duas camadas (front trava a digitação, backend trava o dado):**
- **Front (`components/clinica/RecebimentoModal.tsx`):** o campo "Valor Recebido" deixou de existir como input editável. Virou "Valor da Consulta (tabela)", somente leitura, sempre igual a `getValorBase(ag)` somado entre os agendamentos do lote (`valorBase`, derivado — não é mais `form.valor_recebido` em state). A única forma de reduzir o valor cobrado passou a ser o campo "Desconto" (já existia, agora é o único caminho). `handleSalvar` valida `valorBase > 0` e `totalComAjustes > 0` antes de montar o payload. O rateio de desconto/acréscimo entre múltiplos agendamentos do mesmo recebimento passou a dar o resto pro último item (mesmo padrão já usado no rateio de parcelas a prazo em `route.ts`), pra soma dos itens bater exatamente com o valor digitado mesmo após arredondar cada item pra centavos (antes, arredondar cada item proporcional podia deixar a soma 1-2 centavos errada).
- **Backend (`app/api/clinica/recebimentos/route.ts`, `POST`):** validação por item, antes de abrir a transação: (1) todo campo numérico do item precisa ser `number` finito — rejeita 400 em vez de deixar `.toFixed()`/cálculo explodirem em 500; (2) `valor_desconto`/`valor_acrescimo` não podem ser negativos; (3) `total_recebimento` não pode ser `<= 0` quando `valor_original > 0` (bloqueia desconto maior OU IGUAL ao valor da consulta — fecha também o caso de um item pequeno num lote arredondar pra R$0,00 e ainda ser gravado como PAGO); (4) `valor_recebido` precisa ser exatamente igual a `total_recebimento` (são o mesmo número desde que o campo "Valor Recebido" virou derivado no front — um payload adulterado que descole os dois é rejeitado); (5) `total_recebimento` precisa bater com `valor_original - valor_desconto + valor_acrescimo` (tolerância de 2 centavos, absorve arredondamento de rateio). Depois de abrir a transação, mais uma trava por item: `valor_original` enviado precisa bater com o preço real cadastrado pro tipo/categoria do agendamento (`COALESCE(atc.valor, tp.valor)` de `tab_agendamento_tipo`/`tab_agendamento_tipo_categoria`, à vista ou a prazo conforme a condição de pagamento) — se divergir (preço mudou no cadastro entre abrir a tela e confirmar, ou payload adulterado), rejeita com 409 pedindo pra atualizar a página. Essa trava é a que realmente fecha o buraco: nenhum client (front, curl, script) consegue mais gravar um `total_recebimento` que não reconcilie com o preço de tabela sem passar por um `valor_desconto` explícito e auditável.
- **Decisão consciente, não implementada:** motivo/observação obrigatória quando há desconto foi cogitado e descartado a pedido do usuário — desconto continua livre, só precisa reconciliar com o preço de tabela.

**Arquivos:** `app/api/clinica/recebimentos/route.ts` (validação numérica + trava de preço de tabela, reordenado pra buscar `tab_condicao_pagamento` antes do loop de itens, já que a trava de preço precisa saber se é à vista ou a prazo); `components/clinica/RecebimentoModal.tsx` (campo `valor_recebido` removido do `FormRecebimento`/state, `valorBase` derivado, rateio com resto no último item, `round2` local).

**Como foi testado:** `tsc --noEmit` limpo. Testado contra o `next dev` já rodando na 3001 (banco real remoto) só com requisições que falham ANTES de qualquer INSERT (erro de validação préBEGIN, ou 404/409 logo após BEGIN seguido de ROLLBACK) — confirmado: total divergente sem desconto rejeitado, desconto maior que o valor original rejeitado, item zerado (desconto == valor_original) rejeitado, `valor_recebido` diferente de `total_recebimento` rejeitado, payload com campo não-numérico rejeitado (400, não 500), `valor_original` adulterado pra um valor diferente do cadastrado rejeitado (409, "mudou desde que a tela foi aberta"), e um desconto legítimo (800 - 300 = 500) passando por todas as validações até falhar só na condição de pagamento fake usada de propósito pra não persistir nada. Nenhum registro real foi criado ou alterado durante os testes — inclusive porque, entre uma sessão de trabalho e outra, o usuário já usou o fluxo corrigido pra reclassificar o recebimento real da IRIS CRUVINEL DOS REIS (novo `recebimento_id`, `valor_desconto=300` gravado explicitamente), confirmando a trava em uso real.

**Gaps conhecidos, NÃO corrigidos:**
- A trava de preço de tabela só roda quando `valorTabela > 0` (tipo/categoria com preço cadastrado). Um tipo de atendimento sem preço configurado (`tab_agendamento_tipo.valor` e `tab_agendamento_tipo_categoria.valor` ambos nulos) não tem `valor_original` validado contra nada no backend — mas na prática o front já bloqueia esse caso antes de chegar na API (`valorBase <= 0` impede confirmar o recebimento pela tela). Só um client direto (curl/script) contornaria isso hoje.
- A tolerância de 2 centavos na conferência aritmética/preço de tabela vale igual pra lote de 1 item só (onde não há erro de arredondamento de rateio pra absorver) — em teoria dá pra gravar `valor_original` até 2 centavos abaixo da tabela sem nenhum `valor_desconto`. Impacto financeiro irrelevante (centavos), não vale a complexidade de diferenciar a tolerância por tamanho de lote.
- `valor_desconto` maior que `valor_original` sozinho não é bloqueado quando `valor_acrescimo` compensa o suficiente pra manter `total_recebimento > 0` (ex.: desconto 44 num item de 40, com acréscimo 8 cobrindo a diferença) — cenário exige o operador digitar desconto E acréscimo grandes ao mesmo tempo no mesmo lote, não acontece por engano na prática; o valor total recebido continua correto, só o campo `valor_desconto` isolado fica semanticamente estranho nesse caso raro.
- `valor_recebido` e `total_recebimento` gravados em `tab_recebimento_consulta` passaram a ser sempre idênticos (antes `valor_recebido` podia representar a parcela bruta pré-desconto, quando o operador editava o campo removido). Não afeta registros antigos nem os relatórios existentes (`reclassificar/route.ts` só copia os dois campos, não deriva nada da diferença entre eles), mas qualquer relatório futuro que calculasse "desconto aplicado" como `valor_original - valor_recebido` em vez de usar `valor_desconto` direto vai dar zero pra recebimentos novos.

## 38. Desconto aplicado visível no grid e nos relatórios do Fechamento Diário (implementado 2026-09-29)

**Origem:** consequência direta de [[37]] — depois de travar o registro do desconto no recebimento, o valor ficava gravado em `tab_recebimento_consulta.valor_desconto` mas invisível nas duas telas onde o gestor confere o dia: o grid "Agendamentos do Dia" do Fechamento Diário e os dois relatórios impressos que saem dele.

**Decisão — mesma coluna "Desconto" nos três lugares, sempre derivada de `valor_desconto`, nunca recalculada:**
- **Grid do Fechamento Diário** (`app/(erp)/gerencial/fechamento-diario/page.tsx` + `app/api/gerencial/fechamento-diario/route.ts`): rota GET passou a trazer `rc.valor_desconto` junto com os demais campos do recebimento (repassa direto, sem transformação — o objeto de cada linha já vai inteiro pro JSON de resposta). Coluna nova "Desconto" entre "Valor" e "Repasse", cor âmbar (`var(--cor-aviso)`), mostra o valor só quando pago e `> 0`, senão "—".
- **Relatório "Pacientes pelo tipo de atendimento"** (`relatorio/route.ts` + `relatorioAtendimentosPrint.ts`) **e "Exames pelo médico executante"** (`relatorio-exames/route.ts` + `relatorioExamesPrint.ts`): mesmo padrão nos dois — rota soma `rc.valor_desconto` no SELECT, item ganha `valor_desconto: pago ? Number(r.valor_desconto) || 0 : 0`. Coluna "Desconto" entre "Vlr. Pagar" e "Vlr. Pago" (lê como uma conta: tabela → desconto → pago), célula em branco quando 0 (evita "R$0,00" repetido em toda linha num relatório denso) mas com classe `.desconto` (âmbar, `#93540A` — cor nova em `relatorioImpressaoBase.ts`, compartilhada pelos dois relatórios) quando `> 0`. Linhas de subtotal/total e o quadro de resumo por médico/executante sempre mostram o valor (mesmo R$0,00), inclusive o total geral — é informação válida ("nenhum desconto no período"), não erro de renderização. Larguras de coluna redistribuídas nos 4 layouts (paisagem/retrato × atendimentos/exames) pra caber a coluna nova somando 100% — conferido por script.
- Escolha de escopo (perguntado ao usuário): desconto entra nos DOIS relatórios, não só no que abre selecionado por padrão — mesma estrutura Vlr. Pagar/Vlr. Pago nos dois, seria inconsistente mostrar num só.

**Arquivos:** `app/api/gerencial/fechamento-diario/route.ts`, `app/(erp)/gerencial/fechamento-diario/page.tsx`, `app/api/gerencial/fechamento-diario/relatorio/route.ts`, `app/api/gerencial/fechamento-diario/relatorio-exames/route.ts`, `components/gerencial/relatorioAtendimentosPrint.ts`, `components/gerencial/relatorioExamesPrint.ts`, `components/gerencial/relatorioImpressaoBase.ts` (classe `.desconto`).

**Como foi testado:** `tsc --noEmit` limpo. `GET /api/gerencial/fechamento-diario?data=2026-09-29` e `GET /api/gerencial/fechamento-diario/relatorio?inicio=2026-09-29&fim=2026-09-29` contra o `next dev` real (só leitura) confirmando que o recebimento da IRIS CRUVINEL DOS REIS (ver [[37]]) aparece com `valor_desconto=300`/`valor_pagar=800`/`valor_pago=500` nos dois. Larguras de coluna dos 4 layouts de relatório somadas via script Node, todas fechando em 100%. Geração do HTML impresso em si (`gerarHtmlRelatorioAtendimentos`/`gerarHtmlRelatorioExames`) não foi aberta num navegador real nesta sessão — validada só por leitura de código e pelos dados de entrada.

## 39. Correção da trava de preço de tabela: `tipo` (V/P) ≠ `tipo_pagamento` (implementado 2026-09-30)

**Origem:** consequência de um bug introduzido em [[37]]. Operador tentou receber uma consulta com desconto usando a condição "UNIMED EXTERNA" (cartão de crédito parcelado) e a API rejeitou com 409 "Valor da consulta mudou desde que a tela foi aberta", mesmo sem nenhuma alteração de preço — falso-positivo bloqueando um recebimento legítimo.

**Causa raiz:** `tab_condicao_pagamento` tem duas colunas independentes: `tipo` (`'V'` à vista / `'P'` parcelado — decide qual preço usar, `valor` ou `valor_prazo`, regra já documentada na seção "Valor por condição de pagamento") e `tipo_pagamento` (`dinheiro`/`debito`/`credito`/`pix`/`a_prazo` — decide o fluxo financeiro: gera título ou movimento de caixa/banco). O front (`RecebimentoModal.getValorBase`) sempre usou `tipo` corretamente pra escolher o preço. A trava de preço adicionada em [[37]] (`app/api/clinica/recebimentos/route.ts`) usou por engano `tipo_pagamento === 'a_prazo'` pra essa mesma decisão. As duas colunas divergem justamente nas condições de cartão parcelado (`tipo='P'`, `tipo_pagamento='credito'` — ex.: VISA CREDITO, UNIMED RV, UNIMED EXTERNA): o front mandava o preço "a prazo" (`valor_prazo`, mais caro) e o backend comparava contra o preço "à vista" (`valor`, mais barato), rejeitando qualquer recebimento nessas condições.

**Correção:** `route.ts` passou a buscar também `cp.tipo` no SELECT de `tab_condicao_pagamento` e usar `isParcelado = condRows[0].tipo === 'P'` (em vez de `isAPrazo`) só pra decidir `valorTabela` (preço de referência da trava). `isAPrazo` (`tipo_pagamento === 'a_prazo'`) continua intacto pra decidir o fluxo financeiro (título x movimento) — são decisões diferentes que não devem compartilhar a mesma variável, mesmo tendo sido confundidas uma vez.

**Como foi verificado:** consulta somente leitura no banco real confirmou o cenário — 3 condições ativas com `tipo='P'` e `tipo_pagamento≠'a_prazo'` (VISA CREDITO, UNIMED RV, UNIMED EXTERNA) e várias categorias com `valor ≠ valor_prazo` (ex.: CONSULTA CARDIOLÓGICA 450×500, POLISSONOGRAFIA 400×550) — e que nenhuma condição tem `tipo_pagamento='a_prazo'` com `tipo≠'P'` (não existe combinação que a correção deixaria de cobrir). `tsc --noEmit` limpo. Nenhuma escrita feita no banco durante a verificação.

**Arquivos:** `app/api/clinica/recebimentos/route.ts`.

## 40. Campo de texto expansível em modal no prontuário (implementado 2026-09-30)

**Origem:** na edição do prontuário (`HistoricoClinico.tsx`), os campos de texto (Queixas, HDA, Exames, Diagnóstico, Medicação, Outras Condutas etc.) são `<textarea rows={2}>` — em consultas com texto longo (ex.: resultado de múltiplos exames complementares) o médico precisava rolar dentro de uma caixa pequena, difícil de revisar.

**Decisão:** `CampoEdit` (componente interno de `HistoricoClinico.tsx`, reusado nos ~10 campos do formulário) ganhou um botão "Expandir" ao lado do rótulo, só nos campos `area` (textarea — não aparece em Peso/IMC/Pressão, que são `<input>`). O botão abre um modal (até 880px, 85vh) com uma textarea grande ocupando quase toda a área, seguindo o mesmo padrão visual dos outros modais do sistema (header na cor primária, X fecha, Esc fecha). Edição no modal usa um rascunho local (`draft`) — só grava no formulário (`onChange`) ao clicar "Aplicar"; "Cancelar"/Esc descarta.

**Arquivos:** `components/clinica/HistoricoClinico.tsx` (`CampoEdit`, ~linha 179).

## 41. Relatório de Indicação de Pacientes (implementado 2026-10-01)

**Origem:** o cadastro de pessoa já tinha os campos de indicação (quem indicou o paciente) desde a migração `09_add_filiacao_pessoa.sql`, preenchidos na aba "Indicação" do `PessoaFormPage`, mas nunca existiu uma tela que agregasse esse dado — só dava pra ver indicação por indicação, abrindo paciente por paciente.

**Modelo de dados (sem mudança de schema):** `tab_pessoa.indicacao_pessoa_id` (FK pra `tab_pessoa`, preenchido quando quem indicou já tem cadastro) + `indicacao_nome`/`indicacao_fone`/`indicacao_ligacao` (texto livre, usados quando o indicador não é cadastrado, ex.: um médico externo). Um paciente pode ter sido indicado por alguém com cadastro OU só por um nome digitado — nunca os dois ao mesmo tempo (o picker em `PessoaFormPage` limpa `indicacao_pessoa_id` ao digitar nome manualmente, ver `onNomeChange`).

**Agregação (rota `GET /api/cadastro/pessoas/relatorio-indicacoes`):** agrupa por `p.indicacao_pessoa_id` quando preenchido (identidade = o `id` da pessoa, ignora variação de texto); quando nulo, agrupa por `UPPER(TRIM(p.indicacao_nome))`. **Limitação aceita:** nomes digitados com grafia diferente (ex.: "DR JOSÉ VICENTE" vs "DR JOSÉ VICENTE TONIN JUNIOR", ou com/sem acento) viram indicadores distintos — não tem como deduplicar texto livre automaticamente sem um cadastro por trás. Na base real (hiitcor, 2026-10-01): 1331 pacientes, só 19 com indicação preenchida, 11 indicadores distintos — mostra que o campo é pouco usado hoje, mas o relatório já reflete o que existe.

**Tela (`/cadastro/pessoas/relatorio-indicacoes`):** acessível só por um botão "Relatório de Indicações" que aparece na lista de Pacientes (`/cadastro/pessoas?papel=paciente`) — decisão do usuário, ficou de fora do menu Gerencial de propósito (câmbio futuro é só adicionar a entrada no `Sidebar.tsx` se quiser os dois acessos). Filtro por período (data de cadastro do paciente) e busca por nome do indicador; cards de resumo (total de pacientes, com/sem indicação, indicadores distintos); tabela expansível (clique na linha do indicador mostra os pacientes indicados). Botão "Imprimir" gera relatório em nova janela com `window.print()`, reaproveitando a identidade visual dos relatórios de Gerencial (`relatorioImpressaoBase.ts` — cabeçalho com logo da empresa, `cssBase()`), mesmo padrão do §31/§33 (janela abre **antes** do fetch pra não ser bloqueada como pop-up).

**Arquivos:** `app/api/cadastro/pessoas/relatorio-indicacoes/route.ts` · `components/cadastro/relatorioIndicacoesPrint.ts` · `app/(erp)/cadastro/pessoas/relatorio-indicacoes/page.tsx` · botão em `app/(erp)/cadastro/pessoas/page.tsx` (só quando `papel === 'paciente'`).

---

## 42. Solicitação de Exame Médico (implementado 2026-10-05)

Documento pra solicitar exames ao paciente (caráter Rotina/Urgência + indicação clínica opcional + lista de exames em texto livre). Botão **"Solicitar Exame"** (laranja `#B45309`, ícone `FlaskConical`) em `HistoricoClinico.tsx`, ao lado de "Receituário Especial" e antes de "Anexar exame". Segue **exatamente** a arquitetura do Atestado (§21) / Receituário Especial (§28) — único documento em 1 via (os outros dois, quando têm via farmácia, usam 2).

**Arquivos:**
- `novos/63_solicitacao_exame.sql` — `tab_solicitacao_exame` (`caracter` VARCHAR(20) `ROTINA`\|`URGENCIA` default `ROTINA`; `indicacao_clinica` TEXT opcional; `exames` TEXT NOT NULL = fonte da verdade). GRANT + `client_encoding=LATIN1` inclusos. **Aplicada no `hiitcor`** em 2026-10-05.
- `lib/validators/solicitacao-exame.schema.ts` — Zod; reusa `paraLatin1()` de `prontuario.schema.ts` em `indicacao_clinica` e `exames` (§9).
- `app/api/clinica/solicitacoes-exame/route.ts` — GET (`?agendamento_id` / `?paciente_id`) / POST. Sem endpoint de dados próprio — reaproveita `receitas-sistema?dados=true`. `paciente_id`/`profissional_id` vêm da linha do agendamento (verificada contra `empresa_id_ativa`), nunca do payload.
- `components/clinica/solicitacaoExamePrint.ts` — HTML A4 1 via: título + selo de caráter (destaca "URGÊNCIA" em vermelho), indicação clínica opcional, lista de exames, assinatura/CRM, rodapé da clínica. Mesmo esqueleto do `atestadoPrint.ts`.
- `components/clinica/SolicitacaoExame.tsx` — modal com toggle Rotina/Urgência (visual igual ao toggle de tipo do Atestado), campo opcional de indicação clínica, textarea de exames, prévia ao vivo.
- `types/clinica.types.ts` — `SolicitacaoExameRegistro`.

**Testado:** GET 200 contra o `hiitcor` real; POST validado só com payload inválido (400 do Zod) — não foi inserido registro de teste pra não poluir prontuário de paciente real.

**Extensão — catálogo "Exames Padrão" (favoritos editáveis, implementado 2026-10-05):** dentro do modal de Solicitação de Exame, o campo "Exames solicitados" ganhou um botão **"Gerenciar catálogo"** (ícone `Settings`) que abre `GerenciarExamesPadrao.tsx`, modal CRUD simples (listar/renomear inline/excluir/adicionar) empilhado por cima (z-index 10050 vs 9999 do pai) — Escape no modal pai é suprimido enquanto esse estiver aberto (`!gerenciando`) pra não fechar os dois juntos.

**Entrada de exames (2 iterações em 2026-10-05, até estabilizar no formato final):** a primeira tentativa trocou a textarea + grade de chips por um tag-input com dropdown de autocomplete — o usuário achou bom pra busca, mas pediu de volta o layout original (chips em cima, textarea grande embaixo), só que com busca. Versão final, a que ficou:
- **"Exames padrão"**: grade de chips do catálogo (clique marca/desmarca, `toggleChip()`, check verde quando selecionado) — exatamente como era antes. Quando o catálogo passa de 8 itens (`catalogo.length > 8`), aparece um campo "Pesquisar no catálogo..." acima da grade que **filtra os chips exibidos** (`catalogoFiltrado`, substring case-insensitive, trecho batido em negrito via `destacarTrecho()`) — não insere nada sozinho, só reduz visualmente quais chips aparecem; quem adiciona é sempre o clique no chip.
- **"Exames solicitados"**: textarea grande (`rows={12}`) de texto livre, igual era no início — sincronizada com os chips (clicar um chip adiciona/remove a linha correspondente no texto, e editar o texto à mão também reflete quais chips aparecem marcados).
- Sem dropdown/dois-estados-de-foco/navegação por teclado — eram complexidade desnecessária pro que o usuário queria (digitar OU clicar, sem um substituir o outro). `exames` continua uma string simples — mudança 100% front-end em `SolicitacaoExame.tsx`, sem tocar schema/backend.

**Arquivos:**
- `novos/64_exame_padrao.sql` — `tab_exame_padrao` (`empresa_id`, `nome` VARCHAR(150), `UNIQUE(empresa_id, nome)`). Só estrutura, **sem seed inline na migration** — ver nota de encoding abaixo. **Aplicada no `hiitcor`** em 2026-10-05.
- `lib/validators/exame-padrao.schema.ts` — Zod; `nome` via `paraLatin1()` + `trim()` + `toUpperCase()` (catálogo segue a convenção de `tab_especialidade`/`tab_agendamento_tipo` — maiúsculo, **não** é texto narrativo do profissional).
- `app/api/clinica/exames-padrao/route.ts` (GET ordenado por `id`, POST) e `.../[id]/route.ts` (PATCH renomeia, DELETE remove — catálogo é só rótulo pra montar o texto livre do pedido, sem FK de ninguém apontando pra ele, então DELETE é físico mesmo, sem necessidade de soft-delete).
- `components/clinica/GerenciarExamesPadrao.tsx` — modal de CRUD (mesma paleta `#B45309`).
- `types/clinica.types.ts` — `ExamePadrao`.

**Seed de 36 exames (lista do cliente) e risco de encoding LATIN1 com acento:** o banco tem `server_encoding=LATIN1`, mas o driver `pg`/Node já negocia `client_encoding=UTF8` na conexão por padrão (confirmado com `SHOW client_encoding` — vem `UTF8` mesmo sem `SET` explícito) — por isso toda rota da aplicação já grava texto acentuado (prontuário, nomes) sem problema. O risco real é só dentro de um script de migration que roda `SET client_encoding = 'LATIN1';` (convenção §1/§9 pras migrations DDL) seguido de **literal de texto inline** com acento no mesmo `query()`: nesse caso o servidor passa a interpretar os bytes UTF-8 recebidos como se já fossem Latin1, corrompendo qualquer caractere multibyte (`á` virando 2 chars errados) **silenciosamente, sem erro**. Por isso o seed dos 36 exames (`Sódio`, `Triglicerídeos`, `Ácido úrico`, `Relação albumina/creatinina urinária` etc.) foi feito **fora** do `.sql` versionado, via script Node avulso com `INSERT ... VALUES ($1,$2)` **parametrizado** (sem `SET client_encoding` na sessão) — testado com round-trip (`octet_length`) antes de rodar nos 36 de verdade. Qualquer novo seed de texto acentuado deve seguir o mesmo caminho (parametrizado, sem `SET client_encoding=LATIN1` na sessão), nunca string literal dentro de um `.sql` que seta `LATIN1`.

---

## 43. Parâmetros por empresa: campos obrigatórios no cadastro rápido de paciente (implementado 2026-10-05)

**Origem:** no modal "Novo agendamento", quando o paciente buscado não existe ainda, abre o cadastro rápido (`Cadastro rápido de paciente`, dentro de `AgendamentoModal.tsx`). A obrigatoriedade de **nome + data de nascimento + celular** estava fixa no código (hardcoded) — CPF/CNPJ já era opcional. Pedido do cliente: tirar a obrigatoriedade de data de nascimento (trava real no dia a dia da recepção) e, de forma geral, parametrizar quais campos são obrigatórios **sem precisar mexer em código toda vez**. Nome continua sempre obrigatório (não é parametrizado — é o mínimo pra existir um cadastro).

**Solução:** mesmo padrão de parâmetro-por-empresa do §34 (`permite_agendamento_retroativo`) — reaproveitado em vez de inventar um mecanismo novo (ex: JSONB de "campos obrigatórios" genérico, que seria over-engineering pra só 3 campos conhecidos hoje; se surgir um 4º campo, repete-se o mesmo padrão de coluna booleana). 3 colunas booleanas em `tab_empresa`, migração `novos/65_paciente_campos_obrigatorios.sql` (aditiva, **aplicada no `hiitcor`** em 2026-10-05):
- `paciente_exige_data_nascimento` — `DEFAULT false` (muda o comportamento anterior, que era sempre obrigatório — é o pedido principal desta mudança).
- `paciente_exige_cpf_cnpj` — `DEFAULT false` (mantém o comportamento anterior, já era opcional).
- `paciente_exige_celular` — `DEFAULT true` (mantém o comportamento anterior, continua obrigatório até a empresa desligar).

**Arquivos:**
- `lib/validators/empresa.schema.ts` / `types/cadastros.types.ts` — os 3 campos no schema Zod e na interface `Empresa`, logo após `permite_agendamento_retroativo`.
- `app/api/cadastro/empresas/route.ts` (POST) e `app/api/cadastro/empresas/[id]/route.ts` (GET/PATCH) — colunas adicionadas **no fim do INSERT/SELECT/UPDATE**, mesma armadilha evitada do §34 (não renumerar os `$N` já existentes).
- `components/cadastro/EmpresaFormPage.tsx` — bloco novo "Cadastro rápido de paciente (modal de agendamento)" na aba Principal, logo abaixo do parâmetro de agendamento retroativo: 3 checkboxes + texto explicativo. `defaultValues` do `useForm` ganhou `paciente_exige_celular: true` (empresa nova nasce com celular obrigatório, igual ao `DEFAULT` da coluna).
- `app/api/clinica/agendamentos/parametros/route.ts` — os 3 campos adicionados no mesmo `SELECT`/response que já devolvia `permite_agendamento_retroativo` (mesmo endpoint dedicado do §34, não criou um novo).
- `components/clinica/AgendamentoModal.tsx` — 3 novos `useState` (`exigeDataNascimento` default `true`, `exigeCpfCnpj` default `false`, `exigeCelular` default `true` — valores seguros/restritivos até a resposta de `/parametros` chegar, mesmo raciocínio do `permiteRetroativo` no §34, só que invertido: aqui "seguro" é exigir, lá era bloquear). Populados no mesmo `Promise.all` da carga inicial. Os 3 pontos que antes tinham a trava fixa (validação do `handleCadastroRapido`, `disabled` do botão de salvar, asterisco `*`/`(opcional)` dos labels de Data de Nascimento/CPF-CNPJ/Celular) agora checam a flag correspondente.

**Como foi testado:** `tsc --noEmit` sem erros. Migração aplicada no `hiitcor` via `scripts/_run27.js` (script já existente, reaproveitado — ver `procedure` de memória sobre aplicar migration avulsa), conferida com `SELECT` direto no banco (defaults corretos: `false/false/true`). `GET /api/clinica/agendamentos/parametros` contra o `next dev` já rodando na 3001 confirmando os 3 campos no JSON. `PATCH /api/cadastro/empresas/1` com payload completo (GET antes, regra de full-replace) ligando `paciente_exige_data_nascimento` pra `true`, conferido em `GET empresas/1`, **revertido pra `false`** ao final (empresa real de produção, `hiitcor`/Instituto Cardiosport). Durante o teste, uma recompilação do `next dev` (HMR) causou um 404 transitório em `GET`/`PATCH /api/cadastro/empresas/1` — não era erro do código, retry depois de ~2s resolveu; registrado aqui pra não confundir numa sessão futura.

**Não coberto:** sem teste de UI real (browser) do modal confirmando visualmente que os asteriscos somem e o submit libera sem os campos — só a lógica foi revisada por leitura de código, seguindo o mesmo padrão dos 3 pontos de bloqueio do §34.

**Revisão de segurança e código (2026-10-05) antes do commit — 1 ajuste aplicado:** revisão de segurança dedicada (`/security-review`) não encontrou vulnerabilidade introduzida por este diff (SQL injection impossível — os 3 campos são `$N` parametrizados vindos de `z.boolean()`; autenticação/autorização seguem o mesmo `getSession` de toda rota de empresa; um achado de falta de scoping de `params.id` por `empresa_id_ativa` no PATCH foi identificado mas descartado por ser padrão pré-existente em **todos** os campos da rota, não agravado por esta mudança). Revisão de código (`/code-review high`) encontrou e corrigiu 1 bug real: o `useEffect([open])` resetava `setPermiteRetroativo(false)` (valor seguro) no início, antes do fetch, mas **não** resetava os 3 novos `exige*` — se o modal fosse aberto uma 2ª vez e o `Promise.all` falhasse (queda de rede), o `catch` só mostrava toast e deixava os valores permissivos da abertura anterior bem-sucedida, podendo liberar um campo que deveria voltar a ser obrigatório. Corrigido adicionando `setExigeDataNascimento(true)`, `setExigeCpfCnpj(false)`, `setExigeCelular(true)` junto do `setPermiteRetroativo(false)` já existente — mesmo bug de "estado obsoleto no catch" que o §34 já tinha corrigido uma vez pro próprio `permiteRetroativo`, reintroduzido aqui por analogia incompleta. 2º achado (`dotenv` em `dependencies` em vez de `devDependencies` no `package.json`) **não foi corrigido** — fora do escopo desta feature, `package.json` já estava modificado por outra tarefa antes desta sessão começar.

## 44. Recebimento com valor zero (RETORNO sem cobrança) + pagamento misto (múltiplas formas de pagamento) (implementado 2026-10-05)

**Origem:** duas pendências relacionadas, pedidas na mesma sessão. (1) Atendimento tipo RETORNO sem cobrança (`valor` de tabela = R$ 0,00) não conseguia ser "recebido" — o front e o back bloqueavam qualquer total ≤ 0, e isso impedia o check-in (o recebimento é quem move o agendamento de AGENDADO/CONFIRMADO pra AGUARDANDO, ver §29). (2) Cliente paga às vezes com mais de uma forma no mesmo atendimento (ex.: metade dinheiro, metade cartão) — o sistema só aceitava 1 condição de pagamento por recebimento.

**Parte 1 — valor zero:** descoberta em 2 camadas, não 1. Primeiro ajuste (`valorBase <= 0`/`totalComAjustes <= 0` virando `< 0`, tanto em `RecebimentoModal.tsx` quanto em `route.ts`) ainda não bastava — `tab_movimento_caixa`, `tab_movimento_banco` e `tab_titulo_receber.valor_original` têm **`CHECK (valor > 0)`** no banco (padrão EMSys3, `novos/02_schema_financeiro.sql`), então o INSERT do movimento quebrava mesmo com a validação de aplicação liberando o zero. Fix definitivo: quando `totalGeral === 0`, o bloco inteiro de criação de instrumento financeiro é **pulado por completo** (nenhum movimento/título/venda criado) — só o `INSERT` em `tab_recebimento_consulta` (sem `CHECK` de valor) e o `UPDATE` de check-in acontecem. Mantida a trava contra desconto zerar uma consulta que tinha valor de tabela > 0, e adicionada trava nova: valor zero só é aceito em condição à vista (dinheiro/PIX) — bloqueado pra cartão/a_prazo, que ficariam abertos/pendentes sem valor real a liquidar.

**Parte 2 — pagamento misto:** decisão de arquitetura: o split é uma propriedade do **lote** (como o dinheiro entrou), não do agendamento/item — igual um caixa de loja, que confere a soma das formas contra o total do carrinho sem atribuir item a forma. Isso evitou mexer em `tab_recebimento_consulta` e em `lib/clinica/repasse.ts` (repasse continua por item, independente de como foi pago).

**Modelo de dados:** tabela nova e aditiva, `novos/66_recebimento_formas_pagamento.sql` — `tab_recebimento_pagamento` (`empresa_id`, `batch_agendamento_id`, `condicao_pagamento_id`, `valor` `CHECK > 0`, `movimento_caixa_id`/`movimento_banco_id`/`venda_cartao_id`, `nsu`, `parcelas_cartao`). Uma linha por forma usada no lote — um recebimento de forma única (caso comum, hoje) vira exatamente 1 linha, sem mudar nada do comportamento de antes. `tab_recebimento_consulta` mantém as colunas antigas (`condicao_pagamento_id`/`movimento_*`) preenchidas com a **primeira forma do lote**, só como valor "representativo" legado pras telas que ainda leem 1 instrumento por recebimento — comentado no código em cada ponto que isso é usado.

**Decisões de escopo (confirmadas com o usuário via perguntas antes de implementar):** estorno é **sempre tudo-ou-nada** (reverte todas as formas do lote de uma vez, sem estorno parcial por forma — mais simples, cobre o caso real de erro de lançamento); `a_prazo` **pode** ser uma das formas dentro de um pagamento misto (ex.: metade cartão, metade fiado — só 1 forma a_prazo por lote, não faz sentido dois acordos de fiado separados); Fechamento Diário ajustado **na mesma entrega** (é reconciliação de caixa, não podia ficar incorreto silenciosamente).

**Arquivos:**
- `app/api/clinica/recebimentos/route.ts` (POST) — payload trocou de `condicao_pagamento_id`/`nsu`/`parcelas_cartao` únicos pra `formas_pagamento: [{ condicao_pagamento_id, valor, nsu?, parcelas_cartao? }]`. Lógica de criação de instrumento (antes um `if (isAPrazo) {...} else if (isCartao) {...} else {...}` único) virou a função `criarInstrumentoPagamento()`, chamada 1x por forma dentro de um loop. Validações novas: soma das formas bate com o total (tolerância 2 centavos, mesmo padrão do rateio entre agendamentos), no máximo 1 forma `a_prazo`, cada forma com conta bancária configurada (pix/cartão) verificada individualmente.
- `app/api/clinica/recebimentos/[id]/route.ts` (DELETE/estorno) — passou a ler os instrumentos de `tab_recebimento_pagamento` (fonte de verdade) em vez das colunas denormalizadas de `tab_recebimento_consulta` (que são só da 1ª forma). `DELETE FROM tab_recebimento_pagamento WHERE batch_agendamento_id = $1` adicionado ao fim da transação de estorno.
- `app/api/gerencial/fechamento-diario/route.ts` (KPI `por_forma`) e `.../fechar/route.ts` (persiste `total_dinheiro`/`total_pix`/etc.) — **ponto crítico**: agrupavam por `rc.condicao_pagamento_id` (só a 1ª forma do lote) pra somar por `tipo_pagamento`; com split isso atribuiria o valor inteiro do lote a uma forma só, quebrando a conferência de caixa. Trocado por query dedicada agregando `tab_recebimento_pagamento` por `batch_agendamento_id` (subquery restringindo aos lotes do dia/empresa). Testado manualmente: split R$300 dinheiro + R$200 débito reportou `por_forma: { dinheiro: 300, debito: 200 }` corretamente.
- `lib/gerencial/relatorio-fechamento.ts` — `formaDePagamento()` ganhou parâmetro `qtdFormas`, retorna `"Misto (N formas)"` quando > 1; usado em `.../relatorio/route.ts` e `.../relatorio-exames/route.ts` (ambos ganharam a subquery `COUNT(*) FROM tab_recebimento_pagamento` por `batch_agendamento_id`).
- `.../reclassificar/route.ts` — bloqueado com 400 ("não é possível reclassificar um recebimento com múltiplas formas de pagamento") quando o lote tem mais de 1 linha em `tab_recebimento_pagamento` — reclassificar pressupõe 1 condição só, "qual das N formas" não está definido. Pra lote de forma única, passou a deletar e recriar a linha de `tab_recebimento_pagamento` também (senão o `DELETE` do movimento antigo quebraria por FK).
- `components/clinica/RecebimentoModal.tsx` — "Condição de Pagamento" (`<select>` único) virou uma lista de `formasPagamento` (1 linha por padrão, com `valor` sincronizado automaticamente no total — UX idêntica à anterior pra quem não divide). Botão "+ Adicionar forma de pagamento" (só aparece com `totalComAjustes > 0`) adiciona linha; com 2+ linhas aparece input de valor por linha, botão de remover e indicador "Restante a alocar". NSU/parcelas de cartão viraram por linha.

**Como foi testado:** `tsc --noEmit` sem erros após cada arquivo. Testado end-to-end contra o `next dev` (porta 3001) e o banco do `hiitcor`, usando o agendamento real 297 (futuro, sem recebimento): (1) split dinheiro R$300 + débito R$200 — `tab_recebimento_pagamento` com 2 linhas corretas, `tab_movimento_caixa` (R$300, documento `AG-297-F1`) e `tab_venda_cartao` (R$200, NSU) criados; (2) `GET fechamento-diario` reportou `por_forma` correto (sem atribuir os R$500 inteiros a uma forma só); (3) relatório impresso mostrou `"Misto (2 formas)"`; (4) estorno reverteu as 2 formas de uma vez (`tab_recebimento_pagamento`, `tab_movimento_caixa`, `tab_venda_cartao` todos vazios depois, agendamento voltou a `CONFIRMADO`); (5) regressão — recebimento de forma única (dinheiro, R$500 inteiro) continua idêntico ao fluxo de antes. Dados de teste revertidos ao final (agendamento 297 restaurado pro status original `AGENDADO`).

**Não coberto:** `POST fechar/route.ts` não foi testado ao vivo contra o banco (ação administrativa que fecha o caixa do dia de verdade — evitado em dado de produção sem pedido explícito), só revisado por leitura + mesma query já validada no `GET`. Sem teste de UI real (browser) do modal confirmando visualmente o fluxo de adicionar/remover forma — só a lógica foi testada via API direta. Badge "Misto" na listagem `clinica/recebimentos/page.tsx` (marcado como opcional/menor prioridade no plano) não foi implementado.

## 45. Pagamento misto — iterações de UX no modal + correção no Fechamento Diário (implementado 2026-10-05)

**Origem:** feedback de uso do §44 logo depois de implementado, em 3 rodadas: (1) a ordem das seções no `RecebimentoModal` confundia — "Formas de Pagamento" aparecia **antes** de "Valores"/"Total a Receber", obrigando o usuário a alocar sem saber ainda quanto precisava somar; (2) a interação de N `<select>`s simultâneos pra dividir pagamento era pouco guiada — pedido explícito por um fluxo de "escolher forma + valor + clicar Adicionar", empilhando uma linha por vez numa lista abaixo; (3) o Fechamento Diário (tela E relatório impresso) ainda mostrava só a 1ª forma de um pagamento misto na hora de corrigir, porque lia direto da coluna legada (`tab_recebimento_consulta.condicao_pagamento_id`) em vez de `tab_recebimento_pagamento` (fonte de verdade desde o §44).

**UX do `RecebimentoModal.tsx` (2 ajustes sequenciais):**
- Reordenado: Informações da Consulta → Exame → **Valores (com Total a Receber)** → **Formas de Pagamento** → Observação. O indicador de saldo (antes um texto pequeno) virou um bloco colorido do mesmo peso visual do "Total a Receber" (verde "conferem com o total" / âmbar "Restante a alocar" / vermelho "Valor alocado além do total").
- Interação por "adicionar um de cada vez": um `novaForma` (estado separado, não entra na lista enviada) com select de condição + campo "Valor a Receber" (pré-preenchido com o que falta alocar) + botão "Adicionar". Cada clique empilha uma linha na lista `formasPagamento` (essa sim enviada ao backend), com botão de remover por linha. Sem valor a cobrar (RETORNO gratuito): continua simples, só o select, sem lista/soma (nada a alocar).
- Pegadinha corrigida durante essa reescrita: a condição que decide o preço de tabela (`tipo` V/P, usada em `getValorBase`) precisa **travar na 1ª forma já adicionada** (`formasPagamento[0]`), não ficar seguindo o `novaForma` em edição — senão trocar a condição da 2ª forma (ex.: escolher o cartão da segunda parte) recalculava o preço/total retroativamente e zerava desconto/acréscimo no meio da divisão. `condicaoPrimeira` (preço/trava) e `condicaoNovaForma` (campos condicionais da linha em edição — PIX/parcelas/NSU) viraram duas variáveis derivadas separadas por causa disso.
- Removido o card "Valor da Consulta (tabela) — não editável" da seção Valores: redundante, o mesmo valor já aparece em "Informações da Consulta"/"Atendimentos" (acima) e implicitamente no "Total a Receber" (abaixo).

**Fechamento Diário — mostrar todas as formas, não só a 1ª:**
- `GET /api/gerencial/fechamento-diario/route.ts`: a query principal (`consultaAgendamentos`) ganhou uma subquery `json_agg(json_build_object('descricao', ..., 'tipo_pagamento', ..., 'valor', ...))` sobre `tab_recebimento_pagamento` filtrada por `batch_agendamento_id`, devolvendo o array completo de formas por agendamento (campo `formas_pagamento`, `[]` quando não há recebimento). `tipo_pagamento`/`condicao_descricao` (vindos do JOIN com a coluna legada) continuam no payload só como fallback pro caso raro de `formas_pagamento` vazio (RETORNO gratuito, onde não existe linha em `tab_recebimento_pagamento`).
- `app/(erp)/gerencial/fechamento-diario/page.tsx`: coluna "Forma Pgto" mostra `"Misto (N)"` com tooltip listando cada forma e valor quando `formas_pagamento.length > 1` (antes mostrava só `tipo_pagamento` da 1ª forma, ex.: um recebimento metade dinheiro metade PIX aparecia como "Dinheiro" só). `podeCorrigir` passou a excluir pagamento misto também (`!ehMisto`, igual já excluía lote multi-agendamento `!isLote`) — `reclassificar/route.ts` já bloqueava isso no backend (§44), mas a UI deixava abrir o modal e preencher tudo pra só então levar o erro; agora a célula de ação mostra um "—" com tooltip explicando ("estorne e refaça"). O modal de correção (que só abre pra forma única agora) lê de `modalAg.formas_pagamento` em vez da coluna legada, com fallback pro caso raro de array vazio.
- Relatório impresso (`relatorioImpressaoBase.ts`): a pastilha colorida de forma de pagamento usava a cor do `tipo_pagamento` da 1ª forma mesmo quando o texto já dizia "Misto (N formas)" (§44) — visualmente parecia uma forma só. Adicionada classe `.f-misto` (rosa, distinta das demais) e detecção por `forma_pagamento.startsWith('Misto')` em `celulaFormaHtml()`.

**Como foi testado:** `tsc --noEmit` sem erros a cada arquivo. Validado contra dado real já existente no `hiitcor` (sem precisar criar dado de teste): agendamento 278, 02/10/2026, DOUGLAS PEREIRA BERLEZ, recebimento 248 — R$250 dinheiro + R$250 PIX. Conferido via `GET fechamento-diario?data=2026-10-02` que `formas_pagamento` traz as 2 linhas corretas (antes só `tipo_pagamento: "dinheiro"` aparecia). Conferido via `GET relatorio?inicio=2026-10-02&fim=2026-10-02` que o item do relatório mostra `forma_pagamento: "Misto (2 formas)"` (já correto desde o §44, agora também com a cor certa no HTML).

**Não coberto:** sem teste de UI real em navegador das duas rodadas de ajuste do modal nem da tela de Fechamento Diário — só validado via chamada direta às rotas e leitura de código. `fechar/route.ts` continua sem teste ao vivo (mesma razão do §44).

**Bug real encontrado pelo usuário no mesmo dia, já corrigido:** a soma "por forma" (`por_forma` no `GET`, `total_dinheiro`/`total_pix`/etc. no `fechar`) ficava **menor que o total recebido** sempre que havia, no mesmo dia, um recebimento **anterior à migração 66** (sem nenhuma linha em `tab_recebimento_pagamento` — dado legado, de antes do pagamento misto existir). A query somava só `tab_recebimento_pagamento`, então esses lotes legados simplesmente não apareciam em nenhuma forma, mesmo contando certo no `total_recebido` (que vem de `tab_recebimento_consulta`, independente da tabela nova). Achado com dado real: 02/10/2026 tinha 2 recebimentos de R$500 cada (R$1.000 total) — um split 250 dinheiro + 250 PIX (pós-migração, com linhas em `tab_recebimento_pagamento`) e um PIX de R$500 inteiro criado **antes** da migração (zero linhas lá). O card "Total Recebido" mostrava R$1.000 certo, mas Dinheiro+PIX somava só R$500 — exatamente a diferença do recebimento legado que sumia.

**Fix:** as duas queries (`route.ts` e `fechar/route.ts`) viraram uma CTE com fallback: `lotes_pagos` (soma `tab_recebimento_consulta.total_recebimento` por `batch_agendamento_id` + `condicao_pagamento_id`, igual o comportamento de antes de existir pagamento misto) `UNION ALL` com `formas` (as linhas reais de `tab_recebimento_pagamento`, só pros lotes que **têm** alguma linha lá) — e o `lotes_pagos` só entra na soma quando `NOT EXISTS` uma linha correspondente em `formas`. Resultado: lote com split usa a quebra real; lote legado (ou qualquer um sem linha por qualquer motivo) cai pra trás e usa a condição única do lote inteiro, sem desaparecer da soma. Testado contra o mesmo dia real: `por_forma` passou a bater exatamente com `total_recebido` (R$250 dinheiro + R$750 PIX = R$1.000). Lição: **qualquer agregação nova sobre `tab_recebimento_pagamento` precisa desse fallback** enquanto existir recebimento anterior à migração 66 no banco (ou seja, pra sempre, já que dado histórico não é retroativamente migrado).

## 46. Parâmetro "Recebimento — valor digitado" (desconto/acréscimo automático, inclusive cortesia 100%) (implementado 2026-10-06)

**Origem:** pedido do usuário — recepção queria digitar direto o valor que o paciente pagou (ex.: consulta R$500, paga R$300) em vez de calcular manualmente o desconto (R$200) pra preencher o campo de desconto. Exemplo-limite dado: cortesia total (consulta R$900, cliente paga R$0,00). Como isso significava **derrubar uma trava anti-fraude** que o próprio usuário pediu no §37 (desconto não pode igualar/exceder o valor da consulta), as decisões de regra de negócio foram confirmadas via pergunta antes de implementar — não decididas sozinho.

**Decisões confirmadas com o usuário:**
1. Cortesia 100% (valor pago digitado = R$0,00 numa consulta com preço de tabela > 0) **é permitida**, mas só quando o parâmetro está ativo — aí vira desconto automático de 100%.
2. Valor digitado **maior** que o da consulta (ex.: consulta R$500, paga R$600) vira **acréscimo automático**, simétrico ao desconto — não bloqueia.
3. Mostra um resumo somente-leitura do ajuste calculado (ex.: "Desconto automático: R$200,00") antes de confirmar — não é um campo editável, só feedback.
4. Configuração no mesmo lugar dos outros parâmetros por empresa (Cadastro → Empresas, aba Principal) — sem pedir, não existe outro padrão no projeto pra isso.

**Modelo de dados:** `novos/67_recebimento_valor_digitado.sql` — `tab_empresa.recebimento_permite_valor_digitado BOOLEAN NOT NULL DEFAULT false`. Mesmo padrão exato do §34/§43 (`permite_agendamento_retroativo`/`paciente_exige_*`): coluna em `tab_empresa`, `empresaSchema` (`lib/validators/empresa.schema.ts`), `Empresa` type (`types/cadastros.types.ts`), GET/PATCH (`app/api/cadastro/empresas/[id]/route.ts`) e POST (`.../empresas/route.ts`), checkbox em `EmpresaFormPage.tsx` (aba Principal, bloco novo "Recebimento de consulta"). Endpoint dedicado de leitura `GET /api/clinica/recebimentos/parametros` (mesmo padrão do `.../agendamentos/parametros` do §34), consumido só pelo `RecebimentoModal`.

**`components/clinica/RecebimentoModal.tsx` — modo `modoValorDigitado`:**
- Esconde o bloco "Valores" (Desconto/Acréscimo/Total a Receber) inteiro — `{!modoValorDigitado && (...)}`.
- A seção "Condição de Pagamento" sempre mostra a lista de adicionar formas (nunca cai no branch "só select" do RETORNO gratuito do §44 — nesse modo até o RETORNO passa pelo fluxo normal de adicionar 1 forma com valor 0).
- Campo "Valor a Receber" vira label "Valor Pago"; sugestão de preenchimento passa a ser sempre "o que falta pro valor de tabela cheio" (`valorBase - somaFormas`), não mais um alvo fixo — o operador edita pra baixo (desconto) ou deixa em R$0,00 (cortesia).
- Desconto/acréscimo passam a ser **derivados**, não inputs: `diffValorDigitado = valorBase - somaFormas` (positivo = desconto automático, negativo = acréscimo automático) — variáveis `descontoAutomatico`/`acrescimoAutomatico`/`descontoEfetivo`/`acrescimoEfetivo` substituem `form.desconto`/`form.acrescimo` na montagem do payload (rateio proporcional entre agendamentos do lote continua igual, só a fonte do valor mudou).
- Resumo somente-leitura (reaproveita o bloco visual "Soma + Restante" do §44/45, troca o conteúdo): verde "Confere com o valor da consulta" quando `diffValorDigitado ≈ 0`, âmbar "Desconto automático" quando positivo, azul-primário "Acréscimo automático" quando negativo.
- `adicionarForma()`: valor R$0,00 só é aceito quando é a **primeira e única** linha (`modoValorDigitado && formasPagamento.length === 0`) — representa cortesia total — e só em condição à vista (dinheiro/PIX), bloqueado pra cartão/a_prazo (mesma regra do RETORNO gratuito do §44).
- `handleSalvar()`: validação de cortesia 100% virou um branch próprio (`if (modoValorDigitado) {...} else {...lógica antiga do §44/45, intocada...}`) — sem a trava "desconto >= valor da consulta" (propositalmente, é o ponto da feature), mas mantendo "só 1 forma a_prazo", "cortesia exige condição à vista" e "exige pelo menos 1 forma".

**`app/api/clinica/recebimentos/route.ts` (POST) — travas relaxadas só quando o parâmetro está ativo:**
- Busca `recebimento_permite_valor_digitado` de `tab_empresa` logo no início do handler (antes das validações de payload, usando o mesmo `client` já conectado) — **no mesmo `SELECT`** que já buscava `cod_tipo_cobranca` de `tab_empresa` mais abaixo (que existia desde antes, só rodava quando `tab_pessoa.cod_tipo_cobranca` vinha nulo); evita 2 round-trips pro mesmo `id` no mesmo request. Achado numa revisão de desempenho/segurança pedida pelo usuário depois da entrega — ver skill `novo-parametro-booleano-por-empresa-erp` (agent-core) pro procedimento completo de adicionar parâmetro por empresa, incluindo essa pegadinha.
- `item.total_recebimento <= 0 && item.valor_original > 0` (trava do §37 contra desconto ≥ 100%) ganhou `&& !permiteValorDigitado` — com o parâmetro ativo, cortesia 100% é uma escolha deliberada do operador, não erro de digitação.
- Validação por forma de pagamento (`forma.valor`) reescrita: `permiteFormaZerada = formas_pagamento.length === 1`, valor 0 só passa quando é a única forma do payload. **Isso não depende do parâmetro novo** — é a correção de um bug real encontrado durante a investigação (ver abaixo).

**Bug pré-existente corrigido de passagem (não é da feature nova):** a validação `forma.valor <= 0` (sem exceção) foi introduzida no commit `c5767e0` (pagamento misto, §44) e **bloqueava incondicionalmente** qualquer forma com valor 0 — inclusive o fluxo de RETORNO sem cobrança que o próprio §44 implementou, que sempre dependeu de mandar `[{ ...novaForma, valor: 0 }]` como única forma. Ou seja: desde o pagamento misto, RETORNO gratuito provavelmente estava quebrado em produção (erro "Valor inválido em uma das formas de pagamento" ao tentar confirmar). Corrigido junto porque é a mesma linha de código que a feature nova precisava mexer — não foi uma mudança de escopo cobrada à parte.

**Como foi testado:** `tsc --noEmit` sem erros. Migração aplicada no banco real do `hiitcor` (script Node avulso, removido depois — ver §"Como aplicar migração avulsa" na memória do projeto). Testado round-trip via API direta contra o `next dev` (porta 3001): `GET /api/clinica/recebimentos/parametros` retorna `false` por padrão; `PATCH /api/cadastro/empresas/1` com `recebimento_permite_valor_digitado: true` (corpo = GET completo + campo alterado, sem PATCH parcial) confirmado refletindo no endpoint de parâmetros; revertido pra `false` ao final (parâmetro continua desligado por padrão em todas as empresas, como os demais parâmetros do projeto — ativação é escolha do cliente via Cadastro → Empresas). **Não testado:** fluxo completo de `POST /api/clinica/recebimentos` com o parâmetro ativo e cortesia 100% real (evitado criar recebimento fictício no banco compartilhado sem necessidade — validado só por revisão de código, já que a lógica é um espelho direto do fluxo RETORNO gratuito do §44, que foi testado end-to-end na época). Sem teste de UI em navegador do modal com o parâmetro ativo.

---

## 47. Relatório "Despesas por Tipo" (sintético/analítico) (implementado 2026-10-06)

**Origem:** depois de migrar o histórico de despesas de Setembro/2026 do legado hiitcor pro `tab_despesa` (ver memória "Migração de despesas legado Setembro/2026 — hiitcor" no agent-core), o usuário pediu um relatório dentro do módulo Despesas que quebrasse os lançamentos pelo plano de contas (`tab_tipo_despesa`), nos dois níveis que a tabela já modela desde o cadastro inicial (script `cadastrar_tipos_despesa_hiitcor.js`): sintético (`pai_id IS NULL`, ex. "(SG&A) DESPESAS") e analítico (`pai_id` = sintético, ex. "ALUGUEL CLINICA" — é quem recebe o lançamento de fato).

**Agregação (rota `GET /api/financeiro/despesas/relatorio-tipo`):** 1 query "flat" (`tab_despesa` join `tab_tipo_despesa` duas vezes — uma pro analítico usado no lançamento, outra via `pai_id` pro sintético — join `tab_pessoa` pro fornecedor), agrupada em 2 níveis em memória (JS), não em SQL — mais simples de ler que `JSON_AGG` aninhado em 2 camadas, e o volume por empresa não justifica a economia de round-trip. Período opcional em par (início+fim, mesma regra de validação do §41); quando omitido, traz tudo. Só considera `status <> 'C'` (cancelada); pendente e aprovada entram juntas (não tem outro filtro de status pedido). `COALESCE(tp.id, td.id)` como fallback defensivo pro caso (não deveria acontecer pela regra de negócio) de um lançamento usar diretamente um tipo sintético.

**Tela (`/financeiro/despesas/relatorio-tipo`):** acessível por um botão "Relatório por Tipo" na lista de Despesas (`/financeiro/despesas`), ao lado de "Nova Despesa" — aqui, diferente do §41, ficou óbvio que o lugar era dentro do próprio módulo (pedido explícito do usuário "relatório dentro de despesas"), sem precisar perguntar. 3 níveis expansíveis: sintético (`Set<number>` de ids abertos) → analítico (`Set<string>` com chave `${sinteticoId}:${analiticoId}`, evita colisão entre sintéticos diferentes com mesmo id de analítico) → lançamentos individuais (data/fornecedor/documento/observação/valor). Cards de resumo (lançamentos, valor total, qtd tipos sintéticos/analíticos usados no período) + rodapé fixo com total geral.

**Impressão (`components/financeiro/relatorioDespesasTipoPrint.ts`):** reaproveita `relatorioImpressaoBase.ts` (cabeçalho com logo, `cssBase()`, chips de filtro) igual aos relatórios de Gerencial — é o 3º relatório que compartilha essa base (os outros 2 são `relatorioAtendimentosPrint.ts`/`relatorioExamesPrint.ts`, mexeu na base confere os três). Como a base só cobre 2 níveis visuais (`tr.grupo` + `tr.subtotal`/`tr.total`), esse relatório precisa de um 3º nível (sintético → analítico → item) — resolvido com um bloco `CSS_EXTRA` local (`tr.subgrupo`, `tr.subtotal-analitico`, `tr.subtotal-sintetico`) concatenado depois do `cssBase()`, em vez de mexer na base compartilhada pra uma necessidade de um relatório só. Botão Imprimir abre a janela **antes** do fetch (mesmo motivo do §41: senão o navegador bloqueia como pop-up).

**Arquivos:** `app/api/financeiro/despesas/relatorio-tipo/route.ts` · `components/financeiro/relatorioDespesasTipoPrint.ts` · `app/(erp)/financeiro/despesas/relatorio-tipo/page.tsx` · botão em `app/(erp)/financeiro/despesas/page.tsx`.

**Como foi testado:** `tsc --noEmit` sem erros. Testado contra o `next dev` já rodando (porta 3001) e dados reais do `hiitcor`: `GET /api/financeiro/despesas/relatorio-tipo` (sem filtro) retornou os 65 lançamentos migrados, `valor_total=155930.63`, 8 sintéticos e 21 analíticos usados — bate com a migração. `GET /financeiro/despesas/relatorio-tipo` (página) respondeu 200. Sem teste de UI em navegador (clique de expandir/colapsar, botão Imprimir).

---

## 48. Trava: despesa não pode ser lançada num tipo sintético (grupo) (implementado 2026-10-06)

**Origem:** o usuário encontrou uma despesa real (#80, fornecedor "ALUGUEL ECG") lançada com `tipo_despesa_id` apontando pro grupo sintético "(CSV) CUSTOS" (código `1`, o pai de `1.01`..`1.06`) em vez de um analítico — o picker de "Tipo de Despesa" no `DespesaFormPage` lista sintéticos e analíticos juntos, sem distinção, então nada impedia escolher o agrupador. Pedido: travar isso tanto na tela (preferencialmente nem deixar selecionar) quanto mostrar mensagem clara se tentar incluir/salvar.

**Definição de "sintético" usada:** não é "`pai_id IS NULL`" (frágil — um tipo raiz sem filhos seria uma folha válida), é **"tem pelo menos 1 filho"**: `EXISTS(SELECT 1 FROM tab_tipo_despesa f WHERE f.pai_id = td.id)`. Mais correto para qualquer profundidade futura do plano de contas, não só os 2 níveis fixos de hoje.

**Backend (fonte de verdade) — `POST` e `PATCH /api/financeiro/despesas`:** antes da checagem de rateio (natureza Administrativa, ver §46/47 nessa mesma área de código), adicionado `EXISTS(...) AS tem_filhos` na mesma query que já buscava `natureza` do tipo (sem round-trip extra) — se `tem_filhos`, retorna 400 `"Este tipo de despesa é um grupo sintético (agrupador) e não pode receber lançamentos diretos. Selecione um tipo analítico."` antes mesmo de entrar na transação. Testado via `curl` direto: `tipo_despesa_id=4` ("(CSV) CUSTOS", sintético) bloqueado com a mensagem; `tipo_despesa_id=6` (analítico, "LAUDOS MEDICOS TERCEIRIZADOS") passa dessa validação e cai corretamente na próxima (rateio).

**Picker da tela (`DespesaFormPage.tsx`):** `GET /api/cadastro/tipos-despesa` ganhou a mesma coluna `tem_filhos` na listagem. `PickerModal<T>` (componente genérico reusado por todos os lookups do form) ganhou duas props opcionais — `isDisabled?: (item) => boolean` e `disabledHint?: string` — que acinzentam a linha (opacity 0.45), tiram o cursor de clique e ignoram o `onClick`; só o picker de `tipo_despesa` usa (`isDisabled={t => t.tem_filhos}`, hint `"(grupo — não lança)"`), os outros pickers (pessoa, tipo de cobrança, conta banco, centro de custo) não passam a prop e continuam como antes.

**Dado legado (ex.: despesa #80) ao abrir pra editar:** `GET /api/financeiro/despesas/[id]` ganhou `tipo_despesa_sintetico` (mesma subquery `EXISTS`) no `SELECT` principal — o form carrega esse flag num estado (`tipoDespesaSintetico`) mesmo sem o usuário reabrir o picker, mostra uma faixa de aviso vermelha abaixo do campo "Tipo de Despesa" ("grupo sintético — selecione um tipo analítico antes de salvar") e o `onSubmit` bloqueia o `toast.error` + mantém na aba Dados **antes** de montar o payload — não deixa a edição salvar sem trocar o tipo, mesmo em campos que o usuário nem tocou.

**Arquivos:** `app/api/financeiro/despesas/route.ts` (POST) · `app/api/financeiro/despesas/[id]/route.ts` (PATCH + GET) · `app/api/cadastro/tipos-despesa/route.ts` (GET) · `components/financeiro/DespesaFormPage.tsx` · `types/cadastros.types.ts` (`Despesa.tipo_despesa_sintetico`).

**Como foi testado:** `tsc --noEmit` sem erros. `curl` contra o `next dev` (porta 3001): `POST /api/financeiro/despesas` com `tipo_despesa_id=4` (sintético) → 400 com a mensagem certa, nada gravado; mesmo payload com `tipo_despesa_id=6` (analítico) → passa dessa trava e para na trava de rateio seguinte (comportamento esperado, nenhum registro de teste ficou no banco). `GET /api/cadastro/tipos-despesa` confirmado trazendo `tem_filhos=true` só nos códigos-raiz (`1`, `2`, `3`...) e `false` nos filhos (`1.01`, `1.02`...). A despesa #80 do print do usuário não existe mais nesse banco pra reproduzir o caso legado ponta-a-ponta (consultada direto, não achada) — validado só pela trava nova em si. Sem teste de UI em navegador (clique no item acinzentado do picker, faixa de aviso vermelha).

---

## 49. Relatório "Receitas" (gerencial) — lançamento a lançamento, repasse profissional x clínica (implementado 2026-10-07)

**Origem:** usuário mandou analisar `C:\Linx\cliente\hiiltcor\receita.ods` (planilha legada de controle de receita, Setembro/2026, 366 lançamentos) pra criar um relatório "nesse formato" no ERP. Depois de uma primeira análise (estrutura, regra de repasse fixo por procedimento, comissão de 10% do solicitante, taxas de cartão por parcela), o usuário cortou o escopo: **não é migração de histórico** (diferente do §47/despesas) — é só recriar o relatório, pegando os dados que o sistema já tem lançado via `tab_recebimento_consulta`. Não reproduz a comissão do solicitante nem o repasse fixo "na mão" — o sistema já calcula `valor_profissional`/`valor_clinica` no momento do recebimento (via `tab_profissional_tipo_percentual`, que já suporta `percentual_profissional` OU `valor_fixo`), então o relatório só exibe o que já foi persistido, não recalcula regra de negócio.

**Gap conhecido (não resolvido aqui):** `tab_agendamento.medico_solicitante_id` existe no schema mas está 0/100 preenchido nos agendamentos de Set/2026 — a coluna "Solicitante" do relatório fica vazia pra dado histórico. Comissão de 10% do solicitante (vista na planilha) não existe no sistema — fora de escopo deste pedido.

**Agregação (rota `GET /api/gerencial/receitas`):** 1 query flat — `tab_recebimento_consulta` join `tab_agendamento` (pra executante/solicitante/tipo) join `tab_pessoa` (paciente/executante/solicitante) join `tab_agendamento_tipo` (procedimento) join `tab_condicao_pagamento` (forma de pagamento) left join `tab_venda_cartao` (parcelas e `percentual_mdr_aplicado`, pra calcular a taxa de cartão — taxa é opcional desde o §/taxa-cartão-opcional, por isso pode vir zerada). Filtra `status_recebimento = 'PAGO'` e `empresa_id` da sessão; período opcional em par (mesma regra do §47); busca por paciente ou procedimento. Resumo por forma de pagamento calculado em memória (`Map` por `cp.descricao`), igual ao agrupamento em memória do §47.

**Tela (`/gerencial/receitas`):** item novo no menu lateral "Gerencial" (ao lado de Fechamento Diário e Fluxo de Caixa). Cards de resumo (atendimentos, bruto, taxas, líquido, repasse profissionais, valor clínica) + bloco "por forma de pagamento" + tabela flat (1 linha por recebimento, sem agrupamento — é o formato "ledger" da planilha de origem, diferente do §47 que é hierárquico).

**Impressão (`components/gerencial/relatorioReceitasPrint.ts`):** reaproveita `relatorioImpressaoBase.ts` (4º relatório a compartilhar a base). Papel paisagem (`A4 landscape`) por ter mais colunas numéricas que os relatórios em retrato existentes.

**Filtro padrão:** abre sempre no mês atual (1º dia ao último dia do mês, calculado em JS com `Date` local — `primeiroDiaMesAtual()`/`ultimoDiaMesAtual()`), não vazio. Botão "Limpar período" continua existindo pra quem quiser ver todo o histórico (filtro de período é opcional na API, só exigido em par).

**Exportar Excel:** botão ao lado de "Imprimir" (mesmo `dados.itens` já carregado em memória, sem round-trip novo). Usa a lib `xlsx` (SheetJS, adicionada ao projeto — não existia nenhuma lib de Excel antes, só tinha impressão em HTML). Gerado 100% no client via `import('xlsx')` dinâmico (não teve impacto no bundle inicial) + `XLSX.writeFile()` (dispara o download direto, sem rota de API nova). 1 aba "Receitas", colunas com cabeçalho em português e valores monetários como número (não string formatada) pra abrir já pronto pra fórmula no Excel, linha "TOTAL GERAL" no fim batendo com o `resumo` da tela. Nome do arquivo inclui o período (`receitas_2026-10-01_a_2026-10-31.xlsx`) ou `_todos` quando sem filtro.

**Arquivos:** `app/api/gerencial/receitas/route.ts` · `components/gerencial/relatorioReceitasPrint.ts` · `app/(erp)/gerencial/receitas/page.tsx` · item em `components/layout/Sidebar.tsx` · `xlsx` em `package.json`/`pnpm-lock.yaml`.

**Como foi testado:** `tsc --noEmit` sem erros. `curl` contra o `next dev` (porta 3001) com dados reais do `hiitcor`: `GET /api/gerencial/receitas?inicio=2026-09-01&fim=2026-09-30` retornou 43 recebimentos reais de Setembro/2026 (bruto R$19.161,04, taxas R$48,02, repasse profissional R$8.364,79, clínica R$10.796,25) — bem menor que os 366 lançamentos da planilha legada, porque a maior parte daquele mês ainda não foi lançada no sistema novo (esperado, não é bug). `GET /gerencial/receitas` (página) respondeu 200. Sem teste de UI em navegador (clique nos botões Exportar Excel/Imprimir, abrir o `.xlsx` gerado).

## 50. Encaixe no agendamento (sem hora exata, só período manhã/tarde) (implementado 2026-10-07)

**Origem:** pedido pra criar uma regra de "encaixe" — quando a agenda do profissional está lotada, a recepção precisa conseguir encaixar um paciente mesmo assim, de forma visível/auditável e **sem enfraquecer** a regra de conflito de horário que vale pra todo mundo. Depois de duas rodadas de ajuste pelo usuário: (1) encaixe não tem hora exata, só **período** (manhã/tarde) — fica numa lista separada no final da agenda do dia, não disputa slot da grade; (2) motivo deixou de ser obrigatório; (3) **"Novo agendamento" e "Encaixar paciente" são duas ações totalmente separadas** — sem checkbox/toggle pra ligar encaixe dentro do fluxo normal (risco de ativar sem querer).

**Regra que não podia quebrar:** o conflito de horário é um `WHERE NOT EXISTS (... OVERLAPS ...)` dentro do próprio `INSERT`/`UPDATE` de `tab_agendamento` (sem `EXCLUDE` constraint nem trigger — ver `app/api/clinica/agendamentos/route.ts` e `[id]/route.ts`). Em vez de remover essa checagem, ela ganhou um bypass **condicionado a um flag explícito** (`eh_encaixe`) mandado pelo cliente: `WHERE $N::boolean OR NOT EXISTS (...)`. Sem o flag, o comportamento é idêntico ao de antes — zero mudança no caminho padrão. A checagem de disponibilidade do profissional (`avaliarDisponibilidade()`, grade/pausa/bloqueio) também é pulada quando `eh_encaixe=true` — decisão do usuário: "quando o médico libera, não precisa olhar regras".

**Modelo de dados:** 3 colunas aditivas em `tab_agendamento`, duas migrações:
- `novos/68_agendamento_encaixe.sql` — `eh_encaixe BOOLEAN DEFAULT false`, `encaixe_motivo VARCHAR(255)` (nullable, sempre opcional — não maiusculizado, mesmo tratamento dos campos `motivo`/`observacao` já existentes na tabela, que são texto livre/narrativo).
- `novos/69_agendamento_encaixe_periodo.sql` — `periodo VARCHAR(10) CHECK (periodo IS NULL OR periodo IN ('MANHA','TARDE'))`. `data_hora_inicio`/`data_hora_fim` continuam preenchidos (NOT NULL no banco, usados por filtros de data em todo o sistema) com uma **âncora técnica** (manhã=08:00, tarde=13:00 + duração do tipo) calculada no front — a tela nunca mostra essa hora pro encaixe, só o período; o encaixe não disputa slot porque a tela filtra esses registros pra fora da grade.
- Ambas aplicadas no `hiitcor` via script avulso (`scripts/aplicar_migracao_68.js`/`_69.js`, padrão Node+pg lendo `.env.local`, mesmo princípio do script genérico já documentado em memória — nunca usar `run-migrations.js`).

**Validação (`lib/validators/agendamento.schema.ts`):** `eh_encaixe` e `periodo` no schema Zod, com `.refine` exigindo `periodo` quando `eh_encaixe=true` (motivo fica de fora do refine — é opcional de propósito). Essa validação existe tanto no front (toast antes de submeter) quanto no schema do backend (defesa em profundidade — sem isso, uma chamada direta à API sem passar pela tela conseguiria gravar `eh_encaixe=true` com `periodo=null`, e a lista de encaixes do dia exibiria "Manhã" por padrão silenciosamente, mascarando o período real pretendido).

**UI — duas ações separadas, não um toggle:**
- Botão **"Encaixar Paciente"** na sidebar da agenda (`app/(erp)/clinica/agendamento/page.tsx`), visualmente no mesmo padrão dos botões existentes (borda tracejada), abaixo de "Bloquear Agenda". Abre `AgendamentoModal` com a prop `encaixeInicial=true`.
- Dentro do modal, `form.eh_encaixe` é decidido **só na abertura** (pela prop `encaixeInicial`, ou por `agendamento.eh_encaixe` ao editar um encaixe já existente) — não existe mais controle pra ligar/desligar depois de aberto (removido um checkbox que existia numa iteração anterior, por pedido explícito do usuário: risco de ativar sem querer num lançamento normal). Em modo encaixe, os campos "Hora início"/"Hora fim" somem e dão lugar a dois botões pill **Manhã/Tarde**; "Ver horários disponíveis do profissional" some (não faz sentido sem hora exata); motivo vira um campo de texto opcional, sem asterisco.
- Visão **Dia** da agenda (`renderDia()`): reescrita pra separar `agendamentos` do dia em grade (`!eh_encaixe`, ocupa slot como sempre) e encaixes (`eh_encaixe`, fora da grade). Seção nova **"Encaixes"** aparece no final da página, depois de toda a grade de horários — cards com pill Manhã/Tarde, paciente, tipo, profissional (quando o filtro é "todos"), motivo em tooltip se houver, badge de status. Clique abre o mesmo `AgendamentoModal` em modo edição.
- **Limitação conhecida, fora de escopo:** as visões Semana/Mês/Confirmar/Lista de Espera não foram reescritas — ainda mostram o encaixe na hora-âncora (08:00/13:00) dentro do fluxo normal delas, em vez da lista separada por período. Só a visão Dia (tela principal de operação) recebeu o tratamento completo.

**Arquivos:** `novos/68_agendamento_encaixe.sql` · `novos/69_agendamento_encaixe_periodo.sql` · `lib/validators/agendamento.schema.ts` · `types/clinica.types.ts` (`eh_encaixe`/`encaixe_motivo`/`periodo` em `Agendamento`/`AgendamentoListItem`) · `lib/clinica/agendamento-lista.ts` (colunas compartilhadas entre GET e POST) · `app/api/clinica/agendamentos/route.ts` (POST) · `app/api/clinica/agendamentos/[id]/route.ts` (GET/PUT) · `components/clinica/AgendamentoModal.tsx` · `app/(erp)/clinica/agendamento/page.tsx` · `scripts/aplicar_migracao_68.js`/`_69.js`.

**Como foi testado:** `tsc --noEmit` sem erros depois de cada rodada de edição. Migrações 68 e 69 aplicadas no `hiitcor` e conferidas com `information_schema.columns` (tipo/default corretos). Sem teste de UI em navegador (clicar em "Encaixar Paciente", preencher o modal, conferir visualmente a lista "Encaixes" no final do dia) — só lógica revisada por leitura de código + `tsc`.

**Revisão de código (`/code-review high`) antes do commit — 2 ajustes aplicados:** (1) o schema Zod não exigia `periodo` quando `eh_encaixe=true` — só o front validava; corrigido com `.refine` server-side (ver acima). (2) comentário em `route.ts`/`[id]/route.ts` dizia "motivo obrigatório, validado no schema", mas motivo é opcional de propósito (quem é obrigatório é o período) — comentário corrigido nos dois arquivos pra não induzir erro numa sessão futura. A mesma revisão apontou 2 achados em código **não relacionado** a esta feature (`types/cartao.types.ts` e `app/api/financeiro/cartao/faturas/gerar/route.ts`, já modificados antes desta sessão começar) — não foram tocados aqui, ficam registrados só pra o usuário decidir separadamente.

### 50.1. Transformar agendamento existente em encaixe (adicionado 2026-11-05)

**Origem:** paciente com agendamento marcado (horário fixo) precisa mudar de dia/horário e não há vaga livre na agenda nova — em vez de excluir o agendamento e recriar o cadastro do zero (perdendo o vínculo e exigindo retrabalho), a recepção precisa converter o agendamento **já existente** em encaixe.

**Descoberta chave — zero mudança de backend:** o `PUT /api/clinica/agendamentos/[id]/route.ts` já decide o bypass de conflito/disponibilidade pelo flag `eh_encaixe` **do corpo da requisição**, não pelo estado anterior do registro (`if (horarioMudou && !d.eh_encaixe && !ehAvulso)` — ver linha ~98 e ~115). Ou seja, mandar `eh_encaixe=true` num PUT de um agendamento que nasceu normal já funciona sem tocar na API; a feature inteira ficou só no front.

**Implementação (`components/clinica/AgendamentoModal.tsx`):** ação explícita de confirmação, não um checkbox/toggle silencioso (mantém a decisão original de §50 de nunca ter switch dentro do form). Primeira versão usava `confirm()` nativo (mesmo padrão de `handleExcluir`); trocado por um modal próprio no padrão do sistema (`ConfirmarEncaixeModal`, local ao arquivo) depois do usuário achar o popup do navegador pouco profissional — segue a skill `modal-abertura-rapida-e-confirmacao-estilizada` / `ConfirmarFinalizarModal` de `PacienteCheckInFormModal.tsx`: overlay `zIndex:1200` com `onClick` = cancelar, card `onClick` com `stopPropagation`, ícone circular (`Zap` âmbar sobre `--cor-aviso-light`), botão primário gradiente âmbar (`linear-gradient(135deg,#F59E0B,#D97706)`) + botão secundário outline. Ao confirmar (`confirmarTransformarEmEncaixe()`), só muda estado local do `form` (`eh_encaixe: true`, `periodo` default calculado pela hora atual: antes de 12h → MANHA, senão → TARDE) — a tela já tinha toda a UI condicional de `form.eh_encaixe` pronta (campos Período/Motivo aparecem, Hora início/fim somem), então reaproveita 100% sem duplicar JSX. Nada é gravado até o usuário clicar "Salvar alterações".

**Botão:** "Transformar em encaixe" (ícone `Zap`, cor âmbar `#F59E0B`, mesmo estilo dashed-border dos outros botões secundários do modal), ao lado de "Ver horários disponíveis do profissional". Só aparece quando `isEdit && !jaFoiPago && !agendamento?.avulso && !form.eh_encaixe` — não existe em lançamento novo (não faz sentido) nem num registro já encaixe/avulso/pago.

**Revisão de código (`/code-review high`) antes do commit — 2 bugs reais corrigidos:** (1) **bloqueava a conversão no mesmo dia** — a trava anti-retroativo da edição (`handleSalvar`) comparava o timestamp completo (data+hora) da âncora técnica do encaixe (08:00/13:00) contra "agora"; convertendo às 14h30 um agendamento original das 15h pra encaixe de TARDE, a âncora 13:00 < 14h30 disparava "não é possível reagendar pra data/hora que já passou" — mesmo o horário real ainda não tendo passado. Corrigido com um branch dedicado (`else if (form.eh_encaixe)`) que compara só a **data** (ignora a hora, que nunca é real em encaixe) — e essa correção vale pra qualquer edição de encaixe (não só conversão recém-feita), porque o bug preexistia igual pra editar um encaixe já salvo trocando o período no mesmo dia. (2) **estado do modal de confirmação vazava entre aberturas** — `confirmEncaixeAberto` não era resetado no `useEffect` que repopula o form ao reabrir o modal pra outro agendamento; corrigido junto dos outros resets (`setConfirmEncaixeAberto(false)`). Ajuste de limpeza adicional: `confirmarTransformarEmEncaixe()` agora zera `form.hora_inicio`/`hora_fim` (viravam estado morto, não lidos em lugar nenhum depois de `eh_encaixe=true`, mas uma armadilha pra extensão futura do código).

**Como foi testado:** `npx tsc --noEmit` sem erros (antes e depois dos 2 fixes). Sem teste em navegador (clicar no botão, confirmar o diálogo, escolher período, salvar e conferir que o registro saiu da grade e foi pro final da lista "Encaixes" da Visão Dia) — só lógica revisada por leitura de código + tipos + 2 rodadas de `/code-review high`. Reaproveita os mesmos caminhos de validação/gravação já testados na feature original (§50); nenhuma mudança de backend/SQL nesta extensão.

### 50.2. Período (Manhã/Tarde) substituído por Hora início/fim normais (adicionado 2026-11-24)

**Origem:** pedido do usuário — tirar a opção de período (Manhã/Tarde) do encaixe e deixar só Hora início/Hora fim, iguais a um agendamento normal (passou primeiro por uma versão intermediária com horário opcional ao lado dos botões Manhã/Tarde, descartada no mesmo dia a pedido do usuário em favor desta, mais simples).

**Decisão de arquitetura:** o período nunca foi necessário pra bypass de conflito — `eh_encaixe=true` já era (e continua sendo) a única coisa que o backend checa pra ignorar disponibilidade/conflito (`PUT`/`POST /api/clinica/agendamentos`, ver §50.1). `periodo` era só um rótulo de exibição pra cobrir a ausência de hora real. Com hora início/fim sempre coletados, o rótulo perde sentido — a única diferença entre encaixe e agendamento normal passa a ser puramente o flag `eh_encaixe` (ignora conflito/disponibilidade + aparece numa lista separada, fora da grade, na Visão Dia).

**Implementação (`components/clinica/AgendamentoModal.tsx`):** removido o ternário que trocava Período por Hora início/fim conforme `form.eh_encaixe` — agora os campos Hora início/Hora fim (`handleHoraInicio`/`handleHoraFim`, com o aviso visual de horário retroativo) são os mesmos pra encaixe e agendamento normal, sempre. Campo `periodo` tirado do `form` local (não é mais coletado nem enviado no payload). `confirmarTransformarEmEncaixe()` (§50.1) não zera mais `hora_inicio`/`hora_fim` ao marcar como encaixe — mantém o horário atual do agendamento, só muda o flag; o caso de uso virou "mesmo horário, mas ignorando conflito" em vez de "horário solto por período". A validação de retroativo na edição (`handleSalvar`) perdeu o branch especial `else if (form.eh_encaixe)` que comparava só a data (existia por causa da âncora técnica 08:00/13:00, que não existe mais) — encaixe e agendamento normal passam pela mesma comparação de timestamp completo. Isso também elimina de raiz um bug preexistente do lançamento novo (`!isEdit`), nunca endereçado em §50.1: como a hora agora é sempre real (nunca uma âncora), não há mais falso positivo/negativo de "data/hora no passado" pro período da tarde.

**Schema (`lib/validators/agendamento.schema.ts`):** removido o `.refine()` que exigia `periodo` quando `eh_encaixe=true`. O campo `periodo` continua aceito no schema (opcional/nullable) só pra não quebrar leitura/regravação de registros antigos que ainda têm o valor salvo — não é mais exigido nem preenchido por nenhum fluxo novo.

**Visão Dia (`app/(erp)/clinica/agendamento/page.tsx`):** a pill da lista "Encaixes" mostrava Manhã/Tarde; agora mostra a hora início/fim real (igual ao resto da agenda). Ordenação trocou de "período, depois id" pra ordenação direta por `data_hora_inicio`. Registros antigos (só com período e âncora técnica) continuam aparecendo com a hora âncora (08:00/13:00) — é literalmente o que está salvo, sem tentativa de reconstruir a hora real que nunca existiu.

**Como foi testado:** `npx tsc --noEmit` sem erros em cada etapa. Sem teste em navegador (criar encaixe com hora início/fim, conferir que ignora conflito, conferir pill com hora real na Visão Dia, editar um encaixe antigo só-com-período e resalvar) — só lógica revisada por leitura de código + tipos.

## 51. Cadastro de Pessoa: erro silencioso ao cadastrar sem dados obrigatórios (corrigido 2026-10-07)

**Origem:** cliente relatou que, ao cadastrar uma pessoa sem preencher campos obrigatórios, a tela não mostrava mensagem nenhuma — só não cadastrava, e o console acusava um erro 500 do Postgres: `invalid input syntax for type date` (`unnamed portal parameter $6 = ''`). Pediu análise profissional completa do fluxo de cadastro de pessoa e melhoria geral das mensagens.

**Causa raiz do 500:** `data_nascimento` em `lib/validators/pessoa.schema.ts` era `z.string().max(10).optional().nullable()` sem `preprocess` — diferente de todos os outros campos opcionais do schema (`sexo`, `cor_raca`, `estado_civil` etc.), que já convertem `''` → `null` antes da validação. Como o `<input type="date">` vazio manda `''`, isso passava ileso pela validação e ia pro INSERT como string vazia numa coluna `date`, que o Postgres rejeita com erro de sintaxe — só na rota POST (`app/api/cadastro/pessoas/route.ts` usava `d.data_nascimento ?? null`, que não pega `''`; a rota PATCH já usava `|| null` e por isso não tinha o bug na edição, só no cadastro novo).

**Por que a mensagem não aparecia:** nenhuma das duas rotas (POST/PATCH de `tab_pessoa`) tinha `try/catch` em volta do `db.query` — uma exceção do driver `pg` subia sem tratamento e o Next.js devolvia uma resposta sem corpo JSON válido. No front (`PessoaFormPage.tsx`/`PessoaModal.tsx`), o `onSubmit` fazia `const json = await res.json()` sem `try/catch`: o parse falhava, a exceção subia sem cair em nenhum `catch` (só havia `finally`), e o usuário não via toast nenhum — só o erro no console do navegador/servidor. Além disso, quando a API *conseguia* devolver um erro Zod em JSON, a extração da mensagem (`json.erro?.formErrors?.[0] ?? json.erro`) estava errada: erro de campo obrigatório (`nome`, por ex.) vem em `fieldErrors`, não em `formErrors` — na prática cairia no fallback `json.erro` (um objeto), e o `toast.error` exibiria algo ilegível tipo `[object Object]`.

**Correções aplicadas:**
- `lib/validators/pessoa.schema.ts`: `data_nascimento` ganhou `z.preprocess(v => v === '' ? null : v, ...)`, igual aos demais campos opcionais — elimina a causa raiz pras duas rotas (POST e PATCH usam o mesmo schema).
- `nome` ganhou `.trim()` antes do `.min(1, 'Nome é obrigatório')` — nome só com espaços em branco agora é rejeitado como "obrigatório" (antes passava, já que `.min(1)` contava os espaços) e a borda vermelha + mensagem (que já existiam na tela pra esse campo) passam a disparar corretamente. Nomes com espaço nas pontas (`"  joao  "`) são salvos já aparados.
- `app/api/cadastro/pessoas/route.ts` (POST) e `.../[id]/route.ts` (PATCH): `db.query` do INSERT/UPDATE envolvido em `try/catch` — qualquer erro inesperado do banco (tipo, constraint etc.) agora devolve `{ erro: '<mensagem amigável>' }` com status 500 em vez de deixar a exceção subir crua; o erro real vai pro `console.error` do servidor pra diagnóstico.
- `components/cadastro/PessoaFormPage.tsx` e `components/cadastro/PessoaModal.tsx`: `onSubmit` reescrito — `res.json()` dentro de `try/catch` próprio (não quebra se a resposta não tiver corpo JSON), extração de mensagem corrigida pra ler `fieldErrors` também (não só `formErrors`), e um `try/catch` externo cobrindo toda a função pra garantir que erro de rede/parse sempre vira um toast (`'Erro de comunicação com o servidor...'`) em vez de falhar silenciosamente. `PessoaModal.tsx` também ganhou um handler de erro de validação no `handleSubmit` (troca pra aba "Dados" e mostra toast quando `nome` é o campo inválido), que `PessoaFormPage.tsx` já tinha.

**Achado da revisão de código corrigido antes do commit:** a primeira versão do `onSubmit` em `PessoaFormPage.tsx` fazia `json!.id` (non-null assertion) pra montar a URL de redirect após o POST — se a resposta viesse com 201 mas o corpo falhasse no parse (proxy removendo o corpo, por ex.), `json` ficava `null`, o `!` não protege em runtime, e o `TypeError` resultante caía no catch externo mostrando "erro de comunicação" **depois que a pessoa já tinha sido salva** — risco de cadastro duplicado se o usuário tentasse salvar de novo. Corrigido pra `json?.id` com fallback (redireciona pra lista se o id não vier).

**Não coberto / fora de escopo desta rodada:** o mesmo padrão de "sem try/catch na rota + extração de erro incompleta no front" provavelmente se repete em outras telas de cadastro/financeiro que seguem o mesmo gabarito (ver [[feedback_no_partial_patch_full_replace_routes]]) — não foi auditado o projeto inteiro, só o fluxo de Pessoa que foi reportado. Revisão de código apontou separadamente uma lacuna preexistente e não relacionada em `app/api/financeiro/cartao/faturas/gerar/route.ts` (GET sem try/catch, parâmetro `condicao_pagamento_id` cru num cast `::int`) — não foi tocada aqui por ser de outro fluxo, já modificado pelo usuário antes desta sessão.

**Arquivos:** `lib/validators/pessoa.schema.ts` · `app/api/cadastro/pessoas/route.ts` · `app/api/cadastro/pessoas/[id]/route.ts` · `components/cadastro/PessoaFormPage.tsx` · `components/cadastro/PessoaModal.tsx`.

**Como foi testado:** `tsc --noEmit` sem erros. Contra o dev server já rodando (porta 3001): `POST /api/cadastro/pessoas` com `nome: "   "` → 400 com `fieldErrors.nome` (antes: seria aceito); com `data_nascimento: ""` → cadastro criado com sucesso (antes: 500 do Postgres); nome `"  joao da silva  "` → salvo como `"JOAO DA SILVA"` (trim + maiúsculo). Registros de teste (`id` 1471 e 1472) excluídos via `DELETE` ao final pra não deixar lixo no banco de produção compartilhado. `/code-review medium` rodado sobre o diff — achado real corrigido (non-null assertion acima).

---

## 52. Parâmetro "Recebimento — editar valor do atendimento" (destrava o valor de tabela no topo do modal) (implementado 2026-10-07)

**Origem:** pedido do usuário com print do modal "Recebimento da Consulta" — queria editar o valor de cada atendimento mostrado no topo (ex.: ECOCARDIOGRAMA R$300, TCP R$900), não só aplicar desconto/acréscimo sobre o total. Esse valor é exatamente o que a trava do §37 (reforçada pelo §39) bloqueia — travado no preço de tabela do tipo/categoria desde que um valor editável ali permitiu registrar uma consulta de R$800 por R$500 sem desconto. Resolvido com o mesmo molde do §46 (`recebimento_permite_valor_digitado`): parâmetro novo por empresa, desligado por padrão, que destrava esse campo especificamente só pra quem ativar.

**Modelo de dados:** `novos/70_recebimento_valor_atendimento_editavel.sql` — `tab_empresa.recebimento_permite_editar_valor_atendimento BOOLEAN NOT NULL DEFAULT false`. Mesmo padrão exato do §34/§43/§46: coluna em `tab_empresa`, `empresaSchema` (`lib/validators/empresa.schema.ts`), `Empresa` type (`types/cadastros.types.ts`), GET/PATCH (`app/api/cadastro/empresas/[id]/route.ts`) e POST (`.../empresas/route.ts`), checkbox em `EmpresaFormPage.tsx` (aba Principal, mesmo bloco "Recebimento de consulta" do §46, logo abaixo do checkbox de valor digitado). Endpoint dedicado `GET /api/clinica/recebimentos/parametros` (já existia desde o §46) ganhou o campo novo no mesmo `SELECT` — nenhum round-trip extra.

**`components/clinica/RecebimentoModal.tsx`:**
- Estado novo `valoresEditados: Record<number, number>` (agendamento_id → valor digitado), zerado toda vez que o modal abre (mesmo `useEffect` que já zerava `formasPagamento`).
- Função `getValorEfetivo(ag)` = `valoresEditados[ag.id] ?? getValorBase(ag)` quando `permiteEditarValorAtendimento` está ativo, senão sempre `getValorBase(ag)` (preço de tabela, comportamento de sempre) — substitui `getValorBase(ag)` em todo ponto que decide o valor a cobrar: `valorBase` (soma geral), `tipoValor` no rateio de desconto/acréscimo por item (payload `itens`), e o "Total" exibido na lista de atendimentos.
- UI: tanto o card de atendimento único ("Valor da Consulta") quanto cada linha da lista de múltiplos atendimentos passam a renderizar um `<input type="number">` (sublinhado tracejado, mesmo peso visual do valor fixo) em vez do texto estático, só quando `permiteEditarValorAtendimento` é `true` — senão mantém o `<div>` read-only de sempre. Valor mínimo 0 (`Math.max(0, parseFloat(...) || 0)`, mesmo padrão dos inputs de Desconto/Acréscimo já existentes no arquivo).
- Independente do `modoValorDigitado` do §46 — os dois parâmetros podem estar ativos juntos ou separados: um edita o valor **base** do atendimento (antes de desconto/acréscimo), o outro edita o valor **pago** por forma (depois do valor base, calculando desconto/acréscimo automático).

**`app/api/clinica/recebimentos/route.ts` (POST) — trava de preço relaxada só quando o parâmetro está ativo:**
- `recebimento_permite_editar_valor_atendimento` buscado no mesmo `SELECT` que já buscava `recebimento_permite_valor_digitado`/`cod_tipo_cobranca` (mesma query única do §46, só mais uma coluna — evita 3º round-trip em `tab_empresa`).
- A trava de preço em si (`valorTabela > 0 && Math.abs(item.valor_original - valorTabela) > TOLERANCIA_CENTAVOS` → 409) ganhou `!permiteEditarValorAtendimento &&` na frente — com o parâmetro ativo, `valor_original` pode divergir do preço de tabela (é o valor que o operador digitou no topo), sem cair no erro "Valor da consulta mudou desde que a tela foi aberta".
- `dividirRepasse()` já operava sobre `item.total_recebimento` (não `valor_original`) — repasse profissional×clínica automaticamente reflete o valor editado, sem mudança nenhuma necessária em `lib/clinica/repasse.ts`.

**Bug encontrado pelo usuário e corrigido na hora — 3ª query duplicada em `tab_empresa`:** depois da entrega, o usuário reportou "marco o parâmetro e ele não fica marcado na tela". Causa: `app/(erp)/configuracoes/empresas/[id]/page.tsx` (server component que busca a empresa pra renderizar `EmpresaFormPage`, usado pela URL `/configuracoes/empresas/[id]`) tem sua **própria query SQL direta no banco**, separada da rota `GET /api/cadastro/empresas/[id]`, e eu só tinha atualizado a rota de API — esqueci dessa página. O `SELECT` dela não trazia a coluna nova, então `empresa.recebimento_permite_editar_valor_atendimento` chegava `undefined` no componente, virava `false` no `reset()` do form (`?? false`), e todo `router.refresh()` depois de salvar reconstruía a página com esse `undefined` de novo — o PATCH gravava `true` certinho no banco (confirmado puramente por API antes do reporte), mas a tela sempre voltava desmarcada. Corrigido acrescentando a coluna no `SELECT` dessa página. **Lição:** ao adicionar um parâmetro por empresa, sempre conferir se existe uma página server component com query própria além da rota de API — `grep` pelo nome do parâmetro irmão mais recente (aqui `recebimento_permite_valor_digitado`) antes de considerar a lista de arquivos completa, não só grepar arquivos dentro de `app/api/`.

**Como foi testado:** `tsc --noEmit` sem erros a cada arquivo editado. Migração aplicada no banco real do `hiitcor` (script Node avulso, removido depois). Round-trip via API direta contra o `next dev` (porta 3001): `GET /api/cadastro/empresas/1` confirma o campo novo no SELECT; `PATCH` (corpo = GET completo + campo alterado, sem PATCH parcial) com `recebimento_permite_editar_valor_atendimento: true` refletiu em `GET /api/clinica/recebimentos/parametros`. Depois do bug reportado: `curl` direto em `/configuracoes/empresas/1` (a página real, não a API) confirmado trazendo `"recebimento_permite_editar_valor_atendimento":true` no payload serializado pro client, só depois do fix no `SELECT` da página. Revertido pra `false` ao final em ambos os testes (parâmetro continua desligado por padrão). **Não testado:** fluxo completo de `POST /api/clinica/recebimentos` com o parâmetro ativo e um `valor_original` divergente da tabela de verdade, nem clique real no checkbox dentro de um navegador (validado via payload SSR, não via interação de UI) — evitado criar recebimento fictício num paciente real do banco de produção compartilhado.

**Arquivos:** `novos/70_recebimento_valor_atendimento_editavel.sql` · `lib/validators/empresa.schema.ts` · `types/cadastros.types.ts` · `app/api/cadastro/empresas/[id]/route.ts` · `app/api/cadastro/empresas/route.ts` · `app/(erp)/configuracoes/empresas/[id]/page.tsx` · `app/api/clinica/recebimentos/parametros/route.ts` · `app/api/clinica/recebimentos/route.ts` · `components/cadastro/EmpresaFormPage.tsx` · `components/clinica/RecebimentoModal.tsx`.

---

## 53. API externa por empresa (GoHighLevel) + painel SaaS no digitalrf-help + migração do login (implementado 2026-10-07)

**Origem:** cliente quer plugar o GoHighLevel (CRM de marketing) nos dados do ERP — decidido que o GHL vai **consumir (pull)** uma API nossa via GET autenticado por token, não webhook. Durante a conversa, o escopo cresceu pra um pedido maior e separado: um painel de controle pra "liberação de cliente" do próprio SaaS (ativar/suspender instância, gerar token de API, criar a "conexão" slug→database). Depois de descartar um projeto novo isolado, decisão do usuário: esse controle fica dentro do `digitalrf-help` (Configurações > SaaS), não conectado direto ao `saas_control` do ERP.

**Parte 1 — token de API por empresa (padrão reutilizável pra qualquer integração externa futura):**
- `novos/saas_control_01_integracao_api_token.sql`: tabela `tab_integracao_api_token` em `saas_control` (`database_name`, `empresa_id`, `integracao` VARCHAR — reaproveitável por outras integrações além do GHL, `token` UNIQUE, `ativo`).
- Gestão do token (autenticada por sessão): `app/api/cadastro/empresas/[id]/integracoes/gohighlevel/route.ts` (GET devolve `{token,ativo}`/null, POST gera/regenera com `ON CONFLICT...DO UPDATE`, PATCH liga/desliga sem trocar o token). UI na aba "Integração" de `EmpresaFormPage.tsx`, mesmo visual de Voa/Memed (campo mascarado + olho + botão gerar/regenerar), estado buscado à parte via `fetch` (não é campo do `empresaSchema`, não participa do PATCH full-replace de empresa).
- Consumo externo (sem sessão, só token): `app/api/integracoes/gohighlevel/pacientes/route.ts` — só pacientes (`ind_paciente=true`), paginado, mesmo formato `{dados,total,page,limit,pages}` de outras listagens. Precisou entrar na lista de rotas públicas do `middleware.ts` (`pathname.startsWith('/api/integracoes')`), senão quebra no dia em que `DEV_NO_AUTH` for desligado (a rota tem auth própria, não deveria depender de cookie de sessão).
- **Bug de segurança encontrado e corrigido na revisão final:** o rate-limit da rota externa usava o token bruto (não validado) como chave de `rateLimited()` — como `lib/rate-limit.ts` nunca expira chaves do `Map`, um atacante mandando muitos tokens inválidos diferentes crescia esse Map sem limite (memory leak/DoS). Corrigido: limite por IP (`getClientIp`) *antes* de tocar no banco, limite por token só *depois* de validado.

**Parte 2 — painel SaaS no `digitalrf-help` + migração do login do ERP:**
- Tabela `saas_instancias` no banco **`drfticket`** (o banco que o `digitalrf-help` já usa via `DATABASE_URL` — **não** o `saas_control` do ERP). Migração em `database/migrations/add_saas_instancias.sql` do repo `digitalrf-help`, aplicada via rota admin temporária (padrão `migrate-status` já existente lá, apagada depois de rodar uma vez — atenção: se a rota devolver 307 pro login sem autenticar, a migração NÃO rodou, não presumir sucesso sem conferir com `to_regclass`). Campos espelham `tab_instancia` do ERP (`slug`, `database_name`, `nome_cliente`, `dominio`, `plano`, `status` com os mesmos valores `ativo`/`suspenso`/`cancelado`/`trial`, `token_api`) — compatibilidade deliberada pra trocar a query sem remapear campo.
- CRUD (`app/api/saas/instancias/route.ts` + `.../[id]/route.ts`, exige `perfil==='admin'`) e tela (`app/painel/configuracoes/saas/`, molde de Departamentos) dentro do `digitalrf-help`.
- **ERP migrado pra ler `saas_instancias`/drfticket em vez de `tab_instancia`/saas_control** em 3 pontos: `app/api/auth/login/route.ts`, `app/api/auth/recuperar-senha/route.ts`, `app/api/auth/branding/logo/route.ts` — pool novo `dbSaas` em `lib/db/index.ts` (ao lado do `dbControl` antigo). `redefinir-senha/route.ts` não mudou (usa `database_name` que já vem dentro do JWT).
- Credencial cross-app: ERP precisa de `PG_DRFTICKET_USER`/`PG_DRFTICKET_PASSWORD` (role `drfticket`, mesmo que o `digitalrf-help` usa — `user_dba` também enxerga mas é privilégio alto demais pra uso em runtime) em `.env.local` **e** nas variáveis do serviço Railway do ERP. **Pegadinha real que aconteceu:** copiar a senha direto de uma `DATABASE_URL` sem `decodeURIComponent()` — a senha tinha um `@` codificado como `%40` na URL, copiado cru deu `password authentication failed for user "drfticket"` até decodificar.
- **Migração ficou pela metade de propósito** (escopo explícito do usuário, "só a parte de liberação por agora"): o painel `/admin` interno do ERP e o token GoHighLevel (Parte 1) continuam lendo `saas_control`/`tab_instancia`. Hoje existem duas fontes de liberação em paralelo — cliente `hiitcor` cadastrado nas duas (sincronizado manualmente uma vez, script avulso lido de `tab_instancia` e inserido em `saas_instancias`). Mudar status num lugar não reflete no outro automaticamente. Resumo também salvo como decisão no agent-core.
- Edições em arquivos de login/recuperação de senha/branding (produção) e em schema de banco compartilhado foram bloqueadas pelo classificador de modo automático ("Modify Shared Resources"/"Production Deploy") até confirmação explícita do usuário — esperado, não contornado.

**Como foi testado:** `tsc --noEmit` sem erros nos dois repos. Rota externa testada com dados reais (`curl` com token gerado via API): devolveu 1.366 pacientes reais paginados do `hiitcor`; token inválido/desativado → 401. Login testado via `curl` contra `next dev` do ERP (porta 3001) com slug `hiitcor` real e senha errada — erro mudou de "Cliente não encontrado"/500 pra "E-mail ou senha incorretos", confirmando a resolução via `saas_instancias` sem precisar de credencial real. Logo da tela de login (`/api/auth/branding/logo?slug=hiitcor`) respondeu 200. Token de teste do GHL deixado **desativado** ao final (não deixar token de teste ativo em produção). Scripts avulsos de migração/leitura apagados depois de usados nos dois repos.

**Arquivos (ERP):** `novos/saas_control_01_integracao_api_token.sql` · `app/api/cadastro/empresas/[id]/integracoes/gohighlevel/route.ts` · `app/api/integracoes/gohighlevel/pacientes/route.ts` · `middleware.ts` · `components/cadastro/EmpresaFormPage.tsx` · `lib/db/index.ts` (pool `dbSaas`) · `app/api/auth/login/route.ts` · `app/api/auth/recuperar-senha/route.ts` · `app/api/auth/branding/logo/route.ts`.

**Arquivos (digitalrf-help):** `database/migrations/add_saas_instancias.sql` · `app/api/saas/instancias/route.ts` · `app/api/saas/instancias/[id]/route.ts` · `app/painel/configuracoes/saas/page.tsx` · `app/painel/configuracoes/saas/saas-client.tsx` · `components/layout/sidebar.tsx` · `types/index.ts` (`SaasInstancia`).

---

## 54. Mensagens internas entre usuários (chat 1-para-1, médico ↔ secretária) (implementado 2026-10-08)

**Origem:** pedido do usuário por um meio de comunicação dentro do próprio ERP entre usuários (médico e secretária conversarem sem sair do sistema), com UI moderna e indicador de que a mensagem foi enviada/lida. Duas decisões de escopo fechadas com o usuário antes de implementar: (1) só 1-para-1, sem grupo; (2) ícone fixo na Sidebar com badge de não lidas, abrindo um painel flutuante por cima da tela atual (estilo bolha de chat), não uma página dedicada — pra não tirar o usuário da tela em que está trabalhando.

**Por que SSE + polling interno em vez de WebSocket:** o projeto roda `next dev`/`next start` padrão (sem servidor custom), e cada tenant já usa um `Pool` de só 5 conexões (`lib/db/index.ts`). Um WebSocket de verdade exigiria substituir `next start` por um servidor Node próprio — mudança de infra fora de escopo. SSE funciona dentro de uma Route Handler comum (`ReadableStream`) sem mudar nada da infra. Dentro do SSE, em vez de manter uma conexão de banco dedicada por aba aberta (esgotaria o pool de 5 rápido com poucas abas), a rota faz uma query curta a cada 1.5s via pool normal (acquire/release rápido) e só emite evento quando o "retrato" do usuário muda — o cliente trata o evento como só um gatilho pra refazer `fetch`, sem payload. Na prática o usuário não percebe diferença de latência de um WebSocket real (push em ~1-1.5s, envio é POST comum e instantâneo).

**Modelo de dados:** `novos/71_mensagens_internas.sql` — tabela nova `tab_mensagem` (`empresa_id`, `remetente_id`, `destinatario_id`, `texto` VARCHAR(2000), `lida_em` NULL até ser lida, `created_at`). Sem tabela de "conversa" separada — conversa é simplesmente o par `(remetente_id, destinatario_id)`, lista de conversas é agrupada em runtime por `outro_id`. `CHECK(remetente_id <> destinatario_id)` e índices por par + índice parcial em não lidas (`WHERE lida_em IS NULL`). GRANT dinâmico de SELECT/INSERT/UPDATE (sem DELETE — mensagem não é removida).

**Texto da mensagem é exceção à regra de maiúsculas** (mesma exceção do prontuário clínico — texto narrativo livre do usuário preserva o case digitado): `lib/validators/mensagem.schema.ts` usa `paraLatin1()` (reaproveitado de `prontuario.schema.ts`) só pra normalizar encoding, sem `.toUpperCase()`.

**Rotas (`app/api/mensagens/`):**
- `GET /usuarios` — usuários ativos de `tab_usuario_empresa` da empresa atual, excluindo o próprio, pra escolher com quem iniciar uma conversa nova.
- `GET /conversas` — uma linha por par de usuário com quem já houve troca, com a última mensagem e contagem de não lidas (CTE: `pares` → `ultima` via `DISTINCT ON` + `nao_lidas` agrupado).
- `GET /conversas/[usuarioId]` — histórico (até 200 mensagens) da conversa com aquele usuário; como efeito colateral, marca como lidas (`UPDATE ... SET lida_em = NOW()`) as mensagens recebidas dele que ainda não tinham sido lidas — abrir a conversa É o gesto de ler, mesmo padrão de caixa de entrada.
- `POST /` (`app/api/mensagens/route.ts`) — envia mensagem; valida que o destinatário existe e está ativo na mesma empresa (`tab_usuario_empresa`), bloqueia enviar pra si mesmo.
- `GET /stream` — SSE descrito acima, `export const dynamic = 'force-dynamic'`.

**UI:** `components/mensagens/useMensagens.ts` (hook: mantém a lista de conversas + abre o `EventSource`, expõe `tick` que incrementa a cada evento `update`, e `pulsando` por ~2,2s quando detecta mensagem nova recebida) usado por `components/layout/Sidebar.tsx` e repassado para `components/mensagens/MensagensPanel.tsx` (painel flutuante `position: fixed` ancorado ao lado da Sidebar, sem overlay — não bloqueia a tela atual). Painel tem 3 estados: lista de conversas, lista de usuários pra nova conversa (botão `+`), e thread aberta (bolhas alinhadas por remetente, hora em cada bolha, indicador "Enviada"/"Visto às HH:mm" na última mensagem minha usando ícones `Check`/`CheckCheck` do `lucide-react`).

**Indicador de mensagem não lida — iterado 2x a pedido do usuário, versão final ancorada embaixo:** a primeira versão tinha um badge numérico no item "Mensagens" (no topo da sidebar) + um toast temporário (some em 5s) no canto superior direito. Usuário pediu pra trocar por algo mais persistente e melhor posicionado: (1) o item "Mensagens" saiu do topo e foi pro rodapé da sidebar, logo acima do nome do usuário logado; (2) o badge numérico virou uma lista com o **nome de cada pessoa** que mandou mensagem não lida (clicável, abre direto a conversa — em vez de só mostrar a contagem); (3) cada mensagem não lida vira um card destacado (fundo branco, borda esquerda vermelha, rótulo "NOVA MENSAGEM", classe `.mensagem-destaque*` em `globals.css`) que **empilha visualmente acima do botão "Mensagens"** e **não some sozinho** — fica lá até o usuário clicar e abrir a conversa (que marca como lida e some da lista). O toast temporário foi removido (componente `NotificacaoToast.tsx` deletado) pra não duplicar a mesma informação em dois lugares. Abrir uma conversa a partir dessa lista (ou de qualquer lugar fora do painel) usa a prop `pedidoAbrir: {id, nome, ts}` do `MensagensPanel` — `ts` muda a cada clique (mesmo pro mesmo usuário) pra garantir que o `useEffect` que chama `abrirConversa` dispare toda vez.

**Exclusão de mensagem — soft-delete por usuário, não apaga a linha:** pedido do usuário foi "colocar opção de excluir, mas deixa oculta, como se tivesse excluído mas fica salva", com a ressalva de que a exclusão é **só pra quem excluiu** (não apaga pro outro lado — decisão fechada com o usuário, modelo "Apagar para mim" do WhatsApp, não "Apagar para todos"). Modelo de dados: `novos/72_mensagem_exclusao_oculta.sql` adiciona `oculta_remetente`/`oculta_destinatario` (BOOLEAN DEFAULT false) em `tab_mensagem` — qual coluna setar depende de quem está vendo a mensagem (remetente ou destinatário), não de quem a enviou, então qualquer um pode ocultar qualquer mensagem da própria tela. `DELETE /api/mensagens/[id]/route.ts` confere que a mensagem pertence à empresa da sessão e que o usuário é remetente OU destinatário antes de marcar a coluna certa (403 se não for nenhum dos dois). As 3 queries de leitura (`conversas`, `conversas/[usuarioId]`, `stream`) ganharam o filtro `NOT oculta_remetente`/`NOT oculta_destinatario` conforme o papel do usuário logado na linha. UI: ícone de lixeira (`Trash2`) aparece só no hover da bolha (`.msg-bolha:hover .msg-excluir-btn`, CSS puro — inline style não suporta `:hover`), clique abre um diálogo de confirmação estilizado local ao componente (`ConfirmarExcluirMensagem`, padrão da skill `modal-abertura-rapida-e-confirmacao-estilizada`: overlay clicável pra cancelar, card centralizado, `zIndex: 1200` pra ficar acima do painel de chat que já é 500) — "Ela some só da sua tela — {nome} continua vendo normalmente."

**Autenticação real religada localmente pra testar com 2 usuários:** o projeto tinha `DEV_NO_AUTH=true` fixo (ver pendência de segurança já registrada) — toda sessão virava o mesmo usuário fixo (`usuario_id=1`), impossível simular médico/secretária em duas contas. A pedido do usuário, mudamos só `.env.local` (`DEV_NO_AUTH=false`, arquivo no `.gitignore`, não afeta produção nem o `middleware.ts` que tem sua própria constante hardcoded separada) — `getSession`/`requireSession` (`lib/auth/session.ts`/`server-session.ts`) passaram a exigir cookie `session` real. Confirmado: API sem cookie → 401; página sem cookie → `redirect('/login')` de verdade (o `requireSession()` já redireciona por conta própria, independente do `middleware.ts`).

**Bugs reais achados numa 2ª rodada de `/code-review high` (depois de adicionar a exclusão) e corrigidos:**
- Fechar o painel com o diálogo de confirmação de exclusão aberto não zerava `paraExcluir` — reabrir o painel noutra conversa reexibia o diálogo apontando pro ID da mensagem da conversa **anterior**, com `outroNome=''`; um clique acidental em "Excluir" apagava a mensagem errada. Corrigido: o mesmo `useEffect` que zera `selecionado` ao fechar o painel agora também zera `paraExcluir`.
- `useEffect([mensagens])` rolava o chat pro final em **toda** atualização, inclusive quando o `tick` do SSE só mudava `lida_em` (sem mensagem nova) — usuário lendo mensagens antigas era arrancado pro final a cada ~1,5s. Corrigido comparando a contagem de mensagens via `ultimaContagemRef`: só rola quando a lista **cresce** (mensagem nova chegou ou conversa acabou de abrir), não quando só atualiza em paridade ou diminui (ex.: depois de excluir).
- Texto digitado era descartado (`setTexto('')`) antes de confirmar que o `POST` deu certo — falha de rede/500 perdia a mensagem sem chance de reenviar. Corrigido: `catch`/`else` devolvem o texto ao input (`setTexto(t)`) se a requisição falhar.
- SSE sem `X-Accel-Buffering: no` e sem heartbeat periódico — atrás de um proxy tipo nginx (buffer padrão `yes`) os eventos podem ficar retidos indefinidamente, e sem heartbeat a conexão morre silenciosamente num idle-timeout de proxy (~60s) sem o cliente perceber. Corrigido: header adicionado e um `ping` é enviado a cada ~30s mesmo sem mudança de dado (contador `ciclos` dentro do `check()` já existente, sem timer extra).
- (Não corrigido, é cuidado de deploy, não bug de código): a migração 71 não tem as colunas `oculta_*` — se um ambiente novo aplicar só a 71 e rodar o código antes de aplicar a 72, as rotas de mensagem quebram com "column does not exist". No único banco real hoje (`hiitcor`) as duas já foram aplicadas em sequência na mesma sessão, sem essa janela. Ao subir um cliente novo, aplicar `novos/*.sql` em ordem (convenção já existente do projeto) evita o problema.

**Como foi testado (até aqui):** `tsc --noEmit` sem erros a cada rodada. Migrações 71 e 72 aplicadas no banco real `hiitcor` (`scripts/aplicar_migracao_71.js`/`_72.js`, mantidos no repo). Primeira rodada (antes da autenticação real): fluxo completo validado via `curl` contra `next dev` (porta 3001) com `DEV_NO_AUTH` ainda ativo — envio, contagem de não lidas, marcação de lida, SSE emitindo `update` só quando o retrato muda. Depois de religar a autenticação real, `curl` direto parou de servir pra simular um usuário (exige cookie de sessão de verdade), então a lógica de soft-delete foi validada replicando as queries exatas das rotas direto no Postgres via script Node avulso (não via HTTP): inseriu mensagem de teste, confirmou visível pra ambos os lados, ocultou como remetente, confirmou que sumiu da visão de quem ocultou e continuou visível pro outro lado — tanto na query de histórico quanto na de lista de conversas (`nao_lidas` recalculada corretamente).

**Exclusão da conversa inteira (não só 1 mensagem) — mesmo modelo "só pra mim", aplicado em lote:** usuário pediu pra também poder excluir a conversa toda, não só mensagem avulsa. `DELETE /api/mensagens/conversas/[usuarioId]/route.ts` (mesmo arquivo do `GET` de histórico) faz um único `UPDATE` com `CASE WHEN remetente_id = $2 THEN true ELSE oculta_remetente END` (e o espelho pra `oculta_destinatario`) — necessário porque uma conversa real mistura mensagens nas duas direções, então não dá pra usar uma coluna só; cada linha decide sozinha qual flag marcar conforme o papel do usuário logado **naquela** mensagem. UI: ícone de lixeira no hover de cada linha da lista de conversas (`.conversa-linha`/`.conversa-excluir-btn`, mesmo padrão hover do `.msg-excluir-btn`) — precisou tirar o `<button>` que envolvia a linha inteira e trocar por `<div>` + 2 `<button>` irmãos (abrir conversa / excluir), porque HTML não permite botão dentro de botão. Reaproveita o mesmo diálogo `ConfirmarExcluir` do `[id]`, generalizado com uma prop `tipo: 'mensagem' | 'conversa'` que só troca o texto — a chamada de exclusão em si é escolhida pelo componente pai (`confirmarExclusao` vs `confirmarExclusaoConversa`) conforme qual dos dois states (`paraExcluir` ou `conversaParaExcluir`) está setado. Validado com script avulso replicando o `UPDATE` com 3 mensagens de teste em direções misturadas: sumiu das 3 pra quem excluiu, continuou visível nas 3 pro outro lado.

**Avatar com iniciais (mesmo padrão do Cadastro de Usuários) espalhado pela feature:** não existe componente `<Avatar/>` compartilhado no projeto — o avatar de `app/(erp)/usuarios/page.tsx` é inline (círculo 34px, gradiente `135deg` entre `--cor-primaria`/`--cor-primaria-hover`, iniciais = 1ª letra do primeiro nome + 1ª letra do último, maiúsculas). Extraído pra `components/mensagens/AvatarUsuario.tsx` (prop `tamanho` opcional) e usado em: lista de conversas do painel, lista de "escolher usuário" pra nova conversa, header da thread aberta (26px), e nos cards "NOVA MENSAGEM" da sidebar (substituindo o ícone genérico `MessageCircle` que tinha antes).

**Botão "+" trocado por linha "Nova mensagem" no padrão `.btn-primary` do resto do app:** o `+` pequeno no header do painel foi removido; no lugar, uma linha de largura cheia (mesma cor de fundo do `.btn-primary`, `var(--cor-primaria)`) fixa no topo da lista de conversas, com ícone `Plus` + texto "Nova mensagem" — mais visível, consistente com os ~27 botões "+ Novo/Nova X" já existentes no app (sempre `btn-primary` + `Plus` do `lucide-react`, confirmado em `usuarios`, `despesas`, `empresas` etc., embora esses fiquem no `page-header` da tela e este fique dentro do próprio painel flutuante, que não tem um `page-header`).

**Contador de mensagens não lidas no card "NOVA MENSAGEM" da sidebar:** o card já mostrava a última mensagem recebida, mas não quantas estavam esperando — adicionado um badge (mesmo estilo do badge de não lidas da lista de conversas: círculo, `var(--cor-erro)`, número branco) à direita do card, usando `c.nao_lidas` que já vinha da API.

**Bugs achados numa 3ª rodada de `/code-review high` e corrigidos:**
- `.mensagem-destaque` tinha `background-color: #fff` fixo enquanto o texto usa `var(--texto-principal)` (que vira quase-branco no `[data-theme="dark"]`) — card ilegível no tema escuro. Corrigido trocando pra `var(--bg-card)` (acompanha o tema).
- Heartbeat do SSE (`ciclos` em `stream/route.ts`) não zerava no branch de mudança real de dado (`sig !== lastSignature`) — depois de uma mensagena chegar perto do ciclo 19, o próximo ciclo ocioso disparava um heartbeat extra 1,5s depois em vez de esperar os ~30s completos. Corrigido zerando `ciclos` também nesse branch.
- (Achados nessa rodada mas **fora do escopo desta feature**, não corrigidos: um 500 sem try/catch em `app/api/financeiro/cartao/faturas/gerar/route.ts` e um dropdown de adquirente sem fallback em `cartao-faturas/page.tsx` — são arquivos que já estavam modificados por outra tarefa do usuário antes desta sessão de chat começar, não tocados aqui.)

**Como foi testado (exclusão de conversa + avatar + Nova mensagem):** `tsc --noEmit` sem erros. Exclusão de conversa inteira validada via script Node avulso (3 mensagens em direções mistas, ver acima). Avatar/botão/badge são só JSX+CSS — conferidos por leitura (sem ferramenta de browser neste ambiente); usuário testa manualmente no navegador e reporta ajuste visual, que é corrigido na hora (foi assim que o `#fff` do modo escuro foi pego, por exemplo — a validação visual real é o próprio usuário abrindo a tela).

**Arquivos:** `novos/71_mensagens_internas.sql` · `novos/72_mensagem_exclusao_oculta.sql` · `scripts/aplicar_migracao_71.js` · `scripts/aplicar_migracao_72.js` · `lib/validators/mensagem.schema.ts` · `types/mensagem.types.ts` · `app/api/mensagens/route.ts` · `app/api/mensagens/[id]/route.ts` · `app/api/mensagens/usuarios/route.ts` · `app/api/mensagens/conversas/route.ts` · `app/api/mensagens/conversas/[usuarioId]/route.ts` (GET histórico + DELETE conversa inteira) · `app/api/mensagens/stream/route.ts` · `components/mensagens/useMensagens.ts` · `components/mensagens/MensagensPanel.tsx` · `components/mensagens/AvatarUsuario.tsx` · `components/layout/Sidebar.tsx` · `app/globals.css` (`.mensagem-destaque*`, `.msg-bolha`/`.msg-excluir-btn`, `.conversa-linha`/`.conversa-excluir-btn`, `.badge-pulse`) · `.env.local` (`DEV_NO_AUTH=false`, não versionado).

---

## 55. Agenda: bloqueio de dia/horário do profissional — 4 bugs encontrados e corrigidos na Visão Dia (2026-10-09)

**Origem:** série de reportes do usuário sobre a Visão Dia da agenda (`app/(erp)/clinica/agendamento/page.tsx`), todos envolvendo as 4 camadas de indisponibilidade do profissional: grade semanal fixa (`tab_agenda_profissional`, por `dia_semana`), exceção pontual por data (`tab_agenda_profissional_excecao`, `nao_atende` ou horário especial), bloqueio pontual de faixa de horário (`tab_agenda_profissional_bloqueio`) e pausa recorrente (`tab_agenda_profissional_pausa`, ex. almoço). A lógica de "está disponível?" existe em 2 lugares que precisam ficar sincronizados: `computarIndisponíveis()`/`pausaDoSlot()`/`bloqueioDoSlot()` no front (`page.tsx`, só exibição) e `avaliarDisponibilidade()` em `lib/clinica/disponibilidade.ts` (validação real, usada por `POST`/`PATCH /api/clinica/agendamentos` e por `GET /profissionais/[id]/disponibilidade`).

**Bug 1 — Visão Dia não considerava a grade semanal, só a exceção pontual:** o mini calendário lateral bloqueava corretamente um dia da semana sem expediente (ex. terça, profissional não atende), mas a Visão Dia — navegando dia a dia pelas setas ao lado do nome do profissional — mostrava esse mesmo dia como liberado. Causa: `diaBloqueadoInteiro` só checava `excecoesRaw.get(diaStr) === true` (exceção pontual daquela data específica), nunca o flag `ativo` da grade semanal. O mini calendário usava `computarIndisponíveis()`, que já considera as duas fontes (exceção pontual sobrepõe; na ausência dela, cai pro `ativo` do dia da semana) — bastou trocar `diaBloqueadoInteiro` pra usar o mesmo `diasIndisponíveis.has(diaStr)` em vez de reimplementar a checagem. Texto do aviso diferenciado conforme a origem: "Dia bloqueado — {descrição}" quando é exceção pontual, "Profissional não atende neste dia da semana" quando é só a grade fixa.

**Bug 2 — performance: navegação dia a dia refazia 4 fetches idênticos:** cada clique nas setas de navegação da Visão Dia disparava 4 chamadas em paralelo (`agenda-profissional`, `agenda-profissional-excecao`, `agenda-profissional-pausa`, `agenda-profissional-bloqueio`), porque viviam numa função única com dependência `[profFiltro, periodo]` — e `periodo` muda a cada dia navegado. Só o `agenda-profissional-bloqueio` (faixas de horário bloqueadas por data) realmente depende do período visível; os outros 3 são config por profissional, idênticos entre dias. Separado em `carregarConfigProfissional` (dep só `[profFiltro]`, 3 fetches) e `carregarBloqueiosPeriodo` (dep `[profFiltro, periodo]`, 1 fetch). `diasIndisponíveis` deixou de ser `state` alimentado por fetch e virou `useMemo` puro sobre `(periodo, agendaSemanaRaw, excecoesRaw)` já carregados — recalcula instantâneo, sem rede, a cada dia navegado.

**Decisão de negócio — pausa com fim inclusivo (confirmado com o usuário via `AskUserQuestion`):** caso real do Dr. José Vicente Tonin, pausa 10:30–13:00 numa sexta-feira — o horário das 13:00 aparecia liberado pra marcar (intervalo meio-aberto padrão: `inicio < fim`, item que começa exatamente no fim de outro não conflita — é como agenda do Google trata). Front e back já estavam consistentes entre si nessa semântica, não era bug de inconsistência; era a convenção que não batia com a expectativa da clínica. Confirmado: fim da pausa passa a ser **inclusivo** (`inicio <= fim`) — o horário que começa exatamente no minuto de fim da pausa também conflita, só o slot seguinte fica livre. Escopo **limitado só à pausa** (confirmado explicitamente) — bloqueios pontuais e exceções com horário especial continuam com fim exclusivo, sem mudança. Implementado nos 2 lugares: `pausaDoSlot()` em `page.tsx` e o loop de `pausas` em `avaliarDisponibilidade()` (`lib/clinica/disponibilidade.ts`) — este último cobre tanto a validação de criar/editar agendamento quanto a busca de "próximo horário disponível".

**Bug 3 — flash de "dia todo bloqueado" ao trocar de profissional:** ao selecionar um profissional no filtro (ou no load inicial), a Visão Dia mostrava por uma fração de segundo o dia inteiro com o banner "Profissional não atende neste dia da semana" (mesmo em dias que ele realmente atende), até os 3 fetches de config resolverem e a tela se corrigir sozinha. Causa: `computarIndisponíveis()` trata `ativo == null` (dado ainda não chegou, mapa vazio) igual a "inativo" (bloqueado) — então "ainda não sei" virava "bloqueado" visualmente enquanto o fetch estava em voo. Corrigido com um flag `carregandoConfigProf` (default `true`): `diasIndisponíveis`/`diasIndisponíveisCal` retornam `Set` vazio (nada bloqueado) enquanto ele é `true`, em vez de computar sobre mapas zerados. `carregarConfigProfissional` reseta os 4 mapas imediatamente (antes do fetch, não só depois) pra não misturar com o profissional anterior.

**Bug 4 (achado pelo `/code-review high` rodado antes do commit, não pelo usuário) — `carregandoConfigProf` virava `false` mesmo numa falha de rede:** o fix do Bug 3 inicialmente tinha `setCarregandoConfigProf(false)` num `finally` externo, que roda em sucesso **e** em erro — então uma falha de rede nos 3 fetches deixava os mapas vazios **e** `carregandoConfigProf=false`, e `diasIndisponíveis` voltava a calcular sobre mapas zerados, marcando todo dia como bloqueado (exatamente o oposto do comentário "falha silenciosa, não bloqueia nenhum dia"). Corrigido: `setCarregandoConfigProf(false)` só nos caminhos de sucesso; no `catch`, o flag fica `true` (permanece "carregando"/indefinido) até a próxima tentativa (nova troca de profissional ou botão "Atualizar") ter sucesso. Também adicionado reset imediato de `bloqueiosRaw` no início de `carregarBloqueiosPeriodo` (mesmo raciocínio do Bug 3, pra bloqueio de faixa de horário não vazar entre profissionais/períodos).

**Gaps conhecidos, não corrigidos (achados pelo `/code-review high`, fora do escopo pontual desses 4 fixes):** nem `carregarConfigProfissional` nem `carregarBloqueiosPeriodo` têm `AbortController` — troca rápida de profissional ou navegação rápida dia a dia pode fazer uma resposta antiga (mais lenta) chegar **depois** de uma mais nova e sobrescrever o estado com dado errado. Esse gap já existia na função original antes desta sessão (não é regressão introduzida aqui); mitigar exigiria `AbortController` + checar se a resposta ainda corresponde ao `profFiltro`/`periodo` atual no momento do `.then()`, mudança de escopo maior que não foi pedida.

**Como foi testado:** `npx tsc --noEmit` sem erros a cada rodada. Lógica dos 4 bugs analisada por leitura de código (front `page.tsx` vs. back `disponibilidade.ts`, comparando os dois caminhos de cálculo de disponibilidade) — não testado num navegador real (sem ferramenta de browser disponível nesta sessão) nem contra o banco de produção (leitura direta via `psql`/script Node foi bloqueada pelo classificador de permissões do modo automático do Claude Code, "Production Reads"). Recomendado ao usuário validar manualmente: navegar dia a dia num profissional com dia da semana bloqueado (Bug 1), trocar de profissional repetidamente observando se o flash de "não atende" sumiu (Bug 3/4), e confirmar que o horário exatamente no fim de uma pausa cadastrada aparece bloqueado (decisão da pausa).

**Arquivos:** `app/(erp)/clinica/agendamento/page.tsx` · `lib/clinica/disponibilidade.ts`.

---

## 56. Médico Solicitante em todo recebimento + parâmetro de obrigatoriedade (implementado 2026-10-21)

**Pedido do usuário:** o fluxo de exame com placeholder da clínica (`tab_pessoa.eh_clinica`, migração `53_medico_solicitante_exame.sql`) já exigia solicitante + executor no recebimento. O usuário quis manter esse fluxo intacto e, além dele, permitir informar o médico solicitante em **qualquer** recebimento (atendimento "normal", profissional já definido) — e, numa segunda etapa, um parâmetro por empresa pra tornar esse campo obrigatório também nesses atendimentos normais.

**Distinção entre os dois casos (não confundir):**
- **Exame com placeholder da clínica** (`ag.profissional_eh_clinica === true`): solicitante **e** executor sempre obrigatórios, executor substitui `profissional_id` do agendamento no momento do recebimento — comportamento de sempre, migração 53, **não mudou**.
- **Atendimento normal** (`profissional_eh_clinica === false`): o profissional já é o executor, não existe seleção de executor. Só o solicitante é adicionado, e sua obrigatoriedade depende do parâmetro novo `recebimento_solicitante_obrigatorio`.

**`novos/74_recebimento_solicitante_obrigatorio.sql`:** `tab_empresa.recebimento_solicitante_obrigatorio BOOLEAN NOT NULL DEFAULT false`. Aditiva/idempotente, aplicada no `hiitcor` via `scripts/aplicar_migracao_74.js` (mesmo padrão Node+pg lendo `.env.local` das migrações 68-73 — nunca usar `run-migrations.js`).

**`components/clinica/RecebimentoModal.tsx`:**
- Reaproveitado o estado `executores: Record<number, Partial<ExecutorDef>>` (já existia pro bloco de exame) também pros atendimentos normais — mesma estrutura, só o campo `medico_solicitante_id` é usado nesse caso (sem `medico_executor_id`).
- Bloco novo "Médico Solicitante" (um `<select>` por agendamento não-clínica da lista), posicionado depois de "Condição de Pagamento" e antes de "Observação", igual pedido pelo usuário ("acima da observação"). Label e placeholder do `<option>` zero mudam conforme `solicitanteObrigatorio`: "(opcional)" / "Nenhum / não se aplica" quando `false`, sem sufixo / "Selecione..." quando `true`.
- Parâmetro carregado em `carregarParametrosRecebimento()` (mesmo endpoint dos outros 2 parâmetros de recebimento, só mais um campo no SELECT).
- Validação em `handleSalvar`: bloco de exame mantém a trava de sempre (solicitante + executor); atendimento normal só bloqueia com toast se `solicitanteObrigatorio && !medico_solicitante_id`.
- Payload: `def = executores[ag.id]` passou a valer pra qualquer item (antes só pros de clínica); `medico_executor_id` continua restrito a `profissional_eh_clinica`, mas `medico_solicitante_id` vai pra qualquer item que tiver sido preenchido.

**`app/api/clinica/recebimentos/route.ts` (trava espelhada no backend, nunca confiar só no front):**
- `empresaRows` SELECT ganhou `recebimento_solicitante_obrigatorio`.
- Novo `Map<number, number> solicitantesSimples` (agendamento_id → medico_solicitante_id) separado do `definicoesExecutor` existente (que é só pro caso de clínica, e tem `medico_executor_id` obrigatório no tipo). No loop de validação por item: `profissional_eh_clinica` → trava de sempre; senão, se `medico_solicitante_id` veio no payload, cai no `solicitantesSimples`; senão, se `solicitanteObrigatorio`, erro 400.
- Depois do commit das formas de pagamento, novo loop faz `UPDATE tab_agendamento SET medico_solicitante_id = $1` pros itens de `solicitantesSimples` — **sem tocar `profissional_id`** (diferente do loop de `definicoesExecutor`, que troca `profissional_id` pelo executor).

**Parâmetro exposto em `app/api/clinica/recebimentos/parametros/route.ts`, `lib/validators/empresa.schema.ts`, `types/cadastros.types.ts`, `app/api/cadastro/empresas/route.ts` (POST) e `app/api/cadastro/empresas/[id]/route.ts` (GET+PATCH)** — mesmo padrão exato dos parâmetros `recebimento_permite_valor_digitado`/`recebimento_permite_editar_valor_atendimento` (migrações 67/70), inclusive posição dos `$N` nas queries. Checkbox novo em `components/cadastro/EmpresaFormPage.tsx`, mesmo bloco "Recebimento de consulta" do form de empresa.

**Como foi testado:** `npx tsc --noEmit` sem erros a cada rodada. Migração 74 aplicada e confirmada via `information_schema.columns` no `hiitcor`. Sem teste de UI em navegador — built-in browser não alcança `localhost`, extensão Claude in Chrome não conectou nesta sessão; dev server (porta 3001) deixado rodando pro usuário validar manualmente: abrir um agendamento normal (não-exame) e checar o select "Médico Solicitante" acima da Observação, depois marcar o parâmetro novo no cadastro da empresa e confirmar que o recebimento passa a bloquear sem o solicitante.

**Arquivos:** `novos/74_recebimento_solicitante_obrigatorio.sql` · `scripts/aplicar_migracao_74.js` · `components/clinica/RecebimentoModal.tsx` · `app/api/clinica/recebimentos/route.ts` · `app/api/clinica/recebimentos/parametros/route.ts` · `lib/validators/empresa.schema.ts` · `types/cadastros.types.ts` · `app/api/cadastro/empresas/route.ts` · `app/api/cadastro/empresas/[id]/route.ts` · `components/cadastro/EmpresaFormPage.tsx`.

**Bug relatado pelo usuário (corrigido na mesma sessão) — checkbox "salva" mas volta desmarcado:** `app/(erp)/configuracoes/empresas/[id]/page.tsx` (página SSR que busca a empresa pra popular o formulário) tem seu **próprio** SELECT, separado de `GET /api/cadastro/empresas/[id]` — e esse SELECT não tinha sido atualizado com `recebimento_solicitante_obrigatorio`. O PATCH gravava certo no banco, mas `router.refresh()` após salvar relia nesse SELECT incompleto, então o `reset()` do formulário sempre recebia `undefined` → cai no fallback `?? false`. **Lição:** toda vez que se adiciona uma coluna nova em `tab_empresa` exposta no form de empresa, checar os **dois** SELECTs — o da API (`app/api/cadastro/empresas/[id]/route.ts`, usado por outras telas) e o da página SSR de edição (`app/(erp)/configuracoes/empresas/[id]/page.tsx`, que é quem efetivamente alimenta `EmpresaFormPage` nesta rota) — não são a mesma query e divergem silenciosamente.

---

## 57. Procedimento: commitar e subir código quando o Railway está fora do ar

**Contexto:** pedido do usuário em 2026-10-21 — Railway (hospedagem do ERP, deploy automático via push/merge em `origin/main`, ver nota de memória "Deploy via GitHub → Railway") estava fora do ar e ele queria garantir que o trabalho da sessão ficasse salvo localmente pra subir depois, sem arriscar nada. Deveria ter sido salvo como skill no `agent-core` (`skill_save`), mas o MCP estava com `CONNECTION_CLOSED` nesta sessão — registrado aqui como fallback; **copiar pro agent-core via `skill_save` na próxima vez que o MCP conectar**.

**Procedimento:**
1. `git push` é independente do Railway — o GitHub aceita o push normalmente mesmo com o Railway fora do ar. O que não acontece é o **deploy automático** (webhook Railway → build → release), que depende do Railway estar no ar pra disparar.
2. Por isso, **commitar sempre, normalmente** — não há motivo pra atrasar o commit por causa do Railway (commit é só local/GitHub, não toca o Railway).
3. **Decisão sobre o push:** se o objetivo é só não perder o trabalho (comitar localmente), não precisa nem dar push ainda — pode ficar só no commit local até decidir. Se decidir dar push mesmo com o Railway fora do ar, isso não quebra nada (GitHub aceita), mas **não confiar que o deploy vai acontecer sozinho quando o Railway voltar** — o webhook pode não ter ficado "em fila" dependendo de como o Railway trata a própria queda.
4. **Depois que o Railway voltar:** checar no painel do Railway se o deploy do último push/commit foi disparado e concluído. Se não foi (deploy ausente ou parado no commit anterior), redisparar manualmente pelo painel (botão de redeploy / "Deploy" no commit certo) — não basta esperar.
5. Seguir a convenção de sempre: commits separados por assunto (não misturar features não relacionadas num commit só), revisar `git status`/`git diff` antes de comitar pra não incluir segredo nem dado sensível de paciente (ex.: CSV com CPF, planilha financeira, logs de import) — ver memória "Push com commits separados".

**Atualização (mesma sessão, 2026-10-21) — watchdog automático:** criado `.github/workflows/railway-redeploy-watchdog.yml`. Roda a cada 10min (+ `workflow_dispatch` manual): checa se a API do Railway (`https://backboard.railway.com/graphql/v2`) está respondendo e, se o commit atual de `main` ainda não foi disparado por ele (cache do GitHub Actions guarda o último SHA tratado), chama a mutation `serviceInstanceDeployV2(serviceId, environmentId, commitSha)` pra forçar o deploy.

**Autenticação (confirmado na prática, era diferente na 1ª versão):** o token é de **projeto** (Railway → Project Settings → Tokens), usa o header `Project-Access-Token: <token>` — não `Authorization: Bearer` (esse é só pra token de conta/workspace). Query de teste certa pra esse tipo de token: `query { projectToken { projectId environmentId } }` (`me { id }` dá "Not Authorized" com token de projeto). `serviceId`/`environmentId` não são segredo (vêm da URL do dashboard) e já estão fixos direto no YAML; **só o `RAILWAY_TOKEN` precisa ser secret** no GitHub (Settings → Secrets and variables → Actions). Mutation confirmada em uso real por terceiros (fórum Railway + pipeline de outro projeto), mas **sem documentação oficial estável** — fazer um dry run manual (`workflow_dispatch`) pra validar antes de confiar sem supervisão (ela redeploya de fato, não é no-op).

**Arquivos:** `.github/workflows/railway-redeploy-watchdog.yml`.

---

## 58. Replicar despesa (Caixa/Banco) + simplificação Competência/Data Pagamento (implementado 2026-10-21)

**Pedido do usuário:** no lançamento de despesas, criar uma opção de "replicar" — duplicar uma despesa já lançada pra outra data (trocando data de emissão e, se preciso, o valor), lançando no mês da nova data, de forma mais fácil/profissional que recriar o lançamento do zero manualmente. No meio da implementação o usuário pediu, de quebra, pra também remover os campos "Competência" e "Data Pagamento" do formulário quando o destino é Caixa/Banco (pagamento imediato) — na prática sempre viravam a mesma data da despesa, então pedir os 3 campos era redundante e confuso.

**Escopo decidido com o usuário (perguntado explicitamente, não assumido):**
- Réplica só é permitida pra despesas com `destino IN ('B','C')` (pagamento imediato em Banco/Caixa) — **não** cobre despesa parcelada/a prazo (`destino IS NULL`, gera título a pagar via `cod_tipo_cobranca`). Deixado assim "por enquanto", por pedido do usuário.
- Valor da réplica vem pré-preenchido igual ao original, mas é editável no modal antes de confirmar.
- Rateio de centro de custo é copiado da despesa original, recalculando o valor de cada linha proporcionalmente ao novo valor (percentual preservado; a última linha absorve a diferença de arredondamento, mesmo padrão já usado no front pra gerar parcelas).
- Réplica **sempre** nasce com `status = 'A'` (Aprovada) — gera o movimento de caixa/banco na hora, via `trg_despesa_movimentos` (`AFTER INSERT`). **Revisado no mesmo dia** (decisão original era `status = 'P'`/Pendente, ver histórico abaixo): o usuário pediu pra já nascer Aprovada porque ainda não existe nenhum fluxo de aprovação no sistema — "Pendente" não ia virar pagamento até alguém abrir e mudar o status manualmente, o que só faz sentido quando essa feature existir. **Quando um fluxo de aprovação for implementado, reavaliar se a réplica deve voltar a nascer Pendente por padrão.**
- Competência/Data Pagamento: decisão inicial era esconder os 2 campos só pra despesas com `destino` em Caixa/Banco (despesa parcelada/a prazo continuaria mostrando Competência, usada pelo trigger `COALESCE(NEW.data_competencia, NEW.data_despesa)` pra definir a competência de cada `tab_titulo_pagar` gerado). **Revisado de novo no mesmo dia:** o usuário reportou que "Nova Despesa" (destino ainda não escolhido, estado inicial) continuava mostrando os 2 campos — removidos **de vez** do formulário (`DespesaFormPage.tsx`), sem condição nenhuma de `destino`. Nada quebra no fluxo a prazo: os campos continuam existindo em `tab_despesa`/no schema/na rota, só não são mais editáveis pela UI — o trigger já cobre o `NULL` com `COALESCE(..., NEW.data_despesa)`, e ao editar uma despesa a prazo antiga que já tinha uma competência diferente da data, o valor carregado no `useEffect` de inicialização do form é preservado no `submit` mesmo sem o campo aparecer (react-hook-form mantém o valor no estado mesmo sem o input renderizado).

**`novos/75_despesa_replicar.sql`:** `tab_despesa.despesa_origem_id INT REFERENCES tab_despesa(id)` (nullable) + índice. Aplicada no `hiitcor` via `scripts/aplicar_migracao_75.js` (mesmo padrão Node+pg lendo `.env.local`). Guarda a rastreabilidade: a réplica aponta pra despesa de origem.

**`app/api/financeiro/despesas/[id]/replicar/route.ts` (novo, `POST`):**
- Busca a despesa original com `FOR UPDATE` escopada por `empresa_id` da sessão; rejeita com 400 se `destino` não for `'B'`/`'C'`.
- Faz o `INSERT` copiando `pessoa_id`, `tipo_despesa_id`, `cod_tipo_cobranca`, `centro_custo_id`, `conta_banco_id`, `ind_avista`, `destino`, `intervalo_dias` da original; usa os valores do body (`data_despesa`, `valor`, `documento`, `observacao`) sem fallback silencioso pro valor antigo — se o usuário limpar o campo no modal, a réplica salva vazio mesmo (o pré-preenchimento no modal já cobre o caso comum de "manter igual").
- `data_competencia` e `data_pagamento` do INSERT são sempre = `data_despesa` da réplica (mesmo placeholder `$9` reaproveitado 3x na query) — é isso que resolve "lançar no mês da data alterada".
- `num_parcelas` sempre `1` (não se aplica a despesa de pagamento imediato).
- Copia `tab_despesa_rateio` recalculando valor por percentual (ver acima).
- Audita via `registrarAuditoria` (ação `INSERT`, mesmo padrão das outras rotas).

**Ajuste nas rotas existentes `POST`/`PATCH /api/financeiro/despesas`:** quando `destino === 'B' || destino === 'C'`, o backend força `data_competencia = data_pagamento = data_despesa` antes de gravar — **fonte de verdade no servidor**, não depende do front mandar os campos certos (removido também um `console.log` de debug de rateio que tinha ficado em produção nas duas rotas).

**`components/financeiro/DespesaFormPage.tsx`:**
- Campos "Competência"/"Data Pagamento" só aparecem quando `destino` **não** é Banco/Caixa; quando é, mostra uma nota explicativa no lugar ("Competência e Data Pagamento = Data Despesa..."). **Importante:** o front não sobrescreve esses campos no form ao trocar o destino (só esconde a UI) — se sobrescrevesse via `useEffect`, alternar o destino de volta pra "a prazo" antes de salvar perderia as datas já digitadas; a normalização fica só no backend, que já é a fonte de verdade.
- Botão "Replicar" na toolbar (ao lado de Excluir), visível só quando `despesa.destino` é `'B'`/`'C'`. Abre `ReplicarModal` (componente local no mesmo arquivo, mesmo padrão do `PickerModal`): campos Nova Data (default = +1 mês da data original, com `addMesesClamp` tratando fim de mês), Valor (pré-preenchido, editável), Documento e Observação (pré-preenchidos, editáveis/limpáveis). Ao confirmar, `POST` no endpoint novo e redireciona pra despesa criada.
- Badge "Replicada da despesa #N" (link clicável) quando `despesa.despesa_origem_id` existe; texto "(possui réplicas)" quando `despesa.tem_replicas` é true — ambos vêm do `GET` (novo `LEFT JOIN tab_despesa dorig` + `EXISTS` escopados por `empresa_id`, replicados nos dois arquivos que buscam a despesa: a rota de API e a página SSR de edição).

**Armadilha evitada (achada no `/code-review high` rodado antes de fechar):** o primeiro `EXISTS(... WHERE r.despesa_origem_id = d.id)` pro `tem_replicas` não escopava por `empresa_id` — inofensivo hoje (só a própria rota de replicar grava essa coluna, sempre dentro da mesma empresa), mas é vazamento potencial entre empresas do mesmo banco (multi-empresa dentro do mesmo tenant). Corrigido adicionando `AND r.empresa_id = d.empresa_id` no `EXISTS` e `AND dorig.empresa_id = d.empresa_id` no `LEFT JOIN`, nas duas queries (API + página SSR) — mesmo padrão de escopo por empresa usado em todo o resto do projeto.

**Como foi testado:** `npx tsc --noEmit` sem erros a cada rodada. Lógica SQL (INSERT da réplica com `status='A'` direto, cópia de rateio proporcional, trigger `trg_despesa_movimentos`/`fn_trigger_despesa` gerando o movimento) validada com script avulso rodando dentro de uma transação com `ROLLBACK` no final (nada persistido) contra o banco real (`hiitcor`), usando uma despesa `destino='B'` existente — conferido: o `INSERT ... RETURNING *` retorna `movimento_banco_id=NULL` (trigger é `AFTER INSERT`, roda depois e faz seu próprio `UPDATE`), mas o estado final da despesa (reconsultado) já tem `movimento_banco_id` preenchido e `tab_movimento_banco` criado com o valor/data novos, rateio recalculado bate com o novo valor. Query do `GET` com `despesa_origem_id`/`tem_replicas` também validada direto no banco. **Sem teste via UI no navegador** — rotas da API exigem sessão autenticada real (`DEV_NO_AUTH` só desativa o middleware, não o `getSession()` das rotas) e não havia credencial de teste disponível nesta sessão; dev server (porta 3001) deixado rodando pro usuário validar manualmente o fluxo completo (botão direito na despesa do grid → Replicar → modal → nova despesa já Aprovada e com movimento gerado).

**Arquivos:** `novos/75_despesa_replicar.sql` · `scripts/aplicar_migracao_75.js` · `app/api/financeiro/despesas/[id]/replicar/route.ts` (novo) · `app/api/financeiro/despesas/route.ts` · `app/api/financeiro/despesas/[id]/route.ts` · `app/(erp)/financeiro/despesas/[id]/page.tsx` · `components/financeiro/DespesaFormPage.tsx` · `types/cadastros.types.ts`.

**Iterações feitas na mesma sessão, depois da 1ª versão acima:**
1. **Modal extraído pra componente compartilhado** `components/financeiro/ReplicarDespesaModal.tsx` (recebe um subconjunto leve de campos, `DespesaReplicavel`, não o `Despesa` completo) — deixou de existir só dentro de `DespesaFormPage.tsx`.
2. **Replicar pelo grid, sem entrar na despesa** (pedido do usuário: "não precisar entrar nela"): `app/(erp)/financeiro/despesas/page.tsx` ganhou menu de contexto (botão direito numa linha) com "Abrir" e "Replicar" — "Replicar" desabilitado (com tooltip) quando a despesa não é Caixa/Banco. Lista ganhou `destino` no SELECT/tipo (`DespesaListItem`) só pra decidir se o item do menu fica habilitado; ao clicar, busca a despesa completa via `GET /api/financeiro/despesas/[id]` (dado fresco) e abre o modal — ao confirmar, só recarrega a lista (`carregar()`), sem navegar pra outra tela.
3. **Linha destacada durante a réplica** (pedido do usuário, "pra não confundir"): estado `replicandoId` guarda o id desde o clique em "Replicar" no menu até o modal fechar/concluir; a linha correspondente no grid ganha fundo + contorno na cor primária e a última coluna mostra "Replicando...".
4. **Mensagem "revise e aprove" removida do modal** (pedido do usuário: "não foi adicionado ainda opção de aprovação") — o texto explicativo não cita mais revisão/aprovação.
5. **Status da réplica mudou de Pendente pra Aprovada** (pedido do usuário, mesma razão do item 4: sem fluxo de aprovação implementado, "Pendente" só ia confundir) — `status` do INSERT em `replicar/route.ts` passou de `'P'` pra `'A'`, então a réplica já gera o movimento de caixa/banco na hora, via `trg_despesa_movimentos` (`AFTER INSERT`). **Quando existir fluxo de aprovação, reavaliar esse default.**
6. **2 achados do `/code-review high` rodado nessa rodada, corrigidos:** `abrirReplicar` (no grid) não tinha `catch` — erro de rede ficava sem feedback nenhum pro usuário, corrigido com `toast.error`; o `INSERT` da réplica usava `RETURNING id` em vez de `RETURNING *`, deixando o log de auditoria (`registrarAuditoria`) incompleto (só `id`/`despesa_origem_id`) — corrigido pra `RETURNING *`, `dadosDepois` agora é a linha inteira.

---

## 59. Médico Solicitante externo (não staff da clínica) — novo flag `ind_solicitante` (implementado 2026-10-26)

**Pedido do usuário:** o campo "Médico Solicitante" do recebimento (ver §56) só listava profissionais cadastrados com `ind_profissional = true` (via `/api/clinica/profissionais`), ou seja, só quem atende na própria clínica. Médico solicitante, na prática, costuma ser um médico **externo** (encaminhou o paciente, não trabalha na clínica) — não dava pra cadastrá-lo sem marcá-lo `ind_profissional = true`, o que abriria indevidamente as abas Agenda/Atendimentos/Especialidades e faria ele aparecer também em qualquer seletor de profissional real (ex.: "Médico Executor", agendamento).

**Análise feita antes de implementar (pedido explícito do usuário) e opções apresentadas:**
1. **Novo flag `ind_solicitante` independente** (escolhida) — cadastro estruturado (CRM preservado), sem poluir os seletores de profissional de verdade.
2. Reaproveitar `ind_profissional` pro médico externo, sem agenda/especialidade preenchida — descartada: ele continuaria aparecendo como opção de Médico Executor e em qualquer dropdown de profissional.
3. Campo de texto livre no recebimento (sem cadastro) — descartada: perde CRM estruturado e quebra a consistência com `tab_agendamento.medico_solicitante_id` (join por id) e a comissão de solicitante ainda pendente de implementar (gap já registrado no §49).

**`novos/76_medico_solicitante_externo.sql`:** `tab_pessoa.ind_solicitante BOOLEAN NOT NULL DEFAULT false`. Aditiva/idempotente (`ADD COLUMN IF NOT EXISTS`), aplicada no `hiitcor` via `scripts/aplicar_migracao_76.js` (mesmo padrão Node+pg lendo `.env.local`).

**`components/cadastro/PessoaFormPage.tsx`:**
- Checkbox nova "Solicitante (médico externo)" na seção Classificação, ao lado de "Profissional"/"Representa a Clínica". Libera o campo CRM/UF (condição virou `(indProfissional || indSolicitante)`), mas **não** libera Agenda/Atendimentos/Especialidades — essas abas continuam gated só por `ind_profissional`.
- **Mutuamente exclusivo com "Representa a Clínica"** (`eh_clinica`): marcar uma desmarca a outra no `onChange`. Achado no `/code-review high` rodado antes de fechar — sem esse guard, o placeholder da clínica (`eh_clinica=true`) podia receber `ind_solicitante=true` e vazar pro dropdown de solicitante (ver próximo item).

**`app/api/clinica/solicitantes/route.ts` (novo endpoint, não reaproveitar `/api/clinica/profissionais` aqui):** `SELECT ... WHERE empresa_id=$1 AND ativo=true AND eh_clinica=false AND (ind_profissional=true OR ind_solicitante=true)`, com `externo := (ind_profissional=false)` pra UI taguear "(Externo)". **Importante:** o `eh_clinica=false` tem que estar no nível superior do `WHERE` (fora da OR) — a primeira versão só protegia o branch de `ind_profissional`, deixando o placeholder escapar pela OR de `ind_solicitante` (achado e corrigido no mesmo `/code-review high`). `/api/clinica/profissionais` (usado por agenda/escala/"Médico Executor") **não muda** — continua restrito a `ind_profissional=true`.

**`components/clinica/RecebimentoModal.tsx`:** novo estado `solicitantes` (carregado de `/api/clinica/solicitantes`, resetado pra `[]` no fechamento do modal junto com `executores`); os 2 `<select>` de "Médico Solicitante" (bloco de exame com placeholder + bloco de atendimento normal, ambos do §56) passaram a mapear `solicitantes` em vez do antigo `profissionaisSolicitante` (que era só `profissionais.filter(!eh_clinica)`); opção mostra `"{nome} (Externo)"` quando `externo`. "Médico Executor" continua usando `profissionais` (lista cheia, inclui o placeholder) — não mudou.

**Gap conhecido, não resolvido aqui:** `carregarProfissionais`/`carregarSolicitantes` fazem fetch sem `AbortController` — reabrir o modal muito rápido pode (raramente) deixar uma resposta antiga sobrescrever o estado mais novo. Mesmo padrão pré-existente em `carregarProfissionais`; não expandido nesta sessão.

**Bug encontrado pelo usuário testando manualmente (mesma sessão, depois da 1ª versão acima):** marcar "Solicitante (médico externo)" ficava marcado na tela, mas desaparecia depois de Salvar e reabrir o cadastro. Causa: `app/(erp)/cadastro/pessoas/[id]/page.tsx` (Server Component) tem sua **própria query SQL direta** pra carregar a pessoa na tela de edição — não passa por `app/api/cadastro/pessoas/[id]/route.ts` (GET). Eu só tinha atualizado a rota de API; a query da página SSR continuou sem `ind_solicitante` no SELECT, então `pessoa.ind_solicitante` chegava `undefined` no `reset()` do formulário e virava `false`. **Lição:** esse projeto tem leitura duplicada em alguns cadastros (rota de API pra fetch client-side/PATCH + query SSR própria na página de edição) — ao adicionar coluna nova em `tab_pessoa` (ou outra entidade com o mesmo padrão), checar os dois lugares, não só a rota de API. Corrigido adicionando `ind_solicitante` no SELECT de `page.tsx`.

**Como foi testado:** `npx tsc --noEmit` sem erros (a cada rodada). Migração 76 aplicada no `hiitcor` (coluna confirmada via `information_schema`). Dev server isolado na porta 3001 pra confirmar que `/api/clinica/profissionais` e `/api/clinica/solicitantes` compilam e respondem (401 sem sessão, não 404). A query do novo endpoint foi validada direto no banco (`hiitcor`, empresa 1): retornou os 12 profissionais existentes, todos com `externo=false` (nenhum solicitante externo cadastrado ainda, esperado — feature nova). O bug do SSR acima foi **reportado pelo usuário testando manualmente** no dev server (não pego pelo `tsc`/query direta, porque é uma divergência entre 2 SELECTs, não um erro de tipo ou sintaxe) — corrigido e dev server deixado rodando pra ele revalidar.

**Iteração 2, mesma sessão — pedido do usuário:** o `<select>` de "Médico Solicitante" (combo HTML nativo) obrigava rolar a lista inteira pra achar um médico; pedido pra ter busca por nome e, se não achar, opção de cadastrar na hora (nome + CRM) sem saída do recebimento, "profissional e simples".

- **`components/clinica/RecebimentoModal.tsx` — novo componente local `BuscarSolicitante`** (substitui os 2 `<select>` dos blocos de exame/atendimento normal, ambos acima): input de texto que filtra `solicitantes` (já carregada inteira, client-side, sem round-trip — lista é pequena) conforme digita; selecionado mostra um "pill" com nome + tag "(Externo)" e botão de remover. Se a busca (≥ 2 caracteres) não encontra ninguém, mostra "+ Cadastrar '{busca}' como novo médico solicitante", que abre um mini-formulário inline (nome pré-preenchido + CRM/UF opcionais) — "Salvar e selecionar" faz `POST /api/cadastro/pessoas` com o mínimo de campos (`tipo_pessoa:'F', nome, crm, crm_uf, ind_solicitante:true` — todos os outros campos do `pessoaSchema` são opcionais/default, não precisa de mais nada) e já seleciona o médico recém-criado no recebimento, sem navegar pra outra tela.
- **`lib/validators/pessoa.schema.ts` — `.superRefine()` adicionado ao `pessoaSchema`:** rejeita `eh_clinica=true` junto com `ind_solicitante=true`. Achado no `/code-review high` desta rodada: a UI (`PessoaFormPage.tsx`) já impedia marcar os 2 juntos, mas nada impedia uma chamada direta à API de salvar essa combinação (ex.: um client futuro, ou o `POST` novo do `BuscarSolicitante` se algum dia passasse `eh_clinica`) — daí a pessoa ficaria com `ind_solicitante=true` mas invisível no dropdown (`/api/clinica/solicitantes` exclui `eh_clinica=true`), sem erro nem aviso. Validação na camada que toda chamada à API passa, não só na UI.
- **`lib/constants/ufs.ts` (novo, compartilhado):** extraído do array de UFs que já existia duplicado em `PessoaFormPage.tsx`/`PessoaModal.tsx`/`PacienteCheckInFormModal.tsx` — `BuscarSolicitante` importa de lá em vez de criar uma 5ª cópia (achado do code-review); os 3 arquivos antigos **não foram tocados** (fora do escopo desta tarefa).
- **`app/api/clinica/solicitantes/route.ts` simplificado:** removido o filtro `?busca=` do servidor — ficou morto depois que o front passou a filtrar a lista inteira localmente (achado do code-review: ninguém mais chamava a rota com esse parâmetro).
- **2 outros achados do code-review corrigidos:** `cadastrarNovo` fazia `data.id` sem checar se `data` podia vir `null` (resposta 2xx sem corpo JSON válido) — agora mostra um toast explicando que o médico foi cadastrado mas precisa ser buscado manualmente, em vez de estourar; a lista de sugestões sem busca (`filtrados`) estava com `.slice(0, 8)` incondicional, escondendo médicos além da posição 8 mesmo sem o usuário ter digitado nada — removido o corte (o dropdown já é rolável).

**Iteração 3, mesma sessão:**
- **Autofill do navegador:** o Chrome mostrava seu próprio popup de sugestão de endereço/nome sobre o dropdown do `BuscarSolicitante` (campo de busca + campo "Nome do médico" do cadastro rápido pareciam campo de nome pro heurístico de autofill do navegador). Corrigido com `autoComplete="off"` + um `name` fora do padrão (`busca-solicitante-no-autofill`, `novo-solicitante-nome-no-autofill`, `novo-solicitante-crm-no-autofill`) nos 3 inputs de texto — `autoComplete="off"` sozinho não é suficiente pro Chrome em campos que ele reconhece como nome/endereço, o `name` incomum evita o heurístico.
- **Busca por CRM, não só nome** (pedido do usuário, pra evitar duplicar cadastro por engano): `/api/clinica/solicitantes` passou a devolver `crm`/`crm_uf` também; `BuscarSolicitante` filtra por `nome` OU `crm` (comparação também só por dígitos, pra casar "12345" com "12345-SP"/"12345/SP" cadastrado). CRM aparece ao lado do nome tanto na lista de sugestões quanto no "pill" selecionado (`fmtCrm()`), pra confirmar visualmente que é a pessoa certa antes de escolher. Médico recém-cadastrado pelo fluxo inline já nasce com `crm`/`crm_uf` no objeto local (sem precisar recarregar a lista pra aparecer certo).

**Iteração 4, mesma sessão — verificação de CRM duplicado + ajustes de UX achados testando:**
- **`app/api/clinica/solicitantes/verificar-crm/route.ts` (novo):** `GET ?crm=...` varre TODO `tab_pessoa` (não só quem já é profissional/solicitante — o CRM pode ter sido digitado num cadastro com outro papel antes), comparando só dígitos via `regexp_replace(crm, '\D', '', 'g')`. Chamado com debounce de 400ms a partir de 3 dígitos digitados no campo CRM do cadastro rápido.
- **`BuscarSolicitante` ganhou o fluxo de duplicidade:** achando CRM já cadastrado, mostra um aviso amarelo com o(s) médico(s) encontrado(s) e botão "Usar este" por item (`usarExistente`) — seleciona o existente em vez de criar, e se ele ainda não é `ind_profissional` nem `ind_solicitante`, faz um `PATCH` (GET completo antes, full-replace) marcando `ind_solicitante=true` pra ele aparecer nas próximas buscas. **"Salvar e selecionar" fica desabilitado** enquanto houver duplicado encontrado — força escolher o existente ou corrigir o CRM, não dá pra ignorar o aviso e duplicar mesmo assim.
- **4 achados do `/code-review high` desta rodada, corrigidos:** (1) `usarExistente` mandava `limite_credito` como veio do GET (string, coluna NUMERIC via driver `pg`) pro PATCH, que exige `number` — PATCH falhava silenciosamente e `ind_solicitante` nunca gravava (mesma pegadinha de `PessoaModal.tsx`, resolvida com `Number(pessoaCompleta.limite_credito) || 0`); (2) mensagem de erro do `cadastrarNovo` só lia `erro.formErrors`, mas erro de campo (nome/crm longo demais, ou o `superRefine` novo) vem em `erro.fieldErrors` — corrigido pra checar os 2, igual ao padrão já usado em `PessoaFormPage.tsx`/`PessoaModal.tsx`; (3) botão "Cancelar" do cadastro rápido só fechava o modo criação, sem limpar `crm`/`crmUf`/`duplicados` — reabrir "Cadastrar" pra outro nome mostrava o aviso de duplicado da tentativa anterior por um instante (`voltarParaLista()` novo, limpa os 3); (4) corrida no debounce da verificação de CRM — resposta de uma digitação mais antiga podia chegar depois e sobrescrever o resultado da mais recente (`crmReqId` como token, ignora resposta que não é mais a última disparada).
- **Achado do code-review NÃO corrigido (fora de escopo):** `solicitantes` pode ainda não ter chegado do fetch inicial quando o usuário digita rápido ao abrir o modal — nesse instante o dropdown mostra "Nenhum médico encontrado" mesmo que o médico já exista. Baixa probabilidade (rede lenta + digitação imediata) e exigiria plumbing de um estado de loading do pai (`RecebimentoModal`) pro componente — não implementado nesta sessão.
- **2 achados do code-review fora do diff desta feature** (`AgendamentoModal.tsx`/`FichaPacienteModal.tsx`, sobre `pacienteInicialFicha` e re-disparo de efeito) pertencem ao botão "Consultar paciente" de uma sessão anterior (commit `c2133c0`) — não tocados aqui, registrar separadamente se for mexer nessa área.
- **Ajuste de UX reportado pelo usuário testando manualmente:** o dropdown (lista + aviso de CRM duplicado) podia crescer além da área visível do modal, e como um clique fora fecha tudo (`overlay` em `position:fixed inset:0`), rolar a tela manualmente pra ver o conteúdo acabava fechando o dropdown sem querer. Corrigido inicialmente com `scrollIntoView` automático — **depois substituído por completo na Iteração 5** (abaixo), que elimina o overlay/dropdown flutuante de vez.

**Iteração 5, mesma sessão — reescrita pra padrão inline (pedido do usuário, "igual a tela de agendamento"):** o `BuscarSolicitante` foi reescrito do zero, trocando o dropdown flutuante (`position:absolute` + overlay `position:fixed inset:0` pra fechar ao clicar fora — raiz dos problemas de rolagem da iteração anterior) pelo **mesmo padrão inline** já usado na busca de paciente em `AgendamentoModal.tsx` (busca → lista simples em fluxo normal → cartão de cadastro rápido com header colorido, tudo empurrando o conteúdo abaixo, sem overlay nenhum). Resultado: nunca mais precisa fechar nada pra rolar a tela, porque nada flutua por cima — a lista só some quando algo é selecionado ou limpo.
- Aviso de CRM duplicado também foi alinhado ao padrão de duplicidade de paciente (banner vermelho + `AlertTriangle`, botão "Usar este" por item, checkbox "Confirmo que é uma pessoa diferente, não é cadastro duplicado") — troca o bloqueio permanente da iteração anterior por uma confirmação explícita que destrava o cadastro, cobrindo o caso raro de CRM colidir entre UFs diferentes sem travar o usuário sem saída.
- `wrapperRef`/`scrollIntoView`/estado `aberto` (tudo ligado ao overlay antigo) foram removidos — não existe mais nada posicionado fora do fluxo normal do documento no componente.

**Arquivos:** `novos/76_medico_solicitante_externo.sql` · `scripts/aplicar_migracao_76.js` · `lib/validators/pessoa.schema.ts` · `lib/constants/ufs.ts` (novo) · `types/cadastros.types.ts` · `app/api/cadastro/pessoas/route.ts` · `app/api/cadastro/pessoas/[id]/route.ts` · `app/(erp)/cadastro/pessoas/[id]/page.tsx` · `components/cadastro/PessoaFormPage.tsx` · `app/api/clinica/solicitantes/route.ts` (novo) · `app/api/clinica/solicitantes/verificar-crm/route.ts` (novo) · `components/clinica/RecebimentoModal.tsx`.

---

## 60. Bug: RECEBER reaparecia pra agendamento já pago em sessão anterior (PacienteCheckInFormModal) (corrigido 2026-10-26)

**Reportado pelo usuário** com print: paciente com consulta já `Pago`/`Confirmado`, mas o botão **RECEBER** (topo do bloco "Agendamento") continuava ativo, e clicar nele reabria o `RecebimentoModal` pra aquele mesmo agendamento — risco de duplicar o lançamento financeiro.

**Causa raiz:** `components/clinica/PacienteCheckInFormModal.tsx` tinha **2 critérios diferentes** de "já foi pago" no mesmo arquivo. A badge "Pago" de cada linha (a única correta) checava `pagosIds.has(ag.id) || (ag.recebimento_id && ag.status_recebimento === 'PAGO')`. Mas o botão RECEBER do topo, o cálculo do Total, o `pendingAgs` passado pro `RecebimentoModal` (o mais crítico — decide o que de fato abre pra receber) e o PATCH pós-recebimento checavam só `!pagosIds.has(ag.id)`. `pagosIds` é um `Set` **local da sessão do modal**, resetado toda vez que ele abre — só acumula o que foi pago *durante* a sessão atual (`setPagosIds` depois de um recebimento bem-sucedido). Um agendamento pago numa abertura anterior do modal nunca entra nesse `Set`, então as 4 checagens incompletas continuavam tratando ele como pendente, mesmo com o dado persistido (`status_recebimento`) dizendo o contrário.

**Correção:** função única `jaFoiPago(ag)` (perto da declaração de `pagosIds`) combinando os 2 critérios, reaproveitada nas 4 ocorrências que estavam incompletas (`handleRecebimentoSalvo`, `algumPodeReceber`, `somaTotal`, `pendingAgs`) e na que já estava certa (badge da linha, renomeada a variável local pra `pago` pra não sombrear a função).

**Como foi testado:** `npx tsc --noEmit` sem erros. Sem teste end-to-end via navegador (sem credencial de sessão disponível nesta sessão) — bug identificado por análise de código a partir do relato do usuário, não reproduzido manualmente antes da correção.

**Trava espelhada no backend (pedido do usuário: "isso podia fazer duplicar a consulta?"):** conferido direto no banco (`hiitcor`) que a consulta da Eliete **não tinha duplicado** (1 recebimento `PAGO` por agendamento). Mas o backend (`POST /api/clinica/recebimentos`) não tinha proteção nenhuma contra reprocessar um agendamento já pago — e o banco também não: `novos/17_remove_unique_recebimento.sql` removeu de propósito a constraint UNIQUE `(agendamento_id, data_recebimento)` pra permitir o pagamento misto (múltiplas formas por lote). Ou seja, sem a trava da tela, um clique real em RECEBER num agendamento já pago criaria um **2º lançamento financeiro de verdade** (caixa/banco duplicado). Adicionada checagem `EXISTS (SELECT 1 FROM tab_recebimento_consulta WHERE agendamento_id = ag.id AND status_recebimento = 'PAGO')` no loop de validação por item, rejeitando com 409 antes de criar qualquer coisa. Não bloqueia recebimento legítimo depois de um estorno real, porque `DELETE /api/clinica/recebimentos/[id]` **deleta** a linha de `tab_recebimento_consulta` (não só muda status) — não sobra `ja_pago=true` pra travar sem motivo.

**2 achados do `/code-review high` rodado a pedido do usuário ("análise profissional antes do commit"), corrigidos:**
1. **`agendamento_id` duplicado no mesmo payload:** o loop de validação (`ja_pago`) só lê o banco, não insere nada — se `payload.itens` tivesse o mesmo `agendamento_id` 2x, os 2 passariam na checagem (nenhum INSERT ainda aconteceu pra nenhum dos 2) e os 2 seriam inseridos no loop de INSERT (mais abaixo, separado). Corrigido com um dedup logo na entrada do handler (antes de qualquer query), rejeitando com 400 se achar `agendamento_id` repetido no próprio payload.
2. **TOCTOU (corrida) entre requisições concorrentes pro mesmo agendamento:** a checagem `EXISTS` sozinha, sem lock, permite 2 requisições simultâneas lerem `ja_pago=false` as duas antes de qualquer uma comitar o INSERT — sem constraint UNIQUE no banco (removida, ver acima), nada mais impede o 2º INSERT. Corrigido com `FOR UPDATE OF ag` no `SELECT` do agendamento: trava a linha até o fim da transação, então a 2ª requisição concorrente espera a 1ª terminar e reavalia `ja_pago` já vendo o INSERT recém-comitado. Sintaxe validada direto no banco (`hiitcor`) dentro de uma transação com `ROLLBACK` (nada alterado).

**Arquivos:** `components/clinica/PacienteCheckInFormModal.tsx` · `app/api/clinica/recebimentos/route.ts`.

---

## 61. Relatório "DRE Gerencial" — v1 total consolidado do período (implementado 2026-10-28)

**Origem:** usuário tinha uma planilha de referência (`C:\Linx\cliente\hiiltcor\HiitCor Relatorios Financeiros...xlsx`, aba `HIITCOR`) com um DRE mensal (Receita Bruta → Imposto DAS → Receita Líquida → (CSV) Custos → Lucro Bruto → (SG&A) Despesas → EBITDA → Despesas Financeiras → Lucro Líquido, com margens) montado manualmente linha a linha a partir de outras abas. Pediu pra desenvolver essa página dentro de Gerencial, "análise profissional", próxima da planilha, com cuidado de desempenho nas buscas.

**Fórmulas da planilha analisadas antes de implementar:** confirmado que a Receita Bruta é o valor **cheio** cobrado do atendimento (`SUMIF` na coluna VALOR por tipo), sem abater repasse médico — o repasse (35% exec / 10% solicitante, calculado por lançamento) só entra depois, como linha de custo nomeada por médico dentro do bloco "(CSV) Custos". Essa é a mesma lógica usada na implementação: Receita Bruta/Líquida não netting de repasse; repasse vira linha de custo.

**Pré-requisitos que pareciam faltar numa análise anterior (memória "DRE gerencial — análise da planilha", 2026-09-19) já estavam resolvidos no banco quando essa feature foi retomada:** `tab_tipo_despesa.pai_id` já tem uma hierarquia de 2 níveis cujos 9 sintéticos de topo (`codigo` '1'..'9') mapeiam quase 1:1 nos blocos do DRE da planilha — "(CSV) CUSTOS", "(SG&A) DESPESAS", "FOLHA DE PAGAMENTO", "INVESTIMENTO MKT", "INVESTIMENTO" (`ind_capex=true`, fica fora do DRE), "DESPESAS FINANCEIRAS", "DESPESAS COMERCIAIS", "DESPESAS ADMINISTRATIVA", "IMPOSTO - DAS" — e `tab_recebimento_consulta.valor_profissional`/`valor_clinica` (snapshot do repasse, §25) já populados em quase todos os recebimentos. Não foi preciso nenhuma migração nova.

**Mapeamento bloco → DRE (`BLOCO_POR_CODIGO` na rota):** `'1'→custos`, `'2','3','8'→opex` (SG&A + Folha + Administrativas juntos num só bloco "Despesas Operacionais"), `'4','7'→comercial` (Investimento MKT + Despesas Comerciais juntos), `'6'→financeiras`, `'9'→imposto` (deduzido logo após Receita Bruta), `'5'→capex` (excluído do DRE, igual a planilha). Simplificação deliberada em relação à planilha: não replicados os blocos EBIT/Depreciação/Resultado Financeiro que na planilha tinham fórmulas incompletas/quebradas (só a última coluna tinha valor real) — ficou um encadeamento limpo Receita Bruta → Receita Líquida → Lucro Bruto → EBITDA → Lucro Líquido.

**v1 é total consolidado do período, não quebra mensal:** pedido explícito do usuário no meio da implementação ("não é pra colocar fixo mês... deixar só resultado em cima do período por agora") — a 1ª versão tinha colunas mensais (jun/25, jul/25...) feitas pra bater com a planilha, revertida pra 1 coluna só (valor do período selecionado). A quebra mensal fica pra uma fase futura, se pedida.

**Agregação (rota `GET /api/gerencial/dre?inicio=&fim=`):** 2 queries em paralelo (`Promise.all`), cada uma já com `GROUP BY` no Postgres (não em JS linha a linha): receita por tipo de atendimento (`tab_recebimento_consulta` join `tab_agendamento` join `tab_agendamento_tipo`) e despesas por tipo filho com o pai via `LEFT JOIN tab_tipo_despesa tp ON tp.id = td.pai_id` (mesmo padrão do §47). Resultado trafegado é O(categorias), não O(lançamentos) — testado direto no banco com `EXPLAIN`: о planner escolhe `Seq Scan` nas tabelas pelo volume atual (centenas de linhas, mais rápido que index scan), e os índices (`idx_rc_data`, `idx_rc_empresa`, `idx_desp_data`, `idx_desp_tipo_despesa`) já existem pra quando o volume crescer. Datas validadas por regex + `inicio<=fim` + teto de ~5 anos de período antes de tocar o banco. `empresa_id` sempre vem da sessão (`session.empresa_id_ativa`), nunca de parâmetro do cliente — sem risco de vazamento entre empresas.

**Atualização 2026-10-28 (mesmo dia): repasse médico removido do bloco de Custos por pedido do usuário** ("fazer análise nas despesas, pra trazer só despesa lançada dentro de despesa, não pegar o repasse por enquanto"). A query de repasse por médico (`tab_recebimento_consulta.valor_profissional` agrupado por `tab_pessoa`) foi **removida** da rota — "(CSV) Custos" agora só traz o que está lançado de fato em `tab_despesa` (bloco `1`). A Receita Bruta continua cheia (sem abater repasse), então Lucro Bruto/EBITDA/Lucro Líquido ficam **superestimados** até o repasse voltar pro relatório (decisão consciente do usuário, não esquecimento — reavaliar quando ele pedir de volta).

**Tela (`/gerencial/dre`):** só 2 campos (data inicial + data final, sem presets de mês/ano) + botão Aplicar + Exportar Excel (client-side, `import('xlsx')`, mesmo padrão do §49 — `aoa_to_sheet` porque é um relatório matricial categoria→valor, não lista de registros). Tabela com blocos em negrito (subtotal) seguidos das linhas analíticas indentadas, e margens (Bruta/EBITDA/Líquida) em itálico azul.

**Arquivos:** `app/api/gerencial/dre/route.ts` · `app/(erp)/gerencial/dre/page.tsx` · `types/cadastros.types.ts` (`Dre*`) · `components/layout/Sidebar.tsx` (item no menu Gerencial).

**Como foi testado:** `tsc --noEmit` sem erros. Sem sessão de teste disponível (`DEV_NO_AUTH=false` neste ambiente, diferente da produção — ver memória "Auth desativada em produção") pra bater a rota via `curl`, então as 3 queries da rota foram replicadas num script standalone contra o banco `hiitcor` real (nov/25–out/26): Receita Bruta R$ 151.287,52, Custos (CSV) R$ -145.083,18 (repasse R$ 78.505,49 + outros R$ 66.577,69), resultado final negativo — números batem com os dados reais (despesas lançadas desde set/2026 cobrindo ~12 meses de período, receita só rastreada via agenda desde ago/2026, 2,5 meses de histórico real; não é bug da query, é um gap de dados histórico que o usuário já conhece, mencionado no app). `EXPLAIN` confirmado sem sequential scan custoso pro volume atual. Sem teste de UI em navegador (sem credencial de sessão).

**Atualização 2026-10-29: Receita Bruta desmembra por override de repasse (categoria/convênio).** Pedido do usuário comparando com a planilha legada (aba `RECEITA JULHO 2026`, que já separava manualmente "TESTE CARDIOPULMONAR" de "TESTE CARDIOPULMONAR UNIMED" porque o repasse médico desses atendimentos é diferente). A mesma feature de override por categoria implementada no mesmo dia no cadastro de profissional (commit `b9a217c`, §79-ish — `tab_profissional_tipo_percentual.categoria_id` + snapshot `tab_recebimento_consulta.categoria_repasse_id`, migração 80) já carrega tudo que a query do DRE precisa: não foi feita nenhuma regra hardcoded pra "TCP"/"UNIMED", a query de receita passou a agrupar por `(at.descricao, cat.descricao)` via `LEFT JOIN tab_categoria cat ON cat.id = rc.categoria_repasse_id` — quando `categoria_repasse_id` é `NULL` (não houve override, é a regra geral do tipo) a linha fica só com o nome do tipo; quando tem override aplicado, vira `"<tipo> - <categoria>"`. Funciona genericamente pra qualquer profissional/tipo/categoria que tiver override cadastrado, não só TCP/UNIMED.

Validado direto no banco `hiitcor` (ago-out/2026, comparando a query antiga com a nova): só existe 1 override cadastrado hoje (Dr. Jose Vicente Tonin Junior, TCP, categoria UNIMED EXTERNO, valor_fixo R$50) e só 6 de 449 recebimentos já têm `categoria_repasse_id` preenchido (feature de override é do mesmo dia). Linha antiga única "TESTE CARDIOPULMONAR (TCP)" R$ 54.934,36 virou duas linhas — "TESTE CARDIOPULMONAR (TCP)" R$ 53.933,32 + "TESTE CARDIOPULMONAR (TCP) - UNIMED EXTERNO" R$ 1.001,04 — soma bate exatamente, Receita Bruta total do período inalterada (R$ 158.829,36). Mesma limitação de teste do parágrafo acima: sem `curl`/UI (sem sessão local), validado comparando a SQL nova vs antiga direto no Postgres.

## 62. Relatório "Agendamentos por Usuário" (implementado 2026-11-05)

Relatório novo no menu Gerencial pra medir produtividade de cadastro: quem LANÇOU o agendamento (`tab_agendamento.created_by` — usuário logado que criou, já gravado desde sempre mas só exposto na UI da agenda no mesmo dia, ver §50.1/commit `f681f52`), por tipo de atendimento, com a contagem por status (AGENDADO/CONFIRMADO/AGUARDANDO/ATENDIDO/FALTOU/CANCELADO — ver §4). Pedido explícito do usuário: filtro pela **data de lançamento** (`created_at`), não pela data da consulta (`data_hora_inicio`) — é relatório de quem cadastrou, não de agenda do dia.

**Arquitetura (2 níveis, mesmo padrão do §47 Despesas por Tipo):** `app/api/gerencial/agendamentos-usuario/route.ts` agrupa no Postgres (`GROUP BY` por usuário/tipo/status, uma query só) e devolve `usuarios: [{ usuario, tipos: [{tipo_descricao, contagem: {AGENDADO,...}, total}], contagem, total }]` já com zeros preenchidos pros 6 status. `app/(erp)/gerencial/agendamentos-usuario/page.tsx` — tabela matricial (grupo usuário expansível → linha por tipo, 6 colunas de status + Total), filtros de usuário/tipo/busca aplicados no CLIENTE sobre o período já carregado (mesma decisão do §49/memória "Filtro de refinamento deve ser client-side" — só período vai pro servidor). `components/gerencial/relatorioAgendamentosUsuarioPrint.ts` reaproveita `relatorioImpressaoBase.ts`, papel A4 paisagem (8 colunas).

**Avulso excluído por padrão:** agendamento avulso (`avulso=true`, §29b/migração 73 — lançado direto na tela de Recebimento, nunca passou pela agenda) fica fora da contagem, mesmo critério de `GET /api/clinica/agendamentos`. Usuário sem `created_by` preenchido (registro legado anterior ao campo) cai no grupo "NÃO IDENTIFICADO" — não visto na prática (base `hiitcor`: 709/709 agendamentos têm `created_by`).

**Menu:** item "Agendamentos por Usuário" em Gerencial, entre Receitas e DRE (`components/layout/Sidebar.tsx`).

**Como foi testado:** `tsc --noEmit` sem erros. Sem sessão de teste disponível pra bater a rota via `curl` neste ambiente (`DEV_NO_AUTH=false` local — mesma limitação do §61/memória "Auth desativada em produção"), então a query de agregação foi replicada num script standalone contra o banco `hiitcor` real: 709 agendamentos no período todo, todos com `created_by`, 17 avulsos corretamente de fora do escopo padrão — dados por usuário/tipo/status conferem com o esperado (ex.: ALINE CRISOSTOMO ALVES com `TESTE CARDIOPULMONAR (TCP)` 8 AGENDADO + 1 ATENDIDO). Sem teste de UI em navegador (sem credencial de sessão local).

## 63. Prontuário e Receita restritos ao perfil admin — Agendamento fica de fora (implementado 2026-11-25)

Pedido do usuário: analisar se só o perfil `admin` tinha acesso a Prontuário, Receita e Agendamento. Descoberta: nenhuma das 3 áreas tinha qualquer restrição por perfil — nem no backend (rotas só checavam `if (!session) 401`, nunca `session.perfil`) nem no frontend (menu e botões apareciam pra todo mundo). A função `checkModulo()` (`lib/auth/session.ts`) que faria esse enforcement existia mas nunca era chamada nessas rotas.

**Escopo final, decidido em 2 rodadas de pergunta ao usuário:**
1. Restringir Agendamento a admin-only bloquearia recepção/operador do uso diário da agenda — usuário confirmou que **só Prontuário e Receita** devem ficar restritos, Agendamento continua aberto a todos os perfis.
2. Isso só é seguro porque **os médicos deste projeto logam com perfil `admin`** (confirmado explicitamente pelo usuário) — não `operador`, apesar do cadastro de usuário (`UsuarioModal.tsx`) descrever "Operador" como "Rotina operacional: agenda **e atendimentos**", o que sugeriria o contrário. **Se outro cliente/banco tiver médico cadastrado como `operador`, essa mesma restrição quebra o fluxo clínico dele** — perguntar de novo antes de replicar em outro tenant.

**Implementação:**
- `lib/auth/session.ts`: nova função `isAdmin(session)` (`session.perfil === 'admin'`).
- Backend (a proteção real, 403 se não-admin): `app/api/clinica/prontuarios/route.ts` (GET+POST), `prontuarios/anexos/route.ts` (GET+POST), `prontuarios/anexos/[id]/route.ts` (GET+DELETE), `receitas/route.ts` (GET+POST), `receitas-sistema/route.ts` (GET+POST), `receituarios-especiais/route.ts` (GET+POST), `memed/prescritor/route.ts` (POST).
- **Pegadinha evitada:** `receitas-sistema?dados=true&agendamento_id=X` é reaproveitado por **Atestado Médico** (`AtestadoMedico.tsx`) e **Solicitação de Exame** (`SolicitacaoExame.tsx`) só pra buscar dados de cabeçalho de impressão (prescritor/paciente/empresa) — não é dado de receita em si, e essas 2 telas não foram pedidas pra ficar restritas. A checagem `isAdmin()` foi colocada **depois** desse branch `dados=true`, valendo só pro resto da rota (listar/criar receita de fato). Se a checagem tivesse ficado no topo, Atestado e Solicitação de Exame teriam quebrado pra financeiro/operador sem necessidade.
- Frontend (só esconde botão — UX, não é a proteção): `components/clinica/HistoricoClinico.tsx` busca o perfil via `fetch('/api/auth/me')` (mesmo padrão já usado em `VendaCartaoFormPage.tsx` pra `podeCancelar`) num estado `souAdmin` (default `false` até confirmar, pra não dar flash de conteúdo restrito antes do fetch responder). Esconde: botão "Editar/Preencher prontuário", "Emitir Receita" (Memed), "Emitir Receita Sistema", "Receituário Especial". Também trava o auto-open do form de prontuário no check-in (`autoEditarAtual`) se `!souAdmin`. Mensagem de prontuário vazio fica condicional: "Prontuário ainda não preenchido" (admin) vs "Prontuário visível apenas para administradores" (não-admin).
- `components/clinica/FichaPacienteModal.tsx` (modal "Consultar Paciente" dentro do Agendamento, ver §anterior sobre esse mesmo modal) já buscava `/api/clinica/prontuarios` só pro alerta de alergias no topo — com a API agora 403 pra não-admin, esse alerta simplesmente some pra quem não é admin (fallback gracioso já existia, `resPr.ok ? ... : {dados:[]}`, não quebra nada).

**Como foi testado:** `tsc --noEmit` sem erros em todo o projeto. Sem sessão de teste disponível pra validar o 403 de fato via `curl` com um usuário `operador`/`financeiro` real neste ambiente (mesma limitação do §61/§62 — auth real ativa em produção, sem credencial local). Revisão de código manual conferindo que cada rota tocada (`grep` por `getSession`/`isAdmin`) tem a checagem na ordem certa, e que nenhuma outra tela (Atestado, Solicitação de Exame, anexos avulsos) ficou afetada sem querer.

**Memória relacionada:** agent-core, decisão "Prontuário e Receita restritos ao perfil admin (agendamento fica fora)" — mesmo conteúdo, pra busca rápida sem reabrir esta seção inteira.

## 64. Histórico clínico legado (DOCTORS/hiiltcor) — `tab_prontuario_legado` (implementado 2026-12-01, 1ª leva)

Import de pacientes + histórico clínico do sistema legado "Doctor's Office for Windows" (DOCTORS, cliente hiiltcor) pro ERP. Ver engenharia reversa completa do formato Btrieve na skill `doctors-medicamentos-btrieve` (inclui agora o layout de `guia.dat`, onde fica o CPF).

**Decisão de negócio (usuário, 2026-12-01):** só migra paciente que tem CPF válido — quem não tem, não migra nada (nem cadastro nem histórico). O CPF **não está** em `paciente.dat` (confirmado byte a byte) — está em `guia.dat`, arquivo Btrieve separado no mesmo diretório, ligado pelo mesmo `CodPaciente`. O export antigo `GUIA.txt` (usado em `scripts/migrar_pacientes_hiiltcor.js`) é um snapshot estático de ago/2026 — só `guia.dat` (vivo) tem CPF de pacientes recentes.

**Arquitetura:** tabela nova `tab_prontuario_legado` (`novos/85_prontuario_legado.sql`) — `paciente_id` obrigatório, `profissional_id` **opcional** (nullable, quando o nome do médico na origem não resolve com confiança), `profissional_nome_origem` sempre guarda o texto cru, todos os ~33 campos clínicos como colunas próprias (sem concatenar), **sem** `agendamento_id` (dado de confiança menor que um atendimento nativo — datas sem hora, médico às vezes não identificável). `origem_sistema`/`origem_codigo_paciente` guardam a rastreabilidade pra permitir identificar/excluir depois um import específico.

**Leitura:** `GET /api/clinica/prontuario-legado?paciente_id=X` (admin-only, mesmo padrão de `isAdmin()` do §63). **Mesclagem na timeline:** `components/clinica/HistoricoClinico.tsx` (a aba "Consultas" do cadastro de paciente) — união de `consultas` (agendamentos reais) + `legados` (novo fetch) num `itensTimeline` (`useMemo`, union type `{tipo:'agendamento'|'legado', ...}`), ordenado junto por data. Card novo `CardHistoricoLegado` (mesmo componente, antes do `export default`): cor cinza (`LEGADO_COR`), badge "importado do legado", **somente leitura** (sem editar/imprimir), expande mostrando só os campos clínicos preenchidos. Importante: o empty-state ("nenhum agendamento") precisou trocar de `consultas.length===0` pra `itensTimeline.length===0` — paciente só-legado (sem nenhum agendamento real) não pode cair nesse branch.

**Script de import** `scripts/importar_pacientes_historico_doctors.js` (dry-run por padrão, `--commit` grava): lê `Pacientes_Completo.xlsx` + `Historico_Clinico_Completo.xlsx` (extraídos via skill Btrieve) + `guia_cpf_atual.csv` (CPF extraído de `guia.dat`, mesmo método). Resolve médico por token (1ª palavra do campo `Medico` da planilha) contra um mapa fechado com o usuário — **atenção**: profissionais no ERP têm prefixo "DR."/"DRA." no nome (ex. "DR. WENDELL SUBTIL RODRIGUES") que a planilha nunca tem — o match falha silenciosamente (tudo cai em `profissional_id = NULL`) se não remover esse prefixo antes de comparar (`stripPrefixoDr`).

**Dois achados de qualidade de dado que viraram trava no script (não ignorar se for readaptar):**
1. **Colisão de CPF que a checagem por nome+nascimento não pega**: um "faltante" pode na verdade já existir no ERP com o MESMO CPF mas nascimento digitado diferente entre os sistemas (caso real: FRANCILEIDE PEREIRA DA COSTA, 26/03 no DOCTORS vs 20/03 no ERP). A constraint UNIQUE de `cpf_cnpj` acusa isso na hora do INSERT. Tratamento: checar CPF (dígitos normalizados, a coluna no banco não tem pontuação — um trigger de `novos/52_normaliza_cpf_cnpj.sql` normaliza) contra TODA a `tab_pessoa` antes de inserir; se achar, **não duplica cadastro** — anexa o histórico ao `paciente_id` já existente.
2. **Nunca anexar histórico clínico a uma pessoa só porque o CPF bateu, sem conferir o nome**: CPF igual com nome bem diferente (ex.: "JOSE PR" do DOCTORS vs "JORGE LUIS FREITAS COSTA" já no ERP) é bandeira vermelha de erro de digitação/coincidência, não confirmação de identidade — dado clínico anexado à pessoa errada é um erro sério. Função `nomesBatemComConfianca()`: aceita nome idêntico ou truncamento óbvio token a token (ex. "TEIXEIRA" vs "TEIX"); qualquer outra diferença (sobrenome trocado, nome bem diferente) manda o caso pra uma lista de **pendente de revisão manual**, fora do commit automático.

**Rastreabilidade pra permitir excluir depois (pedido explícito do usuário):** cada pessoa criada grava `obs = 'MIGRADO DO SISTEMA DOCTORS - COD. PACIENTE ORIGEM: <código>'`; cada prontuário legado grava `origem_sistema`/`origem_codigo_paciente`; ao `--commit`, o script salva `scripts/relatorio_import_doctors_hiiltcor.json` com todos os ids criados/anexados nessa execução.

**1ª leva (2026-12-01):** escopo restrito a quem tem CPF válido **e** pelo menos 1 linha de histórico real na planilha extraída (decisão do usuário, pra não poluir com só-cadastro por enquanto). Resultado: 82 candidatos → 4 ficaram pendentes de revisão manual (CPF batendo mas nome muito diferente) → 78 gravados (71 pacientes novos + 7 anexados a cadastro já existente) → 105 registros de histórico inseridos.

**Bug encontrado e corrigido logo após a 1ª leva (validação com fotos reais da tela do DOCTORS):** a checagem de "já existe no ERP" só comparava nome+nascimento exato. Pacientes com cadastro rápido feito pela recepção (sem CPF, quase sempre sem nascimento real) não batiam nessa chave — o script criava cadastro NOVO duplicado em vez de reconhecer o existente. Achado real: **17 dos 71 "novos" da 1ª leva eram duplicatas** (todos os 17 cadastros originais tinham agendamento real — prova de serem o cadastro "vivo"). Corrigido com `scripts/corrigir_duplicatas_import_doctors.js` (dry-run/`--commit`): move `tab_prontuario_legado` pro cadastro vivo, completa campos vazios via `COALESCE` (nunca sobrescreve), apaga o duplicado — **ordem importa**: apagar o duplicado ANTES de atualizar o vivo com o CPF, senão a constraint `UNIQUE` de `cpf_cnpj` rejeita (os dois teriam o mesmo CPF ao mesmo tempo por um instante). `importar_pacientes_historico_doctors.js` ganhou 2 travas permanentes pra não repetir: (1) fallback de "já existe" por **nome sozinho** quando o cadastro do ERP não tem nascimento preenchido; (2) checagem de `origem_codigo_paciente` já presente em `tab_prontuario_legado` antes de inserir, pra ser idempotente (rodar de novo não duplica histórico).

**2ª leva (2026-12-01) — pacientes que JÁ EXISTEM no ERP, falta só o histórico:** grupo novo, achado validando com fotos reais da tela do DOCTORS (pacientes "Marco Antonio Batista Cruvinel", 4 consultas, e "Maria Marques Pereira", 2 consultas — nem apareciam como "faltante" porque o cadastro já tinha sido migrado por outra via). Script novo `scripts/importar_historico_doctors_pacientes_existentes.js`: itera `Historico_Clinico_Completo.xlsx` inteiro por `CodigoPaciente`, resolve `paciente_id` já existente (nome+nascimento, com o mesmo fallback por nome sozinho), **nunca cria cadastro** — por isso não depende da regra de CPF (essa regra só vale pra decidir se cria cadastro novo). Resultado: 405 pacientes, 648 registros de histórico inseridos, validados nos 2 casos reais (contagem e conteúdo batendo 100% com a tela).

**3ª leva (2026-12-01) — o resto de quem tem CPF (só cadastro, sem histórico extraído):** removida a restrição `historico.length === 0` de `importar_pacientes_historico_doctors.js` (a 1ª leva cobriu só quem tinha histórico real por prioridade; esta cobre o resto). Resultado: 260 processados (218 cadastros novos + 42 anexados a cadastro já existente), 0 histórico (por definição, esse grupo não tem consulta extraída).

**Duplicatas de novo (mesmo bug-raiz, variante nova):** mais 13 duplicatas nesta leva — só que aqui o cadastro antigo **tinha** nascimento preenchido, só que **diferente** do DOCTORS (não era `NULL` como na 1ª leva). `corrigir_duplicatas_import_doctors.js` já cobre esse caso genericamente (critério é nome idêntico + cadastro existente com agendamento real, não importa se o nascimento é nulo ou só diferente) — rodado de novo, corrigiu as 13 sem precisar mudar nada no script de correção. **Lição que fica**: depois de qualquer leva de criação de cadastro neste import, **sempre rodar a varredura de duplicata por nome exato antes de considerar a leva fechada** — já apareceu em 2 das 3 levas (17 e depois 13 casos), formato "cadastro rápido da recepção com nascimento vazio OU com nascimento-palpite diferente do real".

**Totais acumulados depois das 3 levas + 2 correções de duplicata:**
- `tab_prontuario_legado`: 753 registros (105 + 648 + 0).
- Pessoas criadas via import DOCTORS (líquido, sem duplicata): 259 (71+218 brutos, menos 17+13 corrigidas).
- Varredura final por nome exato em TODAS as 259: zero duplicatas remanescentes.

**2 bugs reais na extração do histórico, achados validando com foto real da tela (paciente Marco Antonio Batista Cruvinel) e corrigidos (2026-12-01):**
1. DOCTORS às vezes grava um campo de observação **sem rótulo** (32 bytes em branco, quase sempre o último campo da consulta) — `Build-HistoricoCompleto.ps1` (skill `doctors-medicamentos-btrieve`) descartava esse registro silenciosamente. Afetava 75 das ~780 consultas (~10%). Achado real: consulta de 14/09/2026 do Marco Antonio tinha "manter dose de 7,5mg" nesse campo, perdido na extração anterior.
2. Quando **2 médicos atendem o mesmo paciente no mesmo dia**, o agrupamento antigo (só por `código+data`) mesclava as 2 consultas numa linha só (concatenando campo a campo com " | ", inclusive perdendo o nome do 1º médico). Achado real: 10 casos.
- Corrigido o script da skill: cada registro `@consulta`/`@retorno`/etc agora marca o início de um bloco novo (nunca mais agrupa só por data); rótulo vazio vai pra coluna nova `NotaSemRotulo`. Reextração: 780 → 790 consultas.
- Aplicado: `novos/86_prontuario_legado_nota_sem_rotulo.sql` (coluna `nota_sem_rotulo`) + `scripts/corrigir_historico_doctors_v2.js` (backfill de 70 registros existentes + split de 10 consultas mescladas, preservando `paciente_id`). Total em `tab_prontuario_legado` depois: **763** (era 753).
- **Lição:** nunca assumir "registro sem rótulo = sem conteúdo" numa extração Btrieve sem checar, e sempre considerar que a chave de agrupamento escolhida pode colidir com múltiplos eventos reais no mesmo "balde" (aqui, 2 consultas na mesma data).

**PENDÊNCIA — ainda falta combinar/fazer:**
- Os ~121 que não têm CPF em lugar nenhum — **esses não migram nada**, decisão fechada (nem cadastro nem histórico).
- Os 7 pendentes de revisão manual acumulados (CPF bate, nome não bate com confiança — ex: "NELSON LIMA LUZNILTON PEREIRA PINTO"/"NILTON PEREIRA PINTO", "JOSE PR"/"JORGE LUIS FREITAS COSTA", "VALDIVINA...CRUZ"/"...SILVA", "LAZARA FERNANDES LEAO"/"LAZARA LEAO DE OLIVEIRA", "LOURIVAL RODRIGUES DE ASSIS"/"LOURIVAL R DE ASSIS", "POLIANA"/"POLLIANA NOLASCO LACERDA", "WILLIAN DE MACEDO MORAES"/"WILLIAN DE MACHEDO MORAES").
- 20 códigos de histórico sem nenhum match no ERP (provavelmente do grupo sem CPF, nunca cadastrado).
- Mesmo padrão de backup/log de rastreabilidade em todas as levas seguintes.
