// Importa o histórico clínico do DOCTORS pra pacientes que JÁ EXISTEM no ERP (cadastro
// feito antes, por qualquer via) e cujo histórico ainda não foi trazido. Diferente de
// scripts/importar_pacientes_historico_doctors.js: aqui NUNCA cria cadastro novo, só
// anexa histórico num paciente_id já existente — por isso não tem o filtro de CPF
// (esse filtro só vale pra decidir se cria cadastro novo, não se completa o histórico
// de quem já é paciente real do ERP).
//
// Validado com 2 casos reais (fotos da tela do DOCTORS, 2026-12-01): Marco Antonio
// Batista Cruvinel (4 consultas) e Maria Marques Pereira (2 consultas) - contagem e
// datas batem com o que a planilha extraída traz.
//
// Uso:
//   node scripts/importar_historico_doctors_pacientes_existentes.js            → dry-run
//   node scripts/importar_historico_doctors_pacientes_existentes.js --commit    → grava

const fs = require('fs')
const path = require('path')
const xlsx = require('xlsx')
const { Pool } = require('pg')

require('dotenv').config({ path: path.join(__dirname, '..', '.env.local') })

const DOCTORS_DIR = 'C:\\Linx\\cliente\\hiiltcor\\DOCTORS'
const DB_NAME = 'hiitcor'
const COMMIT = process.argv.includes('--commit')

const MEDICO_POR_TOKEN = {
  JOSE:     'JOSE VICENTE TONIN JUNIOR',
  WENDELL:  'WENDELL SUBTIL RODRIGUES',
  MARCIO:   'MARCIO MOTA E SILVA',
  JOAO:     'JOAO ANTONIO S. NETO',
  HUMBERTO: 'HUMBERTO DE SOUSA PIRES FILHO',
  MAEVE:    'MAEVE ASSIS VENDITI',
  CARINE:   'CARINE VILELA FERREIRA BORGES',
  MILTON:   'MILTON PINTO DE ALMEIDA CASTRO NETO',
}

function stripAcentos(s) { return s.normalize('NFD').replace(/[\u0300-\u036f]/g, '') }
function limpar(v) {
  if (v == null) return null
  const s = stripAcentos(String(v)).toUpperCase().replace(/\s+/g, ' ').trim()
  return s || null
}
function stripPrefixoDr(nome) { return String(nome || '').replace(/^DRA?\.?\s+/i, '').trim() }
function brToIso(s) {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(String(s || '').trim())
  if (!m) return null
  return `${m[3]}-${m[2]}-${m[1]}`
}
function resolverMedico(nomeOrigem) {
  const token = String(nomeOrigem || '').trim().split(/\s+/)[0]?.toUpperCase()
  return token ? (MEDICO_POR_TOKEN[token] || null) : null
}

const CAMPO_HISTORICO_PARA_COLUNA = {
  'Queixas:': 'queixas', 'HDA:': 'hda', 'Antecedentes familiares:': 'antecedentes_familiares',
  'Antecedentes pessoais:': 'antecedentes_pessoais', 'Hábitos:': 'habitos', 'Alergias:': 'alergias',
  'Exame físico:': 'exame_fisico', 'Altura:': 'altura', 'Peso:': 'peso', 'Pressão:': 'pressao', 'FC:': 'fc',
  'Exames:': 'exames', 'ECG:': 'ecg', 'RX:': 'rx', 'Teste esforço:': 'teste_esforco', 'Diagnóstico:': 'diagnostico',
  'Medicação:': 'medicacao', 'Outras condutas:': 'outras_condutas', 'RESUMO HISTÓRIA ANTERIOR': 'resumo_historia_anterior',
  'Resumo HDA:': 'resumo_hda', 'Hábitos alimentares:': 'habitos_alimentares', 'Fatos importantes:': 'fatos_importantes',
  'MEDICAÇÕES EM USO:': 'medicacoes_em_uso', 'HDX DIAGNÓSTICA:': 'hdx_diagnostica', 'Exames solicitados': 'exames_solicitados',
  'Assinatura:': 'assinatura', 'Procedimento cirúrgico:': 'procedimento_cirurgico', 'PA:': 'pa', 'IMC:': 'imc',
  'Laboratório:': 'laboratorio', 'Outros:': 'outros', 'Observações:': 'observacoes', 'Risco:': 'risco',
  'NotaSemRotulo': 'nota_sem_rotulo',
}

async function main() {
  const wbPac = xlsx.readFile(path.join(DOCTORS_DIR, 'Pacientes_Completo.xlsx'))
  const pacientes = xlsx.utils.sheet_to_json(wbPac.Sheets[wbPac.SheetNames[0]], { defval: '' })
  const porCodigo = new Map(pacientes.map(p => [String(p['Codigo']), p]))

  const wbHist = xlsx.readFile(path.join(DOCTORS_DIR, 'Historico_Clinico_Completo.xlsx'))
  const histRows = xlsx.utils.sheet_to_json(wbHist.Sheets[wbHist.SheetNames[0]], { defval: '' })
  const historicoPorCodigo = new Map()
  for (const h of histRows) {
    const cod = String(h['CodigoPaciente'])
    if (!historicoPorCodigo.has(cod)) historicoPorCodigo.set(cod, [])
    historicoPorCodigo.get(cod).push(h)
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

    const { rows: pessoas } = await client.query(
      `SELECT id, nome, TO_CHAR(data_nascimento, 'YYYY-MM-DD') AS nasc FROM tab_pessoa WHERE ind_paciente = true`,
    )
    const porNomeNasc = new Map(pessoas.map(p => [`${limpar(p.nome)}|${p.nasc || ''}`, p]))
    const porNomeSemNasc = new Map(pessoas.filter(p => !p.nasc).map(p => [limpar(p.nome), p]))

    const { rows: profissionais } = await client.query(`SELECT id, nome FROM tab_pessoa WHERE ind_profissional = true`)
    const profissionalPorNome = new Map(profissionais.map(p => [limpar(stripPrefixoDr(p.nome)), p.id]))

    const { rows: jaImportados } = await client.query(
      `SELECT DISTINCT origem_codigo_paciente FROM tab_prontuario_legado WHERE origem_sistema = 'DOCTORS' AND origem_codigo_paciente IS NOT NULL`,
    )
    const codigosJaImportados = new Set(jaImportados.map(r => String(r.origem_codigo_paciente)))

    const candidatos = []
    const semMatch = []
    for (const [codigo, historico] of historicoPorCodigo) {
      if (codigosJaImportados.has(codigo)) continue
      const pac = porCodigo.get(codigo)
      if (!pac) continue
      const nome = limpar(pac['Nome'])
      if (!nome || nome === 'TESTE 1') continue
      const nasc = brToIso(pac['DataNascimento'])
      const existente = porNomeNasc.get(`${nome}|${nasc || ''}`) || porNomeSemNasc.get(nome) || null
      if (!existente) { semMatch.push({ codigo, nome }); continue }
      candidatos.push({ codigo, nome, pessoaId: existente.id, historico })
    }

    console.log('='.repeat(70))
    console.log('IMPORT DE HISTÓRICO — DOCTORS → pacientes JÁ EXISTENTES no ERP')
    console.log('='.repeat(70))
    console.log(`Pacientes com histórico na planilha: ${historicoPorCodigo.size}`)
    console.log(`Já importados antes (pulados): ${[...historicoPorCodigo.keys()].filter(c => codigosJaImportados.has(c)).length}`)
    console.log(`Sem nenhum match no ERP (nem por nome): ${semMatch.length}`)
    console.log(`Candidatos (já existem no ERP, histórico a anexar): ${candidatos.length}`)
    console.log(`Total de linhas de histórico a importar: ${candidatos.reduce((s, c) => s + c.historico.length, 0)}`)

    console.log('\nAmostra (5 primeiros):')
    for (const c of candidatos.slice(0, 5)) {
      console.log(`  cod=${c.codigo} ${c.nome} -> pessoa_id ${c.pessoaId} (${c.historico.length} consulta(s))`)
    }

    if (!COMMIT) {
      console.log('\n[DRY-RUN] Nenhuma gravação feita no banco. Rode com --commit para gravar.')
      return
    }

    const log = { data_execucao: new Date().toISOString(), empresa_id: empresaId, prontuarios_criados: [] }
    await client.query('BEGIN')
    try {
      for (const c of candidatos) {
        for (const h of c.historico) {
          const medicoNomeOrigem = h['Medico'] || null
          const profissionalId = resolverMedico(medicoNomeOrigem)
            ? profissionalPorNome.get(limpar(resolverMedico(medicoNomeOrigem))) || null
            : null

          const colunas = {}
          for (const [campoOrigem, coluna] of Object.entries(CAMPO_HISTORICO_PARA_COLUNA)) {
            const v = String(h[campoOrigem] ?? '').trim()
            colunas[coluna] = v || null
          }

          const nomesColunas = ['empresa_id', 'paciente_id', 'profissional_id', 'profissional_nome_origem', 'data_consulta', 'tipo_consulta', 'origem_codigo_paciente', ...Object.values(CAMPO_HISTORICO_PARA_COLUNA)]
          const valores = [
            empresaId, c.pessoaId, profissionalId, medicoNomeOrigem, brToIso(h['Data']), h['TipoConsulta'] || null, Number(c.codigo),
            ...Object.values(CAMPO_HISTORICO_PARA_COLUNA).map(coluna => colunas[coluna]),
          ]
          const placeholders = nomesColunas.map((_, i) => `$${i + 1}`).join(', ')
          const { rows: prontRows } = await client.query(
            `INSERT INTO tab_prontuario_legado (${nomesColunas.join(', ')}) VALUES (${placeholders}) RETURNING id`,
            valores,
          )
          log.prontuarios_criados.push({ id: prontRows[0].id, paciente_id: c.pessoaId, codigo_origem: c.codigo, data: brToIso(h['Data']) })
        }
      }
      await client.query('COMMIT')
    } catch (err) {
      await client.query('ROLLBACK')
      throw err
    }

    const logPath = path.join(__dirname, 'relatorio_import_historico_doctors_existentes.json')
    fs.writeFileSync(logPath, JSON.stringify(log, null, 2), 'utf-8')
    console.log(`\n[COMMIT] ${log.prontuarios_criados.length} registros de histórico inseridos (pacientes já existentes, nenhum cadastro novo criado).`)
    console.log(`Log de rastreabilidade salvo em: ${logPath}`)
  } finally {
    client.release()
    await pool.end()
  }
}

main().catch((err) => { console.error('ERRO:', err.message); process.exit(1) })
