// Importa pacientes + histórico clínico do sistema legado DOCTORS (hiiltcor) pro ERP.
//
// Fontes:
//  - Pacientes_Completo.xlsx  (cadastro, extraído de paciente.dat via Btrieve)
//  - Historico_Clinico_Completo.xlsx (consultas, extraído de historic.dat via Btrieve)
//  - guia_cpf_atual.csv (CPF, extraído de guia.dat via Btrieve — guia.dat tem CPF,
//    paciente.dat NÃO TEM; ver skill doctors-medicamentos-btrieve seção "CPF do
//    paciente está em guia.dat")
//
// Regra combinada com o cliente (2026-12-01): só migra paciente que tem CPF válido
// (via guia.dat). Quem não tem CPF, não entra — nem cadastro nem histórico.
// A 1ª leva rodou só com os que tinham histórico real (prioridade); esta versão
// cobre TODOS os que têm CPF válido e ainda não têm cadastro no ERP, com ou sem
// histórico extraído (quem não tem histórico na planilha só ganha o cadastro).
//
// Rastreabilidade pra permitir excluir depois (decisão do usuário): cada pessoa
// criada grava obs com o código de origem; cada prontuário legado grava
// origem_sistema/origem_codigo_paciente; e ao --commit é salvo um log
// (relatorio_import_doctors_hiiltcor.json) com todos os ids criados.
//
// Uso:
//   node scripts/importar_pacientes_historico_doctors.js            → dry-run (não grava nada)
//   node scripts/importar_pacientes_historico_doctors.js --commit    → grava no banco

const fs = require('fs')
const path = require('path')
const xlsx = require('xlsx')
const { Pool } = require('pg')

require('dotenv').config({ path: path.join(__dirname, '..', '.env.local') })

const DOCTORS_DIR = 'C:\\Linx\\cliente\\hiiltcor\\DOCTORS'
const DB_NAME = 'hiitcor'
const COMMIT = process.argv.includes('--commit')

// ---------- médicos resolvidos (decisão fechada com o cliente, ver memória do projeto) ----------
// Token (como aparece em historic.dat, 1ª palavra) -> nome completo cadastrado no ERP.
// Quem não está aqui fica com profissional_id = NULL (não forçar vínculo).
const MEDICO_POR_TOKEN = {
  JOSE:     'JOSE VICENTE TONIN JUNIOR',
  WENDELL:  'WENDELL SUBTIL RODRIGUES',
  MARCIO:   'MARCIO MOTA E SILVA',
  JOAO:     'JOAO ANTONIO S. NETO',
  HUMBERTO: 'HUMBERTO DE SOUSA PIRES FILHO',
  MAEVE:    'MAEVE ASSIS VENDITI',
  CARINE:   'CARINE VILELA FERREIRA BORGES',
  MILTON:   'MILTON PINTO DE ALMEIDA CASTRO NETO',
  // EVELYN é secretária (não médica) - propositalmente fora, fica NULL.
  // VILELA / KETHELEY / CAROLINA / MONIK / CRIS - sem match confiável, fica NULL.
}

// ---------- normalização (mesmo padrão de scripts/migrar_pacientes_hiiltcor.js) ----------

function stripAcentos(s) { return s.normalize('NFD').replace(/[\u0300-\u036f]/g, '') }
// Profissionais cadastrados no ERP t\u00eam prefixo "DR."/"DRA." (ex.: "DR. JOSE VICENTE TONIN
// JUNIOR") que a planilha de hist\u00f3rico nunca tem \u2014 remover antes de comparar nome.
function stripPrefixoDr(nome) { return String(nome || '').replace(/^DRA?\.?\s+/i, '').trim() }
function limpar(v) {
  if (v == null) return null
  const s = stripAcentos(String(v)).toUpperCase().replace(/\s+/g, ' ').trim()
  return s || null
}
function limparCep(v) {
  const d = String(v || '').replace(/\D/g, '')
  if (d.length !== 8) return null
  return `${d.slice(0, 5)}-${d.slice(5)}`
}
function limparFone(v) {
  const d = String(v || '').replace(/\D/g, '')
  if (d.length < 8) return null
  if (d.length === 11) return `(${d.slice(0, 2)}) ${d.slice(2, 7)}-${d.slice(7)}`
  if (d.length === 10) return `(${d.slice(0, 2)}) ${d.slice(2, 6)}-${d.slice(6)}`
  if (d.length === 9) return `${d.slice(0, 5)}-${d.slice(5)}`
  if (d.length === 8) return `${d.slice(0, 4)}-${d.slice(4)}`
  return d
}
function brToIso(s) {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(String(s || '').trim())
  if (!m) return null
  return `${m[3]}-${m[2]}-${m[1]}`
}
function cpfValido(digits) {
  if (!/^\d{11}$/.test(digits)) return false
  if (/^(\d)\1{10}$/.test(digits)) return false
  const calc = (len) => {
    let soma = 0
    for (let i = 0; i < len; i++) soma += parseInt(digits[i], 10) * (len + 1 - i)
    const resto = (soma * 10) % 11
    return resto === 10 ? 0 : resto
  }
  return calc(9) === parseInt(digits[9], 10) && calc(10) === parseInt(digits[10], 10)
}
function formatarCpf(digits) { return `${digits.slice(0, 3)}.${digits.slice(3, 6)}.${digits.slice(6, 9)}-${digits.slice(9)}` }

// Confiança de que "nome do DOCTORS" e "nome já no ERP" são a mesma pessoa, quando o
// match veio só pelo CPF (não por nome+nascimento) - dado clínico não pode ser anexado
// à pessoa errada por coincidência/erro de CPF. Confiante só em match exato ou
// truncamento óbvio (ex.: "TEIXEIRA" vs "TEIX", campo de nome limitado em algum sistema).
// Qualquer outra diferença (sobrenome diferente, nome bem diferente) exige revisão manual.
function nomesBatemComConfianca(nomeA, nomeB) {
  if (nomeA === nomeB) return true
  const tokensA = nomeA.split(' ')
  const tokensB = nomeB.split(' ')
  const n = Math.min(tokensA.length, tokensB.length)
  if (n === 0) return false
  for (let i = 0; i < n; i++) {
    const a = tokensA[i], b = tokensB[i]
    if (a === b) continue
    const curto = a.length < b.length ? a : b
    const longo = a.length < b.length ? b : a
    if (curto.length >= 3 && longo.startsWith(curto)) continue // truncamento
    return false
  }
  return true
}

function resolverMedico(nomeOrigem) {
  const token = String(nomeOrigem || '').trim().split(/\s+/)[0]?.toUpperCase()
  return token ? (MEDICO_POR_TOKEN[token] || null) : null
}

// ---------- leitura das planilhas ----------

function lerCpfPorCodigo() {
  const csv = fs.readFileSync(path.join(DOCTORS_DIR, 'guia_cpf_atual.csv'), 'utf-8')
  const map = new Map()
  for (const linha of csv.split(/\r?\n/).slice(1)) {
    const [cod, cpf] = linha.split(';')
    if (!cod || !cpf) continue
    const digits = cpf.trim().replace(/\D/g, '')
    if (cpfValido(digits)) map.set(cod.trim(), digits)
  }
  return map
}

function lerPacientes() {
  const wb = xlsx.readFile(path.join(DOCTORS_DIR, 'Pacientes_Completo.xlsx'))
  return xlsx.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: '' })
}

function lerHistorico() {
  const wb = xlsx.readFile(path.join(DOCTORS_DIR, 'Historico_Clinico_Completo.xlsx'))
  return xlsx.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: '' })
}

// Campos clínicos da planilha de histórico -> coluna de tab_prontuario_legado.
const CAMPO_HISTORICO_PARA_COLUNA = {
  'Queixas:': 'queixas',
  'HDA:': 'hda',
  'Antecedentes familiares:': 'antecedentes_familiares',
  'Antecedentes pessoais:': 'antecedentes_pessoais',
  'Hábitos:': 'habitos',
  'Alergias:': 'alergias',
  'Exame físico:': 'exame_fisico',
  'Altura:': 'altura',
  'Peso:': 'peso',
  'Pressão:': 'pressao',
  'FC:': 'fc',
  'Exames:': 'exames',
  'ECG:': 'ecg',
  'RX:': 'rx',
  'Teste esforço:': 'teste_esforco',
  'Diagnóstico:': 'diagnostico',
  'Medicação:': 'medicacao',
  'Outras condutas:': 'outras_condutas',
  'RESUMO HISTÓRIA ANTERIOR': 'resumo_historia_anterior',
  'Resumo HDA:': 'resumo_hda',
  'Hábitos alimentares:': 'habitos_alimentares',
  'Fatos importantes:': 'fatos_importantes',
  'MEDICAÇÕES EM USO:': 'medicacoes_em_uso',
  'HDX DIAGNÓSTICA:': 'hdx_diagnostica',
  'Exames solicitados': 'exames_solicitados',
  'Assinatura:': 'assinatura',
  'Procedimento cirúrgico:': 'procedimento_cirurgico',
  'PA:': 'pa',
  'IMC:': 'imc',
  'Laboratório:': 'laboratorio',
  'Outros:': 'outros',
  'Observações:': 'observacoes',
  'Risco:': 'risco',
  'NotaSemRotulo': 'nota_sem_rotulo',
}

async function main() {
  const cpfPorCodigo = lerCpfPorCodigo()
  const pacientes = lerPacientes()
  const historicoRows = lerHistorico()

  // qtd de histórico por código (pra filtrar só quem tem pelo menos 1 consulta real)
  const historicoPorCodigo = new Map()
  for (const h of historicoRows) {
    const cod = String(h['CodigoPaciente'])
    ;(historicoPorCodigo.get(cod) ?? historicoPorCodigo.set(cod, []).get(cod)).push(h)
  }

  const pool = new Pool({
    host: process.env.PG_HOST, port: Number(process.env.PG_PORT) || 5432,
    user: process.env.PG_USER, password: process.env.PG_PASSWORD,
    database: DB_NAME, ssl: process.env.PG_SSL === 'false' ? false : { rejectUnauthorized: false },
    connectionTimeoutMillis: 10_000,
  })
  const client = await pool.connect()

  try {
    const { rows: empresas } = await client.query('SELECT id FROM tab_empresa')
    if (empresas.length !== 1) throw new Error(`Esperava exatamente 1 empresa, encontrei ${empresas.length}`)
    const empresaId = empresas[0].id

    const { rows: pessoasExistentes } = await client.query(
      `SELECT id, nome, TO_CHAR(data_nascimento, 'YYYY-MM-DD') AS data_nascimento, cpf_cnpj FROM tab_pessoa WHERE ind_paciente = true`,
    )
    const existentePorNomeData = new Set(pessoasExistentes.map(p => `${limpar(p.nome)}|${p.data_nascimento || ''}`))
    // Fallback por nome sozinho, só quando o cadastro existente NÃO TEM nascimento
    // preenchido (cadastro rápido feito pela recepção, sem data de nascimento real) -
    // achado real: 17 pacientes da 1ª leva ganharam cadastro duplicado porque o
    // cadastro antigo (com agendamento de verdade) não tinha nascimento pra bater com
    // a chave nome+nascimento. Quando o existente já tem nascimento preenchido mas
    // DIFERENTE do DOCTORS, não cai aqui (ambíguo demais pra assumir sozinho).
    const existentePorNomeSemNascimento = new Map(
      pessoasExistentes.filter(p => !p.data_nascimento).map(p => [limpar(p.nome), { id: p.id, nome: p.nome }]),
    )
    // Checagem por CPF (não só nome+nascimento) — pega quem já está no ERP mas com
    // nascimento digitado diferente entre os dois sistemas (caso real encontrado:
    // FRANCILEIDE PEREIRA DA COSTA, mesmo CPF, nasc 26/03 no DOCTORS vs 20/03 no ERP).
    const { rows: todasComCpf } = await client.query(
      `SELECT id, nome, regexp_replace(cpf_cnpj, '\\D', '', 'g') AS cpf_digits FROM tab_pessoa WHERE cpf_cnpj IS NOT NULL`,
    )
    const pessoaIdPorCpf = new Map(todasComCpf.map(p => [p.cpf_digits, { id: p.id, nome: p.nome }]))

    const { rows: profissionais } = await client.query(
      `SELECT id, nome FROM tab_pessoa WHERE ind_profissional = true`,
    )
    const profissionalPorNome = new Map(profissionais.map(p => [limpar(stripPrefixoDr(p.nome)), p.id]))

    // Códigos de origem (DOCTORS) que já têm histórico importado numa execução anterior
    // deste script - evita reinserir duplicado em tab_prontuario_legado se rodar de novo.
    const { rows: jaImportados } = await client.query(
      `SELECT DISTINCT origem_codigo_paciente FROM tab_prontuario_legado WHERE origem_sistema = 'DOCTORS' AND origem_codigo_paciente IS NOT NULL`,
    )
    const codigosJaImportados = new Set(jaImportados.map(r => String(r.origem_codigo_paciente)))

    // ---------- selecionar pacientes a migrar: tem CPF válido + não existe no ERP + tem histórico ----------
    const candidatos = []
    for (const row of pacientes) {
      const codigo = String(row['Codigo'])
      const nome = limpar(row['Nome'])
      if (!nome || nome === 'TESTE 1') continue
      if (codigosJaImportados.has(codigo)) continue // histórico deste código já foi importado numa execução anterior

      const nascimentoIso = brToIso(row['DataNascimento'])
      const key = `${nome}|${nascimentoIso || ''}`
      if (existentePorNomeData.has(key)) continue // já está no ERP

      const cpfDigits = cpfPorCodigo.get(codigo)
      if (!cpfDigits) continue // sem CPF - fora, por decisão do cliente

      const historico = historicoPorCodigo.get(codigo) || [] // pode ser 0 - aí só cria cadastro, sem prontuário legado

      const existentePorCpf = pessoaIdPorCpf.get(cpfDigits) || existentePorNomeSemNascimento.get(nome) || null
      candidatos.push({ row, codigo, nome, nascimentoIso, cpfDigits, historico, pessoaExistente: existentePorCpf })
    }

    // dedupe por CPF (pode haver cadastro duplicado dentro do próprio DOCTORS)
    const porCpf = new Map()
    for (const c of candidatos) {
      if (!porCpf.has(c.cpfDigits)) porCpf.set(c.cpfDigits, c)
    }
    const todosCandidatos = [...porCpf.values()]

    // quando o CPF já existe no ERP mas o nome não bate com confiança, não dá pra saber
    // se é a mesma pessoa (CPF errado/coincidência) - fica fora deste commit, pra revisão manual.
    const pendenteRevisaoManual = todosCandidatos.filter(c => c.pessoaExistente && !nomesBatemComConfianca(c.nome, limpar(c.pessoaExistente.nome)))
    const selecionados = todosCandidatos.filter(c => !pendenteRevisaoManual.includes(c))

    console.log('='.repeat(70))
    console.log('IMPORT DE PACIENTES + HISTÓRICO — DOCTORS (hiiltcor) → ERP')
    console.log('='.repeat(70))
    console.log(`Pacientes no DOCTORS:              ${pacientes.length}`)
    console.log(`Candidatos (CPF válido + sem match no ERP): ${todosCandidatos.length}`)
    console.log(`  - com histórico real: ${todosCandidatos.filter(c => c.historico.length > 0).length}  |  só cadastro (sem histórico extraído): ${todosCandidatos.filter(c => c.historico.length === 0).length}`)
    console.log(`Pendentes de revisão manual (CPF já existe no ERP, mas nome não bate com confiança - FICAM FORA deste commit): ${pendenteRevisaoManual.length}`)
    if (pendenteRevisaoManual.length) {
      console.log(pendenteRevisaoManual.map(c => `    cod=${c.codigo} DOCTORS="${c.nome}" vs ERP pessoa_id ${c.pessoaExistente.id} "${c.pessoaExistente.nome}" (cpf=${formatarCpf(c.cpfDigits)})`).join('\n'))
    }
    console.log(`Selecionados pra este commit:       ${selecionados.length}`)
    const jaExistentes = selecionados.filter(c => c.pessoaExistente)
    const novosDeFato = selecionados.filter(c => !c.pessoaExistente)
    console.log(`  - já existem no ERP (nome bate com confiança): ${jaExistentes.length} — histórico anexado à pessoa existente, sem duplicar cadastro`)
    console.log(`  - de fato novos (cadastro será criado): ${novosDeFato.length}`)
    if (jaExistentes.length) {
      console.log(jaExistentes.map(c => `    cod=${c.codigo} ${c.nome} -> pessoa_id existente ${c.pessoaExistente.id} (${c.pessoaExistente.nome})`).join('\n'))
    }

    let semProfissional = 0
    const linhasProntuario = []
    for (const c of selecionados) {
      for (const h of c.historico) {
        const medicoNomeOrigem = h['Medico']
        const profissionalId = resolverMedico(medicoNomeOrigem)
          ? profissionalPorNome.get(limpar(resolverMedico(medicoNomeOrigem))) || null
          : null
        if (!profissionalId) semProfissional++
        linhasProntuario.push({ codigo: c.codigo, h, profissionalId, medicoNomeOrigem })
      }
    }
    console.log(`Total de linhas de histórico a importar: ${linhasProntuario.length}`)
    console.log(`  - sem profissional resolvido: ${semProfissional}`)

    console.log('\nAmostra (3 primeiros pacientes selecionados):')
    for (const c of selecionados.slice(0, 3)) {
      console.log(`  cod=${c.codigo} ${c.nome} | nasc=${c.nascimentoIso} | cpf=${formatarCpf(c.cpfDigits)} | ${c.historico.length} consulta(s)`)
    }

    if (!COMMIT) {
      console.log('\n[DRY-RUN] Nenhuma gravação feita no banco. Rode com --commit para gravar.')
      return
    }

    // ---------- gravação ----------
    const log = { data_execucao: new Date().toISOString(), empresa_id: empresaId, pessoas_criadas: [], legado_anexado_a_pessoa_existente: [], prontuarios_criados: [] }

    await client.query('BEGIN')
    try {
      for (const c of selecionados) {
        const row = c.row
        let pacienteId

        if (c.pessoaExistente) {
          // CPF já cadastrado (achado só pelo CPF, não pelo nome+nascimento) - não duplica
          // cadastro, só anexa o histórico importado à pessoa que já existe.
          pacienteId = c.pessoaExistente.id
          log.legado_anexado_a_pessoa_existente.push({
            paciente_id: pacienteId, nome_erp: c.pessoaExistente.nome, nome_doctors: c.nome,
            codigo_origem: c.codigo, cpf: formatarCpf(c.cpfDigits),
          })
        } else {
          const { rows } = await client.query(
            `INSERT INTO tab_pessoa (
               empresa_id, tipo_pessoa, nome, cpf_cnpj, data_nascimento,
               logradouro, cidade, uf, cep, telefone,
               profissao, naturalidade, pai_nome, mae_nome,
               ind_paciente, ativo, obs
             ) VALUES (
               $1, 'F', $2, $3, $4,
               $5, $6, $7, $8, $9,
               $10, $11, $12, $13,
               true, true, $14
             ) RETURNING id`,
            [
              empresaId, c.nome, formatarCpf(c.cpfDigits), c.nascimentoIso,
              limpar(row['Endereco']), limpar(row['Cidade']), limpar(row['UF']), limparCep(row['CEP']), limparFone(row['Telefone']),
              limpar(row['Profissao']), limpar(row['Naturalidade']), limpar(row['NomePai']), limpar(row['NomeMaeInfo']),
              `MIGRADO DO SISTEMA DOCTORS - COD. PACIENTE ORIGEM: ${c.codigo}`,
            ],
          )
          pacienteId = rows[0].id
          log.pessoas_criadas.push({ paciente_id: pacienteId, nome: c.nome, codigo_origem: c.codigo, cpf: formatarCpf(c.cpfDigits) })
        }

        for (const h of c.historico) {
          const medicoNomeOrigem = h['Medico'] || null
          const profissionalId = resolverMedico(medicoNomeOrigem)
            ? profissionalPorNome.get(limpar(resolverMedico(medicoNomeOrigem))) || null
            : null

          const colunas = { paciente_id: pacienteId, profissional_id: profissionalId, profissional_nome_origem: medicoNomeOrigem }
          for (const [campoOrigem, coluna] of Object.entries(CAMPO_HISTORICO_PARA_COLUNA)) {
            const v = String(h[campoOrigem] ?? '').trim()
            colunas[coluna] = v || null
          }

          const nomesColunas = ['empresa_id', 'paciente_id', 'profissional_id', 'profissional_nome_origem', 'data_consulta', 'tipo_consulta', 'origem_codigo_paciente', ...Object.values(CAMPO_HISTORICO_PARA_COLUNA)]
          const valores = [
            empresaId, pacienteId, profissionalId, medicoNomeOrigem, brToIso(h['Data']), h['TipoConsulta'] || null, Number(c.codigo),
            ...Object.values(CAMPO_HISTORICO_PARA_COLUNA).map(coluna => colunas[coluna]),
          ]
          const placeholders = nomesColunas.map((_, i) => `$${i + 1}`).join(', ')
          const { rows: prontRows } = await client.query(
            `INSERT INTO tab_prontuario_legado (${nomesColunas.join(', ')}) VALUES (${placeholders}) RETURNING id`,
            valores,
          )
          log.prontuarios_criados.push({ id: prontRows[0].id, paciente_id: pacienteId, codigo_origem: c.codigo, data: brToIso(h['Data']) })
        }
      }
      await client.query('COMMIT')
    } catch (err) {
      await client.query('ROLLBACK')
      throw err
    }

    const logPath = path.join(__dirname, 'relatorio_import_doctors_hiiltcor.json')
    fs.writeFileSync(logPath, JSON.stringify(log, null, 2), 'utf-8')
    console.log(`\n[COMMIT] ${log.pessoas_criadas.length} pacientes criados + ${log.legado_anexado_a_pessoa_existente.length} anexados a pessoa já existente + ${log.prontuarios_criados.length} registros de histórico inseridos.`)
    console.log(`Log de rastreabilidade (pra excluir depois se precisar) salvo em: ${logPath}`)
  } finally {
    client.release()
    await pool.end()
  }
}

main().catch((err) => { console.error('ERRO:', err.message); process.exit(1) })
